import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Box, Typography, Button, Chip, CircularProgress, ToggleButton, ToggleButtonGroup,
  Table, TableHead, TableRow, TableCell, TableBody, TableContainer, Tooltip, TextField,
} from '@mui/material';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip as RTooltip, ResponsiveContainer,
} from 'recharts';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import WarningAmberRoundedIcon from '@mui/icons-material/WarningAmberRounded';
import ErrorRoundedIcon        from '@mui/icons-material/ErrorRounded';
import OpenInNewRoundedIcon    from '@mui/icons-material/OpenInNewRounded';
import RefreshRoundedIcon      from '@mui/icons-material/RefreshRounded';
import SystemLayout, { FONT, TEAL, BORDER, SIDEBAR, CARD, INK, INK_SOFT } from '../../components/system/SystemLayout';
import LedgerSheet from '../../components/system/LedgerSheet';
import API_BASE from '../../config';
import { handleUnauthorized } from '../../utils/authGuard';

// Live view of the backend's own metrics (GET /api/system/monitoring). The
// backend samples every 15 s and keeps one hour; Grafana holds the long history.

const POLL_MS = 15000;
const hdr = () => ({ Authorization: `Bearer ${sessionStorage.getItem('systemToken')}` });

// Chart colours — the first two categorical slots, checked for colour-blind
// separation and 3:1 contrast against this portal's card surface (#122040).
const SERIES_1 = '#3987e5'; // blue
const SERIES_2 = '#d95926'; // orange
const GRID     = 'rgba(255,255,255,0.08)';
const AXIS     = 'rgba(255,255,255,0.18)';

// Status colours are only ever shown next to an icon and a text label.
const STATUS = {
  healthy:  { color: '#0ca30c', Icon: CheckCircleRoundedIcon,  label: 'All systems healthy' },
  warning:  { color: '#fab219', Icon: WarningAmberRoundedIcon, label: 'Needs attention' },
  critical: { color: '#d03b3b', Icon: ErrorRoundedIcon,        label: 'Critical' },
};

// ── Formatting ────────────────────────────────────────────────────────────────
const num = (n, digits = 0) => (n == null || Number.isNaN(n)
  ? '—'
  : Number(n).toLocaleString(undefined, { maximumFractionDigits: digits }));

const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const clockSec = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const duration = (seconds) => {
  if (seconds == null) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
};

// ── Building blocks ───────────────────────────────────────────────────────────
const cardSx = { bgcolor: CARD, borderRadius: '10px', border: `1px solid ${BORDER}`, p: 2 };

const StatTile = ({ label, value, unit, sub, alert }) => (
  <Box sx={{ ...cardSx, flex: '1 1 170px', minWidth: 0 }}>
    <Typography sx={{ fontFamily: FONT, fontSize: '0.7rem', color: INK_SOFT, mb: 0.5 }}>{label}</Typography>
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.5 }}>
      <Typography sx={{ fontFamily: FONT, fontSize: '1.45rem', fontWeight: 600, color: INK, lineHeight: 1.2 }}>{value}</Typography>
      {unit && <Typography sx={{ fontFamily: FONT, fontSize: '0.75rem', color: INK_SOFT }}>{unit}</Typography>}
    </Box>
    {sub && <Typography sx={{ fontFamily: FONT, fontSize: '0.68rem', color: INK_SOFT, mt: 0.5 }}>{sub}</Typography>}
    {alert && (() => {
      const s = STATUS[alert.level];
      return (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.75 }}>
          <s.Icon sx={{ fontSize: 14, color: s.color }} />
          <Typography sx={{ fontFamily: FONT, fontSize: '0.68rem', color: INK }}>{alert.text}</Typography>
        </Box>
      );
    })()}
  </Box>
);

