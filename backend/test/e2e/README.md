# End-to-end tests

These scripts walk through the whole app the way real people use it. A school is
onboarded, a learner applies, gets accepted and is enrolled. Teachers teach and
mark, students learn, parents follow along and the system admin supports
everyone. The suite checks every response along the way.

The unit tests (`npm test`) check one small piece at a time. These tests check
that the pieces still work **together**.

## Run them

From the `backend` folder (PowerShell or any shell):

```powershell
npm run test:e2e              # API walk-through of every role (~1 min)
npm run test:e2e:ui           # …plus a headless-Chrome click-through of every portal (~5 min)
npm run test:e2e -- --keep    # keep the test database afterwards so you can inspect it
```

The `--ui` run needs `npm install` to have been run in `school-application-frontend`.

If a port is busy, choose another one:

```powershell
$env:E2E_API_PORT = '5072'; $env:E2E_FE_PORT = '3057'; npm run test:e2e:ui
```

Don't use ports 5060 or 5061. They are SIP (internet-phone) ports, and Node's
`fetch()` refuses to connect to them.

The run exits with code 1 if any check fails, so CI can use it.

## Safety: it never touches real data

- It refuses to run unless `PGHOST` in `backend/.env` is `localhost`, `127.0.0.1` or `::1`.
- It creates a **throwaway database** called `school_e2e_test` and drops it at the end.
- It starts its **own copy** of the backend on port 5071. That copy has
  `DATABASE_URL` set to empty, so a hosted database can never be picked up.
- The Gmail credentials are fake. Emails take the real Gmail route, Google refuses the sign-in, and nothing is sent. The checks confirm the admin is told why.
- A fresh database has no system admin, so the runner creates `e2e_root` with
  `npm run create-system-admin` (`scripts/create-system-admin.js`), the same
  way you would after rebuilding a database. It also checks that a second run
  is refused.

## What it covers

`api-flow.mjs` has about 200 checks, grouped into these sections:

| # | Section | Examples |
|---|---------|----------|
| 0 | Platform | migrations ran, `/metrics` locked, unknown routes 404 |
| 1 | System admin onboards a school | create school + admin, duplicate names refused (409), new schools start closed |
| 2 | Applicant applies | closed schools refused, unknown school refused, older app versions that send names still work, an ID number alone doesn't open an application |
| 3–4 | Review and accept | admin sees only their school's applications, admin is told when the applicant wasn't emailed, applicant accepts |
| 5–7 | Setup, enrolment, teachers, timetable | grades, classes, subjects, enrolment creates student + parent logins |
| 8 | Communication | announcements, events |
| 9–11 | Teacher and student | materials (real PDF), assignments with worksheets, submissions, quizzes, marking |
| 12–13 | Reports and parent portal | report cards, parent sees only their own children |
| 14 | System admin | tickets, logs, overview, email setup and test email (school admins locked out) |
| 15 | Security | wrong tokens, wrong roles, other schools' files, teachers limited to their own classes, sign-in lockouts per account, rate limits per person |
| 16 | Rename a school | applications follow the school by id; a new school with the old name sees nothing |
| 17 | Clean-up actions | deletes still work |

`ui-smoke.mjs` logs in through each portal's real login form. It opens every
page and menu item and records:

- crashes (the "Something went wrong" screen)
- console errors
- API calls that return 4xx or 5xx

It also:
- clicks **View** on the teacher's attached worksheet
- checks an applicant can find their application with ID number + email
- checks the class badge on the teacher dashboard isn't clipped
- sends a test email from System Admin → Monitoring and checks the panel says why it wasn't sent

Each role browses from its own fake IP address, so the roles don't share a
rate-limit budget.

## Reading the results

```
270 passed · 0 failed · 0 known issues · 0 skipped
```

- **failed**: something that used to work is broken. Fix it before shipping.
- **known**: a real bug that is written down but not fixed yet. It doesn't fail
  the run. The note says where it lives.
- **now passing**: a known issue started working. Remove its `known:` flag in
  `api-flow.mjs` so it becomes a normal check again.

Full details are in `test/e2e/output/results.json`. Screenshots from `--ui` are
in `test/e2e/output/screenshots/` and server logs in `output/backend.log`. The
`output/` folder is git-ignored.

## Known issues (not fixed yet)

None right now. When you find a bug you won't fix straight away, write the
check for the *correct* behaviour and mark it `{ known: 'what is wrong, and where' }`.
The run stays green, the bug stays visible in every summary, and you're told
the moment it starts passing.

## Adding a check

A real check from `api-flow.mjs`:

```js
await step('Parent cannot open a teacher\'s worksheet directly', async () => {
  expect(await api('GET', `/api/documents/${ctx.worksheetFile}`, { token: ctx.parent, ip: IP.parent }), 403);
});
```

- `api(method, path, { token, body, form, ip })` calls the backend and returns `{ status, data }`.
- `expect(response, 200)` throws unless the status matches (it can also take a list, e.g. `[400, 401]`), and returns the body.
- `assert(condition, message)` is for any other check.
- `{ known: 'why' }` as the third argument of `step` marks a documented bug.

Put the new check in the section where it belongs in the story. Later sections
can use anything earlier sections stored on `ctx` (ids, tokens, credentials).
