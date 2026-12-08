# Monitoring

How the School Platform backend is monitored, and how to set it up locally and in production. Everything here runs on free tiers.

```mermaid
flowchart LR
    BE["☁️ Backend<br/>backend/metrics.js"]
    BE -- "GET /metrics<br/>Bearer METRICS_TOKEN" --> PL["🐳 Local Prometheus<br/>scrapes every 15 s"]
    BE -- "GET /metrics<br/>Bearer METRICS_TOKEN" --> GC["📈 Grafana Cloud (free)<br/>scrapes every 60 s · 14-day history"]
    PL --> GL["📊 Local Grafana<br/>localhost:3001"]
    BE -- "GET /api/system/monitoring<br/>system-admin JWT" --> UI["🛡️ System Admin portal<br/>/system/monitoring · last hour"]
    UI -. "Open in Grafana" .-> GC
```

| Where | What you see | History |
|---|---|---|
| **System Admin → Monitoring** (`/system/monitoring`) | Status, key figures, last-hour charts, endpoints, sign-ins, AI and email | 1 hour, kept in the server's memory, reset on deploy |
| **Grafana Cloud** | The same metrics plus long-range dashboards and alerting | 14 days |
| **Local Prometheus + Grafana** (Docker) | Your local backend while developing; a place to learn PromQL | 15 days on your PC |

## 1. Turn on the metrics endpoint

The backend serves Prometheus metrics at `/metrics`, but only to callers that send `Authorization: Bearer <METRICS_TOKEN>`:

| `METRICS_TOKEN` | `/metrics` responds |
|---|---|
| not set | `404` (endpoint switched off) |
| set, request has no token or a wrong one | `401` |
| set, request has the right token | `200` with the metrics |

Generate a token:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Add it to `backend/.env`:

```env
METRICS_TOKEN=<the value you generated>
```

