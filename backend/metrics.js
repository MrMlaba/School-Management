// ─── Monitoring: Prometheus metrics + the System Admin "Monitoring" page ─────
//
//   every request ─► httpMetrics middleware ─► counters & histograms (in memory)
//                                                  │
//        Prometheus / Grafana Cloud ◄── GET /metrics            (text format, token-protected)
//        System Admin Monitoring page ◄── GET /api/system/monitoring  (JSON, system-admin JWT)
//
// Metrics live in this process's memory and reset to zero on every restart or
// deploy. That's expected: Prometheus keeps the history, and its rate() /
// increase() functions detect counter resets. The Monitoring page keeps its own
// rolling hour (see "History sampler" below), which also resets on deploy.
//
// LABELS AND CARDINALITY — the one rule that matters most here:
// every distinct combination of label values is a separate time series that
// Prometheus must store (Grafana Cloud's free tier allows 10k). So labels only
// ever hold small, fixed sets of values: a route *pattern* such as
// /api/teacher/classes/:id, never the real URL with its IDs, and never user
// IDs, school IDs, emails or tokens. An attacker who could put arbitrary text
// into a label could otherwise create unlimited series by requesting junk URLs.

const client = require('prom-client');
const crypto = require('crypto');
const { performance } = require('perf_hooks');

const register = new client.Registry();
const ENV_LABEL = process.env.METRICS_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development');
register.setDefaultLabels({ app: 'school-platform', env: ENV_LABEL });
// CPU, memory, heap, GC, active handles… (the standard Node.js process metrics)
client.collectDefaultMetrics({ register });

// ── HTTP ──────────────────────────────────────────────────────────────────────
const LATENCY_BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]; // seconds

const httpRequests = new client.Counter({
  name: 'http_requests_total',
  help: 'HTTP requests handled, by route pattern and status code',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});

// No status_code label here on purpose: a histogram stores one series per
// bucket (10 of them) for every label combination, so each extra label
// multiplies the series count. Latency per route is what we need.
const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Time from receiving a request to finishing the response',
  labelNames: ['method', 'route'],
  buckets: LATENCY_BUCKETS,
  registers: [register],
});

const ID_LIKE = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

// Path prefixes used for requests that never reached a route handler —
// rejected by an auth guard (401), a rate limiter (429), the readiness gate
// (503), or simply not found (404). Most specific first.
const KNOWN_PREFIXES = [
  '/api/system/schools/:id', '/api/system/login', '/api/system',
  '/api/management', '/api/setup', '/api/teacher', '/api/student', '/api/parent', '/api',
];

function routeLabel(req) {
  if (req.route) {
    // req.baseUrl is the router's mount point *as requested*
    // (/api/system/schools/42) — put the parameter names back.
    const paramByValue = new Map(Object.entries(req.params || {}).map(([k, v]) => [String(v), k]));
    const base = (req.baseUrl || '')
      .split('/')
      .map(seg => (paramByValue.has(seg) ? `:${paramByValue.get(seg)}` : ID_LIKE.test(seg) ? ':id' : seg))
      .join('/');
    return base + String(req.route.path);
  }
  const path = (req.originalUrl || '').split('?')[0]
    .split('/').map(seg => (ID_LIKE.test(seg) ? ':id' : seg)).join('/');
  const prefix = KNOWN_PREFIXES.find(p => path === p || path.startsWith(`${p}/`));
  if (!prefix) return 'unmatched';
  return path === prefix ? prefix : `${prefix}/*`;
}

function httpMetrics(req, res, next) {
  if (req.path === '/metrics') return next(); // don't count the scraper itself
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const route   = routeLabel(req);
    httpRequests.inc({ method: req.method, route, status_code: String(res.statusCode) });
    httpDuration.observe({ method: req.method, route }, seconds);
  });
  next();
}

// ── Runtime & database ────────────────────────────────────────────────────────
// Event-loop utilization: the share of time the loop spent running code rather
// than waiting for I/O. Exported as a cumulative counter so Prometheus can
// rate() it: rate(app_event_loop_active_seconds_total[5m]) = utilization 0–1.
let lastLoopActiveSeconds = 0;
new client.Counter({
  name: 'app_event_loop_active_seconds_total',
  help: 'Cumulative seconds the event loop spent busy; rate() of this is event-loop utilization (0-1)',
  registers: [register],
  collect() {
    const active = performance.eventLoopUtilization().active / 1000;
    this.inc(Math.max(0, active - lastLoopActiveSeconds));
    lastLoopActiveSeconds = active;
  },
});

