# System Architecture

A multi-tenant school management platform with a React single-page app on **Vercel**, an Express API on **Render**, and a hosted **PostgreSQL** database. Each school's data is kept separate by `school_id`, which is carried in every user's JWT and applied in every query.

```mermaid
flowchart TB
    subgraph USERS["👥 Users — browser / installable PWA"]
        direction LR
        PUB["🌍 Public & Applicants"]
        ADM["🏫 School Admin"]
        TCH["👩‍🏫 Teacher"]
        STU["🎒 Student"]
        PAR["👪 Parent"]
        SYS["🛡️ System Admin / IT Team"]
    end

    subgraph VERCEL["▲ Vercel — Frontend · React 19 SPA (Create React App)"]
        direction TB
        SW["📶 Service worker + offline banner"]
        ROUTER["🧭 React Router v7<br/>5 role guards: Admin · Teacher · Student · Parent · System"]
        PAGES["🖥️ Portals<br/>Home · School profile · Apply · Applicant dashboard<br/>Management · Setup · Timetable · Gradebook · Quizzes · Chat · /system/*"]
        UIKIT["🎨 MUI v7 · 📊 Recharts · 📑 XLSX export"]
        TOKENS["🔑 sessionStorage — one JWT per role<br/>🚪 authGuard.js: 401 → clear token + redirect"]
    end

    GMAPS["🗺️ Google Maps<br/>Places autocomplete + Geocoding"]

    subgraph RENDER["☁️ Render — Backend · Docker (Node 20 + Chromium)"]
        direction TB
        subgraph PIPE["🧱 Express 5 request pipeline"]
            direction LR
            CORS["🌐 CORS<br/>allow-list"] --> GATE["⏳ dbReady gate<br/>503 until migrated"] --> RL["🚦 Rate limits<br/>per person / per IP + per-login"] --> JWT["🔐 JWT guard<br/>5 secrets, 1 per role"]
        end
        subgraph ROUTES["🛣️ API routes"]
            direction LR
            R_PUB["🔓 Public<br/>/api/schools · /api/applications<br/>role logins · applicant lookup"]
            R_MGT["🏫 /api/management · /api/setup<br/>enrollment · years/terms · classes<br/>timetable · events · reports · tickets"]
            R_TCH["👩‍🏫 /api/teacher<br/>assignments · marks · gradebook<br/>exam scans · materials · AI quizzes"]
            R_STU["🎒 /api/student<br/>timetable · submissions · results<br/>report card · quizzes · class chat"]
            R_PAR["👪 /api/parent<br/>children · reports · announcements · events"]
            R_SYS["🛡️ /api/system<br/>schools · admins · team · logs<br/>tickets · health · monitoring · AI assistant"]
        end
        subgraph SVC["⚙️ Shared services"]
            direction LR
            SCOPE["🧮 classScope.js<br/>who is in which class"]
            AUDIT["📝 logAudit"]
            UPLOAD["📎 multer<br/>in-memory, 5 MB"]
            PARSE["📖 pdf-parse · mammoth<br/>document → text"]
            PDF["📄 Puppeteer + Chromium<br/>report-card PDFs"]
            MIG["🔄 node-pg-migrate<br/>runs on boot"]
            METRICS["📈 metrics.js<br/>Prometheus counters · /metrics"]
        end
        PIPE --> ROUTES --> SVC
    end

    subgraph DATA["🐘 PostgreSQL — hosted · multi-tenant by school_id"]
        direction LR
        T_TEN["🏛️ Tenancy<br/>schools · school_admins · system_admin"]
        T_PPL["👤 People<br/>enrolled_students · teachers · parents · applications"]
        T_ACA["📚 Academics<br/>years · terms · classes · subjects · timetable_slots"]
        T_ASM["📝 Assessment<br/>assignments · exams · marks · results · quizzes"]
        T_COM["💬 Comms<br/>chat · announcements · events · support_tickets"]
        T_FIL["🗂️ Files stored as BYTEA<br/>document_files · school_images · school_logos"]
        T_OPS["📋 Ops<br/>audit_logs · grade_audit_log · system_errors"]
    end

    subgraph EXT["🔌 External APIs"]
        direction LR
        GROQ["🤖 Groq<br/>gpt-oss-20b — quiz generation<br/>gpt-oss-120b — system AI chat"]
        GEM["✨ Google Gemini 1.5 Flash<br/>quiz generation, takes turns with Groq"]
        RESEND["✉️ Gmail API<br/>application status emails<br/>(Resend if a domain is verified)"]
    end

    subgraph OBS["📈 Monitoring — free tier"]
        direction LR
        GCLOUD["📈 Grafana Cloud<br/>hosted Prometheus + Grafana<br/>scrapes every 60 s · 14-day history"]
        LOCALMON["🐳 Local Prometheus + Grafana<br/>docker compose in monitoring/"]
    end

    subgraph DEVOPS["🛠️ Delivery"]
        direction LR
        GH["🐙 GitHub repo"] --> CI["✅ GitHub Actions CI<br/>FE: build + Jest tests<br/>BE: node --check + unit tests<br/>+ boot on fresh postgres:16 + /metrics check"]
        GH -. "auto-deploy" .-> VDEP["▲ Vercel build"]
        GH -. "auto-deploy" .-> RDEP["☁️ Render Docker build"]
    end

    USERS ==> VERCEL
    PAGES -- "🌐 HTTPS · fetch + Bearer JWT · JSON" --> CORS
    PAGES -. "address lookup" .-> GMAPS
    ROUTES -- "🔗 pg Pool (max 20)" --> DATA
    MIG --> DATA
    ROUTES --> GROQ
    ROUTES --> GEM
    ROUTES --> RESEND
    GCLOUD -- "🔐 scrape GET /metrics<br/>Bearer METRICS_TOKEN" --> METRICS
    LOCALMON -. "scrape (local dev)" .-> METRICS
    VDEP -.-> VERCEL
    RDEP -.-> RENDER
```