// Tooltip: value first (strong), series name after, keyed by a short line.
const ChartTooltip = ({ active, payload, label, unit, digits }) => {
  if (!active || !payload?.length) return null;
  return (
    <Box sx={{ bgcolor: SIDEBAR, border: `1px solid ${BORDER}`, borderRadius: '8px', px: 1.25, py: 1, boxShadow: '0 8px 24px rgba(0,0,0,0.4)' }}>
      <Typography sx={{ fontFamily: FONT, fontSize: '0.68rem', color: INK_SOFT, mb: 0.5 }}>{clockSec(label)}</Typography>
      {payload.map(p => (
        <Box key={p.dataKey} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 12, height: 2, borderRadius: 1, bgcolor: p.color }} />
          <Typography sx={{ fontFamily: FONT, fontSize: '0.78rem', fontWeight: 700, color: INK }}>
            {p.value == null ? '—' : `${num(p.value, digits)} ${unit}`}
          </Typography>
          <Typography sx={{ fontFamily: FONT, fontSize: '0.7rem', color: INK_SOFT }}>{p.name}</Typography>
        </Box>
      ))}
    </Box>
  );
};

// X-axis ticks on whole minutes (every 1, 2, 5… min), at most ~6 of them.
const timeTicks = (data) => {
  if (data.length < 2) return { ticks: undefined, format: clock };
  const min = data[0].t;
  const max = data[data.length - 1].t;
  const spanMin = (max - min) / 60000;
  if (spanMin < 2) return { ticks: [min, max], format: clockSec };
  const stepMs = ([1, 2, 5, 10, 15, 30].find(s => spanMin / s <= 6) || 30) * 60000;
  const ticks = [];
  for (let t = Math.ceil(min / stepMs) * stepMs; t <= max; t += stepMs) ticks.push(t);
  return { ticks, format: clock };
};