const dbReadyGauge = new client.Gauge({
  name: 'app_db_ready',
  help: '1 once database migrations have finished and the API is serving traffic, else 0',
  registers: [register],
});
dbReadyGauge.set(0);

let pool = null;
function trackPool(pgPool) {
  pool = pgPool;
  new client.Gauge({
    name: 'db_pool_connections',
    help: 'PostgreSQL pool connections by state (waiting = queries queued for a free connection)',
    labelNames: ['state'],
    registers: [register],
    collect() {
      this.set({ state: 'total' },   pool.totalCount);
      this.set({ state: 'idle' },    pool.idleCount);
      this.set({ state: 'waiting' }, pool.waitingCount);
    },
  });
  new client.Gauge({
    name: 'db_pool_max_connections',
    help: 'Configured maximum size of the PostgreSQL pool',
    registers: [register],
  }).set(pool.options.max || 10);
}

// ── Application events ────────────────────────────────────────────────────────
const unhandledErrors = new client.Counter({
  name: 'app_unhandled_errors_total',
  help: 'Errors that reached the global Express error handler (also logged to system_errors)',
  registers: [register],
});

const emailsSent = new client.Counter({
  name: 'emails_sent_total',
  help: 'Transactional emails attempted (through Gmail or Resend), by outcome',
  labelNames: ['outcome'],
  registers: [register],
});

const aiRequests = new client.Counter({
  name: 'ai_requests_total',
  help: 'Calls to AI providers, by provider, feature and outcome',
  labelNames: ['provider', 'feature', 'outcome'],
  registers: [register],
});

const aiDuration = new client.Histogram({
  name: 'ai_request_duration_seconds',
  help: 'Time waiting for an AI provider to respond',
  labelNames: ['provider', 'feature'],
  buckets: [0.5, 1, 2, 5, 10, 20, 40, 60],
  registers: [register],
});

// Start every known series at 0. Without this a series only appears after its
// first event, and Prometheus' increase() can't see that very first event
// (there is no earlier sample to compare it with).
const AI_CALLS = [['groq', 'quiz'], ['gemini', 'quiz'], ['groq', 'admin_chat']];
const AI_OUTCOMES = ['success', 'rate_limited', 'error'];
for (const [provider, feature] of AI_CALLS) {
  for (const outcome of AI_OUTCOMES) aiRequests.inc({ provider, feature, outcome }, 0);
}
for (const outcome of ['sent', 'failed']) emailsSent.inc({ outcome }, 0);
unhandledErrors.inc(0);

// Time one AI call; call the returned function with its outcome when it ends.
function startAiTimer(provider, feature) {
  const stop = aiDuration.startTimer({ provider, feature });
  return (outcome) => {
    stop();
    aiRequests.inc({ provider, feature, outcome });
  };
}

// Wrap a promise-returning AI call: times it and records success / rate_limited / error.
async function trackAi(provider, feature, call) {
  const done = startAiTimer(provider, feature);
  try {
    const result = await call();
    done('success');
    return result;
  } catch (err) {
    done(/RATE_LIMIT|\b429\b/.test(err?.message || '') ? 'rate_limited' : 'error');
    throw err;
  }
}

const recordEmail = (ok) => emailsSent.inc({ outcome: ok ? 'sent' : 'failed' });

// ── GET /metrics ──────────────────────────────────────────────────────────────
// Prometheus "scrapes" (polls) this URL. It exposes internal details, so it
// requires `Authorization: Bearer <METRICS_TOKEN>`. Missing or wrong token → 401
// (Grafana Cloud's connection test checks for exactly that before saving).
// No METRICS_TOKEN configured → the endpoint is switched off (404).
function sameSecret(a, b) {
  // Compare hashes so the comparison takes the same time whatever the input —
  // a plain === leaks, through timing, how many leading characters matched.
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function metricsHandler(req, res) {
  const expected = process.env.METRICS_TOKEN;
  if (!expected) return res.status(404).send('Not found');
  const header = req.get('authorization') || '';
  const given  = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!given || !sameSecret(given, expected)) {
    res.set('WWW-Authenticate', 'Bearer realm="metrics"');
    return res.status(401).send('Unauthorized');
  }
  try {
    res.set('Content-Type', register.contentType);
    res.send(await register.metrics());
  } catch (err) {
    console.error('[metrics]', err);
    res.status(500).send('Failed to collect metrics');
  }
}