Restart the backend and check it (PowerShell; `curl.exe` is the real curl, not PowerShell's alias):

```powershell
curl.exe -i http://localhost:5051/metrics                                   # expect 401
curl.exe -H "Authorization: Bearer <token>" http://localhost:5051/metrics   # expect metrics text
```

## 2. Local Prometheus + Grafana (Docker)

```powershell
cd monitoring
Copy-Item .env.example .env      # then put the SAME METRICS_TOKEN in it
docker compose up -d
```

If `docker compose up` fails with *"An attempt was made to access a socket in a way forbidden by its access permissions"*, Windows has reserved that port. Hyper-V/WSL reserve port ranges, and the ranges can change after a reboot. List them with `netsh interface ipv4 show excludedportrange protocol=tcp`, then set `PROMETHEUS_PORT` (or `GRAFANA_PORT`) in `monitoring/.env` to a free port, e.g. `9190`. The URLs below use the default ports.

| Open | What to check |
|---|---|
| http://localhost:9090/targets | `school-backend` is **UP**. A 401 there means the tokens in `backend/.env` and `monitoring/.env` differ. |
| http://localhost:9090/alerts | The rules from `prometheus/alerts.yml` (Inactive / Pending / Firing) |
| http://localhost:3001 | Grafana (user `admin`, password from `monitoring/.env`). Open **Dashboards → School Platform → School Platform — Backend**. |

Stop it with `docker compose down`. Add `-v` to also delete the stored metrics.

The dashboard is provisioned from `grafana/dashboards/school-platform.json` and is read-only in the UI. To change it, edit the JSON and run `docker compose restart grafana`.

## 3. Production: Grafana Cloud (free tier)

Grafana Cloud's **Metrics Endpoint** integration scrapes a public URL for you, so you don't need to run any agent or server.

1. **Render:** make a **new** token for production (don't reuse your local one). This puts it straight on your clipboard, so it never appears on screen or in your terminal history output:
   ```powershell
   node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | Set-Clipboard
   ```
   In the backend service's *Environment*, add `METRICS_TOKEN`, paste, and save. Render redeploys the service. If you need the value again later (for step 3), Render can show it on that page. Before the change, production answers `404` (endpoint off). After the deploy, check that it's on but protected:
   ```powershell
   curl.exe -s -o NUL -w "%{http_code}`n" https://school-platform-rksx.onrender.com/metrics   # expect 401
   ```
2. **Grafana Cloud:** create a free account at grafana.com. It comes with one stack, which includes a hosted Prometheus and Grafana.
3. **Add the scrape job:** *Connections → Add new connection → Metrics Endpoint*.
   - Scrape job URL: `https://school-platform-rksx.onrender.com/metrics`
   - Scrape interval: 1 minute (the default)
   - Authentication: **Bearer**. Paste the token **without** the word `Bearer`.
   - Click *Test connection*. Grafana first calls the URL without the token and expects a 401, then calls it with the token. Then save.
4. **Import the dashboard:** *Dashboards → New → Import*, upload `monitoring/grafana/dashboards/school-platform.json`, and choose your stack's Prometheus data source (`grafanacloud-…-prom`). Pick `production` in the *Environment* selector at the top.
5. **Link it from the portal:** copy the dashboard's URL and add it to Render as `GRAFANA_DASHBOARD_URL`. The **Open in Grafana** button on the Monitoring page uses it.
6. **Alerts (optional):** *Alerting → Alert rules → New alert rule*. Use any expression from `prometheus/alerts.yml`, and add your email as a contact point.

**Free-tier notes**
- The backend exports about 170–300 series, far below the free limit of 10,000. That only holds because route labels are patterns (`/api/teacher/classes/:id`). Never add user IDs, school IDs or raw URLs as labels.
- Render free web services sleep after about 15 minutes without traffic. A scrape every minute counts as traffic, so the service stays awake. That's convenient (no cold starts), but it uses roughly 730 of the free instance hours each month. Check Render's current free-tier terms if you run other free services on the same account.

## Metrics reference

All metrics carry the labels `app="school-platform"` and `env` (`production` or `development`; override with `METRICS_ENV`).

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code` | Requests handled |
| `http_request_duration_seconds` | histogram | `method`, `route` | Response time (buckets 25 ms … 10 s) |
| `db_pool_connections` | gauge | `state` = total / idle / waiting | PostgreSQL pool usage |
| `db_pool_max_connections` | gauge | — | Pool size limit |
| `app_db_ready` | gauge | — | 1 once migrations finished |
| `app_event_loop_active_seconds_total` | counter | — | `rate()` of it = event-loop utilization |
| `app_unhandled_errors_total` | counter | — | Errors reaching the global error handler |
| `ai_requests_total` | counter | `provider`, `feature`, `outcome` | Groq / Gemini calls: success, rate_limited, error |
| `ai_request_duration_seconds` | histogram | `provider`, `feature` | AI response time |
| `emails_sent_total` | counter | `outcome` = sent / failed | Resend emails |
| `process_*`, `nodejs_*` | various | — | Standard Node.js metrics (CPU, memory, GC, heap…) |

`route` values ending in `/*` mean the request was stopped before reaching a handler (by an auth guard, a rate limiter or the readiness gate). `unmatched` means a path outside the API.

On Windows, memory (RSS) can read *lower* than the JS heap (for example 4 MB vs 25 MB). Windows trims the "working set" of idle processes, and that's what RSS reports there. On Render (Linux) RSS is accurate.

## PromQL to try (Prometheus → Graph, or Grafana → Explore)

```promql
# Requests per second over the last 5 minutes
sum(rate(http_requests_total[5m]))

# Share of requests that failed with a server error
sum(rate(http_requests_total{status_code=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))

# 95th-percentile response time, per route
histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[5m])))

# Failed sign-ins in the last hour, per login endpoint
sum by (route) (increase(http_requests_total{route=~".*login.*", status_code="401"}[1h]))
```

Counters only ever go up. `rate()` and `increase()` turn them into "how much per second" and "how much in this window", and they handle the reset to 0 after a restart.