// A time-series card. Two or more series get a legend that also shows each
// line's latest value; a single series is named by the title and labelled at
// its end point instead.
const TimeChart = ({ title, data, series, unit, digits = 0 }) => {
  const latest = data[data.length - 1] || {};
  const single = series.length === 1;
  const { ticks, format } = timeTicks(data);
  // Gaps (no requests in a window) stay gaps. A value with gaps on both sides
  // has no neighbour to draw a line to, so it gets a marker instead.
  const isolatedDot = (key, color) => (props) => {
    const { cx, cy, index } = props;
    const isolated = data[index]?.[key] != null && data[index - 1]?.[key] == null && data[index + 1]?.[key] == null;
    if (!isolated || cx == null || cy == null) return <g key={`${key}-${index}`} />;
    return <circle key={`${key}-${index}`} cx={cx} cy={cy} r={4} fill={color} stroke={CARD} strokeWidth={2} />;
  };
  const endLabel = (key) => (props) => {
    const { x, y, index, value } = props;
    if (!single || index !== data.length - 1 || value == null) return null;
    return (
      <text x={x + 6} y={y} dy={4} fill={INK} fontFamily={FONT} fontSize={11} fontWeight={600} key={key}>
        {num(value, digits)}
      </text>
    );
  };
  return (
    <Box sx={{ ...cardSx, flex: '1 1 320px', minWidth: 0 }}>
      <Typography sx={{ fontFamily: FONT, fontWeight: 700, fontSize: '0.78rem', color: INK, mb: single ? 1 : 0.75 }}>
        {title}
      </Typography>
      {!single && (
        <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', mb: 1 }}>
          {series.map(s => (
            <Box key={s.key} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
              <Box sx={{ width: 14, height: 2, borderRadius: 1, bgcolor: s.color }} />
              <Typography sx={{ fontFamily: FONT, fontSize: '0.7rem', color: INK_SOFT }}>{s.name}</Typography>
              <Typography sx={{ fontFamily: FONT, fontSize: '0.72rem', fontWeight: 700, color: INK }}>
                {latest[s.key] == null ? '—' : `${num(latest[s.key], digits)} ${unit}`}
              </Typography>
            </Box>
          ))}
        </Box>
      )}
      {data.length < 2 ? (
        <Box sx={{ height: 170, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Typography sx={{ fontFamily: FONT, fontSize: '0.75rem', color: INK_SOFT, textAlign: 'center', px: 2 }}>
            Collecting data — a new point arrives every 15 seconds.
          </Typography>
        </Box>
      ) : (
        <ResponsiveContainer width="100%" height={170}>
          <LineChart data={data} margin={{ top: 8, right: single ? 40 : 28, left: 0, bottom: 0 }}>
            <CartesianGrid stroke={GRID} vertical={false} />
            <XAxis
              dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']}
              ticks={ticks} tickFormatter={format} minTickGap={24}
              tick={{ fill: INK_SOFT, fontFamily: FONT, fontSize: 10 }}
              axisLine={{ stroke: AXIS }} tickLine={false}
            />
            <YAxis
              width={44} allowDecimals={digits > 0}
              tickFormatter={(v) => num(v, digits)}
              tick={{ fill: INK_SOFT, fontFamily: FONT, fontSize: 10, fontVariantNumeric: 'tabular-nums' }}
              axisLine={false} tickLine={false}
            />
            <RTooltip
              content={<ChartTooltip unit={unit} digits={digits} />}
              cursor={{ stroke: INK_SOFT, strokeWidth: 1 }}
              isAnimationActive={false}
            />
            {series.map(s => (
              <Line
                key={s.key} dataKey={s.key} name={s.name} type="linear"
                stroke={s.color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
                dot={isolatedDot(s.key, s.color)} activeDot={{ r: 4, fill: s.color, stroke: CARD, strokeWidth: 2 }}
                connectNulls={false} isAnimationActive={false}
                label={endLabel(s.key)}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      )}
    </Box>
  );
};

const headSx = {
  fontFamily: FONT, fontWeight: 700, fontSize: '0.66rem', color: INK_SOFT, bgcolor: SIDEBAR,
  textTransform: 'uppercase', letterSpacing: '0.06em', borderBottom: `1px solid ${BORDER}`, py: 1, whiteSpace: 'nowrap',
};
const cellSx = { fontFamily: FONT, fontSize: '0.78rem', color: INK, py: 0.9 };
const numSx  = { ...cellSx, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };

// columns: [{ key, label, numeric, render, hint }]
const DataTable = ({ columns, rows, empty, maxHeight = 420 }) => (
  <TableContainer sx={{ maxHeight, border: `1px solid ${BORDER}`, borderRadius: '6px' }}>
    <Table size="small" stickyHeader>
      <TableHead>
        <TableRow>
          {columns.map(c => (
            <TableCell key={c.key} sx={{ ...headSx, textAlign: c.numeric ? 'right' : 'left' }}>
              {c.hint ? <Tooltip title={c.hint} arrow><span style={{ cursor: 'help', borderBottom: `1px dotted ${INK_SOFT}` }}>{c.label}</span></Tooltip> : c.label}
            </TableCell>
          ))}
        </TableRow>
      </TableHead>
      <TableBody>
        {rows.map((r, i) => (
          <TableRow key={r.id ?? i} hover sx={{ '&:last-child td': { border: 0 } }}>
            {columns.map(c => (
              <TableCell key={c.key} sx={c.numeric ? numSx : cellSx}>
                {c.render ? c.render(r) : c.numeric ? num(r[c.key]) : r[c.key]}
              </TableCell>
            ))}
          </TableRow>
        ))}
        {rows.length === 0 && (
          <TableRow>
            <TableCell colSpan={columns.length} sx={{ ...cellSx, color: INK_SOFT, textAlign: 'center', py: 4 }}>{empty}</TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  </TableContainer>
);

const Row = ({ children }) => (
  <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>{children}</Box>
);

const StatusLine = ({ level, text }) => {
  const s = STATUS[level];
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75 }}>
      <s.Icon sx={{ fontSize: 16, color: s.color, mt: '2px', flexShrink: 0 }} />
      <Typography sx={{ fontFamily: FONT, fontSize: '0.78rem', color: INK }}>{text}</Typography>
    </Box>
  );
};

const darkFieldSx = {
  '& .MuiOutlinedInput-root': {
    fontFamily: FONT, fontSize: '0.85rem', color: INK, borderRadius: '7px',
    '& fieldset': { borderColor: BORDER },
    '&:hover fieldset': { borderColor: INK_SOFT },
    '&.Mui-focused fieldset': { borderColor: TEAL },
  },
  '& input::placeholder': { color: INK_SOFT, opacity: 1 },
};

// Is email set up (GET /api/system/email), and a button to prove it
// (POST /api/system/email/test). Checks production's email without having to
// create a fake application.
const EmailCheck = () => {
  const [setup, setSetup]     = useState(null);
  const [to, setTo]           = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult]   = useState(null);

  useEffect(() => {
    fetch(`${API_BASE}/api/system/email`, { headers: hdr() })
      .then(res => (handleUnauthorized('system', res) || !res.ok ? null : res.json()))
      .then(d => { if (d) setSetup(d); })
      .catch(() => {});
  }, []);

  const send = async (e) => {
    e.preventDefault();
    setSending(true);
    setResult(null);
    try {
      const res = await fetch(`${API_BASE}/api/system/email/test`, {
        method: 'POST',
        headers: { ...hdr(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: to.trim() }),
      });
      if (handleUnauthorized('system', res)) return;
      const d = await res.json().catch(() => ({}));
      setResult(d.sent
        ? { level: 'healthy', text: `Sent from ${d.from}. Check that inbox (and its spam folder).` }
        : { level: 'critical', text: `Not sent: ${d.error || `the server responded with ${res.status}`}.` });
    } catch {
      setResult({ level: 'critical', text: 'Not sent: the server could not be reached.' });
    } finally {
      setSending(false);
    }
  };

  const status = !setup ? null
    : setup.warning ? { level: setup.configured ? 'warning' : 'critical', text: setup.warning }
    : { level: 'healthy', text: `Email is on: sending through ${setup.service} as ${setup.from}.` };

  return (
    <Box sx={{ ...cardSx, mt: 2 }}>
      <Typography sx={{ fontFamily: FONT, fontSize: '0.7rem', color: INK_SOFT, mb: 1 }}>Email setup</Typography>
      {status && <StatusLine {...status} />}
      <Box component="form" onSubmit={send} sx={{ display: 'flex', gap: 1, mt: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
        <TextField
          size="small" type="email" placeholder="Send a test email to…" value={to}
          onChange={e => setTo(e.target.value)} sx={{ ...darkFieldSx, flex: '1 1 260px' }}
          inputProps={{ 'aria-label': 'Send a test email to' }}
        />
        <Button
          type="submit" variant="outlined" size="small" disabled={sending || !to.trim()}
          sx={{ borderColor: BORDER, color: INK, '&.Mui-disabled': { color: INK_SOFT, borderColor: BORDER } }}
        >
          {sending ? 'Sending…' : 'Send test email'}
        </Button>
      </Box>
      {result && <Box sx={{ mt: 1.25 }}><StatusLine {...result} /></Box>}
    </Box>
  );
};

// ── Page ──────────────────────────────────────────────────────────────────────
const ROUTE_SORTS = {
  busiest: { label: 'Busiest',     by: r => r.requests },
  slowest: { label: 'Slowest',     by: r => r.avgMs ?? -1 },
  errors:  { label: 'Most errors', by: r => r.serverErrors * 1000 + r.clientErrors },
};

const SystemMonitoringPage = () => {
  const [data, setData]       = useState(null);
  const [error, setError]     = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [routeSort, setRouteSort]   = useState('busiest');
  const [showSamples, setShowSamples] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch(`${API_BASE}/api/system/monitoring`, { headers: hdr() });
      if (handleUnauthorized('system', res)) return;
      if (!res.ok) {
        throw new Error(
          res.status === 503 ? 'the server is starting up'
          : res.status === 429 ? 'too many requests from this address — it will retry automatically'
          : `the server responded with ${res.status}`,
        );
      }
      setData(await res.json());
      setError(null);
    } catch (e) {
      setError(e.message === 'Failed to fetch' ? 'the server could not be reached' : e.message);
    } finally {
      setRefreshing(false);
    }
  }, []);

  // Poll while the tab is visible; catch up immediately when it becomes visible again.
  useEffect(() => {
    load();
    const id = setInterval(() => { if (document.visibilityState === 'visible') load(); }, POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [load]);

  const chartData = useMemo(() => {
    if (!data) return [];
    const perMin = 60 / data.sampleSeconds;
    return data.history.map(s => ({
      ...s,
      clientErrPm: s.clientErrors * perMin,
      serverErrPm: s.serverErrors * perMin,
    }));
  }, [data]);

  const sortedRoutes = useMemo(() => {
    if (!data) return [];
    const by = ROUTE_SORTS[routeSort].by;
    return [...data.routes].sort((a, b) => by(b) - by(a)).slice(0, 15);
  }, [data, routeSort]);

  if (!data) {
    return (
      <SystemLayout title="Monitoring" subtitle="Live health of the backend">
        <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 1.5 }}>
          {error ? (
            <>
              <Typography sx={{ fontFamily: FONT, fontSize: '0.85rem', color: INK }}>Monitoring data is unavailable: {error}.</Typography>
              <Button variant="outlined" onClick={load} startIcon={<RefreshRoundedIcon />}>Try again</Button>
            </>
          ) : (
            <CircularProgress sx={{ color: TEAL }} size={28} />
          )}
        </Box>
      </SystemLayout>
    );
  }

  const s5 = data.last5m;
  const latest = data.history[data.history.length - 1] || {};
  const db = data.database;
  const status = STATUS[data.status] || STATUS.warning;
  const inUse = db.pool ? db.pool.total - db.pool.idle : null;

  return (
    <SystemLayout title="Monitoring" subtitle="Live backend health">
      <Box sx={{ flex: 1, overflowY: 'auto', p: { xs: 2, md: 3 } }}>
        <Box sx={{ opacity: error ? 0.6 : 1, transition: 'opacity 0.2s' }}>

          {/* ── Status ─────────────────────────────────────────────── */}
          <Box sx={{ ...cardSx, mb: 2, display: 'flex', gap: 2, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <Box sx={{ flex: '1 1 320px', minWidth: 0 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <status.Icon sx={{ color: status.color, fontSize: 22 }} />
                <Typography sx={{ fontFamily: FONT, fontWeight: 700, fontSize: '1rem', color: INK }}>{status.label}</Typography>
                <Chip label={data.env} size="small" sx={{ height: 20, fontSize: '0.66rem', fontWeight: 700, bgcolor: `${TEAL}18`, color: TEAL }} />
              </Box>
              {data.issues.length > 0 ? (
                <Box component="ul" sx={{ m: 0, mt: 1, pl: 3.5 }}>
                  {data.issues.map(i => (
                    <Typography component="li" key={i.message} sx={{ fontFamily: FONT, fontSize: '0.78rem', color: INK, mb: 0.25 }}>
                      {i.message}
                    </Typography>
                  ))}
                </Box>
              ) : (
                <Typography sx={{ fontFamily: FONT, fontSize: '0.78rem', color: INK_SOFT, mt: 0.75 }}>
                  Database reachable, error rate, response times, memory and CPU are all within normal limits.
                </Typography>
              )}
              <Typography sx={{ fontFamily: FONT, fontSize: '0.68rem', color: INK_SOFT, mt: 1 }}>
                {error
                  ? `Couldn't refresh (${error}) — showing data from ${clockSec(data.generatedAt)}.`
                  : `Updated ${clockSec(data.generatedAt)} · refreshes every 15 seconds while this tab is open.`}
              </Typography>
            </Box>
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
              <Button
                variant="outlined" size="small" onClick={load} disabled={refreshing}
                startIcon={<RefreshRoundedIcon />}
                sx={{ borderColor: BORDER, color: INK_SOFT }}
              >
                Refresh
              </Button>
              {data.grafanaUrl ? (
                <Button
                  variant="contained" size="small" href={data.grafanaUrl} target="_blank" rel="noopener noreferrer"
                  endIcon={<OpenInNewRoundedIcon />}
                  sx={{ bgcolor: TEAL, color: '#04201d', '&:hover': { bgcolor: '#00b3a3' } }}
                >
                  Open in Grafana
                </Button>
              ) : (
                <Tooltip arrow title="Set GRAFANA_DASHBOARD_URL in the backend's environment to link your Grafana dashboard here.">
                  <span><Button size="small" disabled endIcon={<OpenInNewRoundedIcon />}>Grafana not linked</Button></span>
                </Tooltip>
              )}
            </Box>
          </Box>

          {/* ── Key figures ────────────────────────────────────────── */}
          <LedgerSheet title="At a glance" meta="last 5 minutes unless stated">
            <Row>
              <StatTile label="Uptime" value={duration(data.uptimeSeconds)} sub={`since last restart · Node ${data.nodeVersion}`} />
              <StatTile label="Requests" value={num(s5.rpm, 1)} unit="/ min" sub={`${num(s5.requests)} in the last ${Math.round(s5.windowSeconds / 60) || '<1'} min`} />
              <StatTile
                label="Server errors" value={num(s5.serverErrorPct, 1)} unit="%"
                sub={`${num(s5.serverErrors)} of ${num(s5.requests)} requests (5xx)`}
                alert={s5.requests >= 20 && s5.serverErrorPct > 5 ? { level: 'warning', text: 'Above 5%' } : null}
              />
              <StatTile
                label="Response time (p95)" value={num(s5.p95Ms)} unit="ms"
                sub={`median ${num(s5.p50Ms)} ms · 95% of requests were faster`}
                alert={s5.p95Ms > 2000 ? { level: 'warning', text: 'Slower than 2 s' } : null}
              />
            </Row>
            <Box sx={{ height: 16 }} />
            <Row>
              <StatTile
                label="Memory" value={num(latest.rssMb)} unit="MB"
                sub={`of ${num(data.memoryLimitMb)} MB · JS heap ${num(latest.heapMb)} MB`}
                alert={latest.rssMb > data.memoryLimitMb * 0.85 ? { level: 'warning', text: 'Near the limit' } : null}
              />
              <StatTile label="CPU" value={num(s5.cpuPct, 1)} unit="%" sub={`event loop ${num(s5.loopBusyPct, 1)}% busy`} />
              <StatTile
                label="Database" value={db.connected ? num(db.latencyMs) : 'Down'} unit={db.connected ? 'ms' : ''}
                sub={db.pool ? `${num(inUse)} of ${num(db.pool.max)} connections in use · ${num(db.pool.waiting)} waiting` : 'pool not tracked'}
                alert={!db.connected ? { level: 'critical', text: 'Unreachable' } : db.pool?.waiting > 0 ? { level: 'warning', text: 'Queries are queueing' } : null}
              />
              <StatTile
                label="Unhandled errors" value={num(data.unhandledErrors)}
                sub="since last restart · details in system_errors"
                alert={data.unhandledErrors > 0 ? { level: 'warning', text: 'Check the server logs' } : null}
              />
            </Row>
          </LedgerSheet>

          {/* ── Trends ─────────────────────────────────────────────── */}
          <LedgerSheet title="Last hour" meta={`${data.history.length} samples · resets on restart`}>
            <Row>
              <TimeChart title="Requests per minute" unit="/min" digits={1} data={chartData}
                series={[{ key: 'rpm', name: 'Requests', color: SERIES_1 }]} />
              <TimeChart title="Errors per minute" unit="/min" digits={1} data={chartData}
                series={[
                  { key: 'clientErrPm', name: 'Client errors (4xx)', color: SERIES_1 },
                  { key: 'serverErrPm', name: 'Server errors (5xx)', color: SERIES_2 },
                ]} />
            </Row>
            <Box sx={{ height: 16 }} />
            <Row>
              <TimeChart title="Response time (ms)" unit="ms" data={chartData}
                series={[
                  { key: 'p50Ms', name: 'Median', color: SERIES_1 },
                  { key: 'p95Ms', name: '95th percentile', color: SERIES_2 },
                ]} />
              <TimeChart title="Memory (MB)" unit="MB" data={chartData}
                series={[
                  { key: 'rssMb', name: 'Process (RSS)', color: SERIES_1 },
                  { key: 'heapMb', name: 'JS heap', color: SERIES_2 },
                ]} />
              <TimeChart title="CPU and event loop (%)" unit="%" digits={1} data={chartData}
                series={[
                  { key: 'cpuPct', name: 'CPU', color: SERIES_1 },
                  { key: 'loopBusyPct', name: 'Event loop busy', color: SERIES_2 },
                ]} />
            </Row>
            <Box sx={{ mt: 2 }}>
              <Button size="small" onClick={() => setShowSamples(v => !v)} sx={{ color: TEAL }}>
                {showSamples ? 'Hide the samples table' : 'Show the last 20 samples as a table'}
              </Button>
              {showSamples && (
                <Box sx={{ mt: 1 }}>
                  <DataTable
                    empty="No samples yet."
                    rows={[...chartData].slice(-20).reverse().map(s => ({ ...s, id: s.t }))}
                    columns={[
                      { key: 't', label: 'Time', render: r => clockSec(r.t) },
                      { key: 'rpm', label: 'Req/min', numeric: true, render: r => num(r.rpm, 1) },
                      { key: 'clientErrors', label: '4xx', numeric: true },
                      { key: 'serverErrors', label: '5xx', numeric: true },
                      { key: 'p50Ms', label: 'Median ms', numeric: true },
                      { key: 'p95Ms', label: 'p95 ms', numeric: true },
                      { key: 'cpuPct', label: 'CPU %', numeric: true, render: r => num(r.cpuPct, 1) },
                      { key: 'loopBusyPct', label: 'Loop %', numeric: true, render: r => num(r.loopBusyPct, 1) },
                      { key: 'rssMb', label: 'RSS MB', numeric: true },
                      { key: 'heapMb', label: 'Heap MB', numeric: true },
                      { key: 'poolWaiting', label: 'DB waiting', numeric: true },
                    ]}
                  />
                </Box>
              )}
            </Box>
          </LedgerSheet>

          {/* ── Endpoints ──────────────────────────────────────────── */}
          <LedgerSheet title="Endpoints" meta={`${data.routes.length} active since last restart · top 15 shown`}>
            <ToggleButtonGroup
              exclusive size="small" value={routeSort}
              onChange={(_, v) => v && setRouteSort(v)}
              sx={{ mb: 1.5, '& .MuiToggleButton-root': { fontFamily: FONT, textTransform: 'none', fontSize: '0.74rem', px: 1.5, color: INK_SOFT, borderColor: BORDER } }}
            >
              {Object.entries(ROUTE_SORTS).map(([k, v]) => <ToggleButton key={k} value={k}>{v.label}</ToggleButton>)}
            </ToggleButtonGroup>
            <DataTable
              empty="No requests since the last restart."
              rows={sortedRoutes.map(r => ({ ...r, id: `${r.method} ${r.route}` }))}
              columns={[
                { key: 'method', label: 'Method', render: r => <Box component="span" sx={{ fontFamily: 'monospace', color: INK_SOFT }}>{r.method}</Box> },
                { key: 'route', label: 'Route', hint: 'Route pattern. "/*" = stopped before reaching a route (auth, rate limit, not found). "unmatched" = outside the API.',
                  render: r => <Box component="span" sx={{ fontFamily: 'monospace', fontSize: '0.76rem', wordBreak: 'break-all' }}>{r.route}</Box> },
                { key: 'requests', label: 'Requests', numeric: true },
                { key: 'clientErrors', label: '4xx', numeric: true },
                { key: 'serverErrors', label: '5xx', numeric: true },
                { key: 'avgMs', label: 'Avg ms', numeric: true },
                { key: 'p95Ms', label: 'p95 ms', numeric: true, hint: '95th-percentile response time, shown once a route has 20+ requests' },
              ]}
            />
          </LedgerSheet>

          {/* ── Security ───────────────────────────────────────────── */}
          <LedgerSheet title="Sign-in attempts" meta="since last restart">
            <DataTable
              empty="No sign-in attempts since the last restart."
              rows={data.signIns.map(r => ({ ...r, id: r.route }))}
              columns={[
                { key: 'route', label: 'Login endpoint', render: r => <Box component="span" sx={{ fontFamily: 'monospace', fontSize: '0.76rem' }}>{r.route}</Box> },
                { key: 'successful', label: 'Successful', numeric: true },
                { key: 'failed', label: 'Failed', numeric: true, hint: 'Wrong credentials or a bad request (4xx other than 429)' },
                { key: 'rateLimited', label: 'Rate-limited', numeric: true, hint: 'Blocked by the login rate limiter (429) — repeated failures from one address' },
                { key: 'errors', label: 'Server errors', numeric: true },
              ]}
            />
          </LedgerSheet>

          {/* ── Integrations ───────────────────────────────────────── */}
          <LedgerSheet title="External services" meta="since last restart">
            <DataTable
              empty="No AI providers configured."
              rows={data.ai.map(r => ({ ...r, id: `${r.provider}-${r.feature}` }))}
              columns={[
                { key: 'provider', label: 'AI provider', render: r => (r.provider === 'groq' ? 'Groq' : 'Google Gemini') },
                { key: 'feature', label: 'Used for', render: r => (r.feature === 'quiz' ? 'Quiz generation' : 'Admin AI chat') },
                { key: 'success', label: 'Succeeded', numeric: true },
                { key: 'rateLimited', label: 'Rate-limited', numeric: true, hint: 'The provider refused because a free-tier limit was hit (429)' },
                { key: 'errors', label: 'Failed', numeric: true },
                { key: 'avgSeconds', label: 'Avg time', numeric: true, render: r => (r.avgSeconds == null ? '—' : `${num(r.avgSeconds, 1)} s`) },
              ]}
            />
            <Box sx={{ height: 16 }} />
            <Row>
              <StatTile label="Emails sent" value={num(data.email.sent)} sub="application status emails" />
              <StatTile
                label="Emails failed" value={num(data.email.failed)}
                sub="refused by the email service, or not set up"
                alert={data.email.failed > 0 ? { level: 'warning', text: 'See "Email setup" below' } : null}
              />
            </Row>
            <EmailCheck />
          </LedgerSheet>

          <Typography sx={{ fontFamily: FONT, fontSize: '0.7rem', color: INK_SOFT, textAlign: 'center', pb: 2 }}>
            These figures are kept in the server's memory and reset when it restarts or redeploys.
            {data.grafanaUrl ? ' Grafana keeps 14 days of history.' : ''}
          </Typography>
        </Box>
      </Box>
    </SystemLayout>
  );
};

export default SystemMonitoringPage;