// ── History sampler (for the Monitoring page) ─────────────────────────────────
// Every 15 s, turn the ever-growing counters into "what happened in the last
// 15 s" by subtracting the previous reading. This is the same idea as
// Prometheus' rate(): counters only go up, and the *difference* between two
// readings is what you chart.
const SAMPLE_SECONDS  = 15;
const HISTORY_SAMPLES = 240; // one hour
const history = [];
let previous  = null;

const LES = [...LATENCY_BUCKETS, Infinity];
const bucketIndex = (le) => (le === '+Inf' ? LES.length - 1 : LATENCY_BUCKETS.indexOf(Number(le)));

// Estimate a quantile from cumulative histogram buckets by linear
// interpolation inside the bucket that holds the target rank — the same
// method as PromQL's histogram_quantile(). Returns seconds, or null.
function quantile(q, cumulative) {
  const total = cumulative[cumulative.length - 1];
  if (!total) return null;
  const rank = q * total;
  let lowerLe = 0;
  let lowerCount = 0;
  for (let i = 0; i < LES.length; i++) {
    if (cumulative[i] >= rank) {
      if (LES[i] === Infinity) return lowerLe; // beyond the last bucket: report its bound
      const inBucket = cumulative[i] - lowerCount;
      return lowerLe + (LES[i] - lowerLe) * (inBucket ? (rank - lowerCount) / inBucket : 0);
    }
    lowerLe = LES[i];
    lowerCount = cumulative[i];
  }
  return lowerLe;
}

const round = (n, digits = 1) => (n == null || !Number.isFinite(n) ? null : Number(n.toFixed(digits)));
const toMs  = (seconds) => (seconds == null ? null : round(seconds * 1000, 0));
const statusClass = (code) => String(code)[0];

async function readTotals() {
  const [reqs, durs] = await Promise.all([httpRequests.get(), httpDuration.get()]);
  let total = 0, clientErrors = 0, serverErrors = 0;
  for (const { labels, value } of reqs.values) {
    total += value;
    if (statusClass(labels.status_code) === '4') clientErrors += value;
    if (statusClass(labels.status_code) === '5') serverErrors += value;
  }
  const buckets = LES.map(() => 0);
  for (const v of durs.values) {
    if (v.metricName !== 'http_request_duration_seconds_bucket') continue;
    const i = bucketIndex(v.labels.le);
    if (i >= 0) buckets[i] += v.value;
  }
  return {
    at: Date.now(), total, clientErrors, serverErrors, buckets,
    cpu: process.cpuUsage(), elu: performance.eventLoopUtilization(),
  };
}

async function takeSample() {
  const now = await readTotals();
  if (previous) {
    const seconds = (now.at - previous.at) / 1000;
    const diff    = (key) => Math.max(0, now[key] - previous[key]);
    const windowBuckets = now.buckets.map((v, i) => Math.max(0, v - previous.buckets[i]));
    const cpuMicros = (now.cpu.user - previous.cpu.user) + (now.cpu.system - previous.cpu.system);
    const elu = performance.eventLoopUtilization(now.elu, previous.elu);
    const mem = process.memoryUsage();
    history.push({
      t:             now.at,
      requests:      diff('total'),
      clientErrors:  diff('clientErrors'),
      serverErrors:  diff('serverErrors'),
      rpm:           round((diff('total') / seconds) * 60),
      p50Ms:         toMs(quantile(0.5, windowBuckets)),
      p95Ms:         toMs(quantile(0.95, windowBuckets)),
      cpuPct:        round((cpuMicros / (seconds * 1e6)) * 100),
      loopBusyPct:   round(elu.utilization * 100),
      rssMb:         round(mem.rss / 1048576),
      heapMb:        round(mem.heapUsed / 1048576),
      poolTotal:     pool ? pool.totalCount : null,
      poolIdle:      pool ? pool.idleCount : null,
      poolWaiting:   pool ? pool.waitingCount : null,
      buckets:       windowBuckets, // internal — stripped before sending
    });
    if (history.length > HISTORY_SAMPLES) history.shift();
  }
  previous = now;
}