**Legend:** thick arrows are user traffic, solid arrows are calls made while the app runs, and dotted arrows are deployments or optional lookups.

## Components

| Layer | Technology | Where in the repo |
|---|---|---|
| ▲ Frontend | React 19, React Router v7, MUI v7, Recharts, service worker | [`school-application-frontend/`](../school-application-frontend/) |
| ☁️ Backend | Node 20, Express 5, Docker image with Chromium | [`backend/server.js`](../backend/server.js), [`backend/routes/`](../backend/routes/) |
| 🔐 Auth | JWT with one secret per role, bcrypt, express-rate-limit | [`backend/auth.js`](../backend/auth.js), [`backend/rateLimits.js`](../backend/rateLimits.js), role guards in each route module |
| 🐘 Database | PostgreSQL via `pg`, schema managed by node-pg-migrate | [`backend/db-config.js`](../backend/db-config.js), [`backend/migrations/`](../backend/migrations/) |
| 🤖 AI | Groq (gpt-oss models) and Google Gemini | [`backend/routes/quizRoutes.js`](../backend/routes/quizRoutes.js), [`backend/routes/systemRoutes.js`](../backend/routes/systemRoutes.js) |
| ✉️ Email | Gmail API over HTTPS (Resend also supported) | [`backend/email.js`](../backend/email.js), [`backend/gmailSender.js`](../backend/gmailSender.js), [`backend/statusEmail.js`](../backend/statusEmail.js), setup in [`docs/EMAIL.md`](EMAIL.md) |
| 📈 Monitoring | prom-client, Prometheus, Grafana (Cloud free tier + local Docker) | [`backend/metrics.js`](../backend/metrics.js), [`monitoring/`](../monitoring/), System Admin → Monitoring |
| ✅ CI | GitHub Actions | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) |

## Authentication

Each role has its own login route, signing secret and sessionStorage key. A token signed for one role is rejected on every other role's routes.

| Role | Login page | Secret env var | Token lifetime | sessionStorage key |
|---|---|---|---|---|
| 🏫 School Admin | `/login` | `JWT_SECRET` | 8h | `adminToken` |
| 👩‍🏫 Teacher | `/teacher-login` | `TEACHER_JWT_SECRET` | 8h | `teacherToken` |
| 🎒 Student | `/student-login` | `STUDENT_JWT_SECRET` | 8h | `studentToken` |
| 👪 Parent | `/parent-login` | `PARENT_JWT_SECRET` | 8h | `parentToken` |
| 🛡️ System Admin | `/system` | `SYSTEM_JWT_SECRET` | 4h | `systemToken` |

## Example request: a teacher generates an AI quiz from a PDF

1. 🖥️ The React page sends `POST /api/teacher/...` with `teacherToken` as a Bearer header.
2. 🧱 The request goes through the pipeline in order:
   - CORS checks it came from an allowed origin.
   - The `dbReady` gate checks migrations have finished.
   - The rate limiter counts it against this teacher's own budget, keyed by the verified token rather than the school's shared IP (see `rateLimits.js`).
   - `requireTeacher` checks the JWT against `TEACHER_JWT_SECRET` and reads `schoolId` from it.
3. 📎 multer keeps the uploaded file in memory, and 📖 pdf-parse turns it into text.
4. 🤖 / ✨ The text goes to Groq or Gemini. When both keys are set, they take turns per request.
5. 🐘 The questions are saved to `quizzes` / `quiz_questions`, filtered by `school_id`.
6. 🚪 If the token has expired, the API returns 401 and `authGuard.js` logs the teacher out and redirects them.

## Design decisions

- **Files are stored in Postgres, not on disk.** Render's filesystem is wiped on every deploy, so uploads are kept as BYTEA in the database. The `backend/uploads/` folder is legacy.
- **Email goes over HTTPS: the Gmail API (or Resend, given a verified domain).** Render's free plan blocks the SMTP ports, so ordinary mail servers can't be used from it. A failed email never undoes the action that triggered it; the admin is told instead. See [`docs/EMAIL.md`](EMAIL.md).
- **The backend runs in Docker.** Puppeteer needs a real Chromium to turn HTML report cards into PDFs, and the Dockerfile installs it from Debian's package repository.
- **Migrations run on boot.** `app.listen()` starts before migrations finish, so the `dbReady` gate returns 503 until they're done. This avoids a startup race that once caused an outage.
- **CI rebuilds the database from scratch.** The backend job runs every migration against an empty `postgres:16` and waits for `/api/schools` to respond. That's the same path used to rebuild if the production database is ever lost.
- **Monitoring uses pull-based metrics.** The backend only counts and exposes numbers at a token-protected `/metrics`. Prometheus (Grafana Cloud in production) pulls them on a schedule and keeps the history. Labels hold route *patterns*, never IDs, which keeps the series count low enough for the free tier. See [`monitoring/README.md`](../monitoring/README.md).
- **Class membership has one definition.** [`backend/classScope.js`](../backend/classScope.js) is the only place that decides whether a student is in a class. Teacher lists, attendance, gradebooks and student visibility all use it.

## Local development

| | Local | Production |
|---|---|---|
| Frontend | `localhost:3000` | Vercel |
| Backend | `localhost:5051` (`PORT` in `backend/.env`) | Render |
| Database | Local Postgres (`PGHOST=localhost`) | Hosted Postgres (`DATABASE_URL`) |

The two databases are separate. Pushing to GitHub deploys code only and never copies data. Migrations run against whichever database the running server points at.