let samplerStarted = false;
function startSampler() {
  if (samplerStarted) return;
  samplerStarted = true;
  takeSample().catch(() => {});
  // unref(): this timer alone never keeps the process alive (clean shutdowns, CI).
  setInterval(() => {
    takeSample().catch(err => console.error('[metrics sampler]', err.message));
  }, SAMPLE_SECONDS * 1000).unref();
}

// ── GET /api/system/monitoring ────────────────────────────────────────────────
const MEMORY_LIMIT_MB = Number(process.env.MEMORY_LIMIT_MB) || 512; // Render free instance RAM

function summarizeWindow(samples) {
  const sum = (key) => samples.reduce((acc, s) => acc + (s[key] || 0), 0);
  const requests = sum('requests');
  const seconds  = samples.length * SAMPLE_SECONDS;
  const buckets  = LES.map((_, i) => samples.reduce((acc, s) => acc + s.buckets[i], 0));
  const last     = samples[samples.length - 1] || {};
  return {
    windowSeconds:  seconds,
    requests,
    rpm:            seconds ? round((requests / seconds) * 60) : null,
    serverErrors:   sum('serverErrors'),
    clientErrors:   sum('clientErrors'),
    serverErrorPct: requests ? round((sum('serverErrors') / requests) * 100, 2) : null,
    p50Ms:          toMs(quantile(0.5, buckets)),
    p95Ms:          toMs(quantile(0.95, buckets)),
    cpuPct:         samples.length ? round(sum('cpuPct') / samples.length) : null,
    loopBusyPct:    samples.length ? round(sum('loopBusyPct') / samples.length) : null,
    rssMb:          last.rssMb ?? null,
    heapMb:         last.heapMb ?? null,
  };
}

async function buildRouteTables() {
  const [reqs, durs] = await Promise.all([httpRequests.get(), httpDuration.get()]);
  const rows = new Map();
  const row  = (method, route) => {
    const key = `${method} ${route}`;
    if (!rows.has(key)) {
      rows.set(key, { method, route, requests: 0, clientErrors: 0, serverErrors: 0,
        rateLimited: 0, sumSeconds: 0, count: 0, buckets: LES.map(() => 0) });
    }
    return rows.get(key);
  };
  for (const { labels, value } of reqs.values) {
    const r = row(labels.method, labels.route);
    r.requests += value;
    if (statusClass(labels.status_code) === '4') r.clientErrors += value;
    if (statusClass(labels.status_code) === '5') r.serverErrors += value;
    if (labels.status_code === '429') r.rateLimited += value;
  }
  for (const v of durs.values) {
    const r = row(v.labels.method, v.labels.route);
    if (v.metricName.endsWith('_sum')) r.sumSeconds += v.value;
    else if (v.metricName.endsWith('_count')) r.count += v.value;
    else {
      const i = bucketIndex(v.labels.le);
      if (i >= 0) r.buckets[i] += v.value;
    }
  }
  const all = [...rows.values()].filter(r => r.requests > 0);
  const routes = all.map(r => ({
    method: r.method, route: r.route, requests: r.requests,
    clientErrors: r.clientErrors, serverErrors: r.serverErrors,
    avgMs: r.count ? round((r.sumSeconds / r.count) * 1000, 0) : null,
    // A percentile estimated from buckets is meaningless for a handful of
    // requests (one 4 ms request "has a p95" of 24 ms), so wait for 20.
    p95Ms: r.count >= 20 ? toMs(quantile(0.95, r.buckets)) : null,
  }));
  const signIns = all
    .filter(r => r.method === 'POST' && /login/i.test(r.route))
    .map(r => ({
      route: r.route,
      successful:  r.requests - r.clientErrors - r.serverErrors,
      failed:      r.clientErrors - r.rateLimited,
      rateLimited: r.rateLimited,
      errors:      r.serverErrors,
    }));
  return { routes, signIns };
}

async function buildIntegrations() {
  const [ai, aiDur, email, unhandled] = await Promise.all([
    aiRequests.get(), aiDuration.get(), emailsSent.get(), unhandledErrors.get(),
  ]);
  const aiRows = AI_CALLS.map(([provider, feature]) => {
    const pick = (outcome) => ai.values.find(v =>
      v.labels.provider === provider && v.labels.feature === feature && v.labels.outcome === outcome)?.value || 0;
    const of = (suffix) => aiDur.values.find(v => v.metricName.endsWith(suffix) &&
      v.labels.provider === provider && v.labels.feature === feature)?.value || 0;
    const count = of('_count');
    return {
      provider, feature,
      success: pick('success'), rateLimited: pick('rate_limited'), errors: pick('error'),
      avgSeconds: count ? round(of('_sum') / count, 2) : null,
    };
  });
  const emailOf = (outcome) => email.values.find(v => v.labels.outcome === outcome)?.value || 0;
  return {
    ai: aiRows,
    email: { sent: emailOf('sent'), failed: emailOf('failed') },
    unhandledErrors: unhandled.values[0]?.value || 0,
  };
}

function monitoringSummaryHandler(pgPool) {
  return async (req, res) => {
    try {
      const pingStart = Date.now();
      let dbConnected = false;
      let dbLatencyMs = null;
      try {
        await pgPool.query('SELECT 1');
        dbConnected = true;
        dbLatencyMs = Date.now() - pingStart;
      } catch {}

      const last5m = summarizeWindow(history.slice(-20));
      const latest = history[history.length - 1] || {};
      const [{ routes, signIns }, integrations] = await Promise.all([buildRouteTables(), buildIntegrations()]);

      // Plain-language reasons the platform may need attention.
      const issues = [];
      if (!dbConnected) issues.push({ level: 'critical', message: 'Database is unreachable' });
      if (last5m.requests >= 20 && last5m.serverErrorPct > 5)
        issues.push({ level: 'warning', message: `${last5m.serverErrorPct}% of requests failed with a server error in the last 5 minutes` });
      if (last5m.p95Ms != null && last5m.p95Ms > 2000)
        issues.push({ level: 'warning', message: `Slow responses: 95% of requests took up to ${last5m.p95Ms} ms in the last 5 minutes` });
      if (latest.poolWaiting > 0)
        issues.push({ level: 'warning', message: `${latest.poolWaiting} queries are waiting for a free database connection` });
      if (last5m.loopBusyPct != null && last5m.loopBusyPct > 80)
        issues.push({ level: 'warning', message: `The server's event loop was ${last5m.loopBusyPct}% busy over the last 5 minutes` });
      if (latest.rssMb != null && latest.rssMb > MEMORY_LIMIT_MB * 0.85)
        issues.push({ level: 'warning', message: `Memory use is ${latest.rssMb} MB of the ${MEMORY_LIMIT_MB} MB available` });

      const status = issues.some(i => i.level === 'critical') ? 'critical' : issues.length ? 'warning' : 'healthy';

      res.json({
        generatedAt:     new Date().toISOString(),
        status,
        issues,
        env:             ENV_LABEL,
        nodeVersion:     process.version,
        uptimeSeconds:   Math.round(process.uptime()),
        sampleSeconds:   SAMPLE_SECONDS,
        memoryLimitMb:   MEMORY_LIMIT_MB,
        database: {
          connected: dbConnected,
          latencyMs: dbLatencyMs,
          pool: pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options.max || 10 } : null,
        },
        last5m,
        history:         history.map(({ buckets, ...rest }) => rest),
        routes,
        signIns,
        ...integrations,
        grafanaUrl:      process.env.GRAFANA_DASHBOARD_URL || null,
      });
    } catch (err) {
      console.error('[monitoring summary]', err);
      res.status(500).json({ message: 'Server error' });
    }
  };
}

module.exports = {
  register,
  httpMetrics,
  metricsHandler,
  monitoringSummaryHandler,
  trackPool,
  startSampler,
  markDbReady: () => dbReadyGauge.set(1),
  recordUnhandledError: () => unhandledErrors.inc(),
  recordEmail,
  trackAi,
  startAiTimer,
  // exported for tests
  _routeLabel: routeLabel,
  _quantile: quantile,
};
