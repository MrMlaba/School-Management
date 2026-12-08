// End-to-end test runner. See README.md in this folder.
//
//   npm run test:e2e            API walk-through of every role
//   npm run test:e2e -- --ui    …plus the UI smoke test in headless Chrome
//   npm run test:e2e -- --keep  keep the test database afterwards, to poke at it
//
// It never touches your real data: it creates a throwaway database
// (school_e2e_test) on your LOCAL Postgres, starts a second copy of the backend
// against it on its own port with a dummy email key, and drops the database
// again at the end.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runApiFlow, SYSTEM_ADMIN } from './api-flow.mjs';
import { runUiSmoke } from './ui-smoke.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(HERE, '..', '..');
const FRONTEND = path.resolve(BACKEND, '..', 'school-application-frontend');
const OUT = path.join(HERE, 'output');
const require = createRequire(path.join(BACKEND, 'package.json'));

const args = process.argv.slice(2);
const WITH_UI = args.includes('--ui');
const KEEP_DB = args.includes('--keep');
const TEST_DB = 'school_e2e_test';
// Not 5060/5061: those are SIP ports, which fetch() refuses to connect to.
const API_PORT = Number(process.env.E2E_API_PORT || 5071);
const FE_PORT = Number(process.env.E2E_FE_PORT || 3055);
const API_URL = `http://127.0.0.1:${API_PORT}`;
const FE_URL = `http://localhost:${FE_PORT}`;

require('dotenv').config({ path: path.join(BACKEND, '.env'), quiet: true });
const { Client } = require('pg');

const children = [];
let dbCreated = false;

function fail(msg) { console.error(`\n✖ ${msg}`); process.exitCode = 1; }

// ── Safety: only ever a local Postgres ───────────────────────────────────────
function assertLocalDatabase() {
  const host = process.env.PGHOST;
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error(`E2E tests only run against a local Postgres (PGHOST=localhost in backend/.env). PGHOST is "${host ?? 'not set'}".`);
  }
}
const pgConfig = (database) => ({
  host: process.env.PGHOST, port: Number(process.env.PGPORT) || 5432,
  user: process.env.PGUSER, password: process.env.PGPASSWORD, database,
});

async function withClient(database, fn) {
  const c = new Client(pgConfig(database));
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '0.0.0.0');
  });
}

function start(name, args, { cwd, env, logFile }) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(logFile);
  child.stdout.pipe(log); child.stderr.pipe(log);
  child.exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  children.push({ name, child });
  return child;
}

function stopAll() {
  for (const { child } of children.splice(0)) {
    if (child.exitCode !== null) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
}

async function waitForHttp(url, { child, timeoutMs, what }) {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.exited.then(() => { exited = true; });
  while (Date.now() < deadline) {
    if (exited) throw new Error(`${what} exited during startup — see ${path.relative(process.cwd(), OUT)}`);
    try { const r = await fetch(url); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`${what} did not become ready within ${timeoutMs / 1000} s`);
}

async function textPdf(puppeteer) {
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<h1>Fractions</h1><p>A fraction represents a part of a whole. The numerator is the top number. ' +
      'The denominator is the bottom number and shows how many equal parts the whole is divided into. ' +
      'Equivalent fractions such as one half and two quarters are equal.</p>');
    return Buffer.from(await page.pdf({ format: 'A4' }));
  } finally { await browser.close(); }
}

async function main() {
  assertLocalDatabase();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  if (!(await portFree(API_PORT))) throw new Error(`Port ${API_PORT} is in use (set E2E_API_PORT to another port).`);
  if (WITH_UI) {
    if (!fs.existsSync(path.join(FRONTEND, 'node_modules', 'react-scripts'))) throw new Error('Run `npm install` in school-application-frontend first (needed for --ui).');
    if (!(await portFree(FE_PORT))) throw new Error(`Port ${FE_PORT} is in use (set E2E_FE_PORT to another port).`);
  }

  console.log(`▶ Creating throwaway database "${TEST_DB}" on ${process.env.PGHOST}`);
  await withClient('postgres', async c => {
    await c.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${TEST_DB}`);
  });
  dbCreated = true;

  console.log(`▶ Starting backend on ${API_URL} (log: test/e2e/output/backend.log)`);
  const backend = start('backend', ['server.js'], {
    cwd: BACKEND, logFile: path.join(OUT, 'backend.log'),
    env: {
      ...process.env,
      DATABASE_URL: '',                         // empty = use the PG* vars below, never a hosted DB
      PGDATABASE: TEST_DB,
      PORT: String(API_PORT),
      // Email goes the real Gmail route with fake credentials: Google refuses
      // the sign-in, so every email is attempted and nothing is sent.
      GMAIL_CLIENT_ID: 'e2e-not-real.apps.googleusercontent.com',
      GMAIL_CLIENT_SECRET: 'e2e-not-real',
      GMAIL_REFRESH_TOKEN: 'e2e-not-real',
      GMAIL_SENDER: 'e2e-sender@example.com',
      // Set to empty so the real Resend key in backend/.env isn't picked up.
      RESEND_API_KEY: '',
      RESEND_FROM_EMAIL: '',
      METRICS_TOKEN: 'e2e-metrics-token',
      METRICS_ENV: 'e2e',
      FRONTEND_URL: FE_URL,
    },
  });
  await waitForHttp(`${API_URL}/api/schools`, { child: backend, timeoutMs: 90_000, what: 'Backend' });

  // A fresh database has no system admin. Create the first one the way a real
  // (re)install would, with scripts/create-system-admin.js, which tests it too.
  const created = spawnSync(process.execPath, ['scripts/create-system-admin.js', '--username', SYSTEM_ADMIN.username, '--name', 'E2E Root'], {
    cwd: BACKEND, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATABASE_URL: '', PGDATABASE: TEST_DB, SYSTEM_ADMIN_PASSWORD: SYSTEM_ADMIN.password },
  });
  if (created.status !== 0) throw new Error(`create-system-admin failed: ${(created.stderr || created.stdout).trim()}`);
  // Running it again must refuse: it only ever creates the FIRST admin.
  const again = spawnSync(process.execPath, ['scripts/create-system-admin.js', '--username', 'second_root'], {
    cwd: BACKEND, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATABASE_URL: '', PGDATABASE: TEST_DB, SYSTEM_ADMIN_PASSWORD: 'Another-Pass-123' },
  });
  if (again.status === 0) throw new Error('create-system-admin created a second admin; it must refuse once one exists');

  const puppeteer = require('puppeteer');
  const aiEnabled = Boolean(process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY);
  const api = await runApiFlow({ base: API_URL, textPdf: await textPdf(puppeteer), aiEnabled });
  const all = [...api.results];

  if (WITH_UI) {
    console.log(`\n▶ Starting the React dev server on ${FE_URL} (log: test/e2e/output/frontend.log) — first compile takes a minute`);
    const frontend = start('frontend', [path.join(FRONTEND, 'node_modules', 'react-scripts', 'scripts', 'start.js')], {
      cwd: FRONTEND, logFile: path.join(OUT, 'frontend.log'),
      env: { ...process.env, BROWSER: 'none', PORT: String(FE_PORT), REACT_APP_API_URL: API_URL },
    });
    await waitForHttp(FE_URL, { child: frontend, timeoutMs: 240_000, what: 'React dev server' });
    const ui = await runUiSmoke({ puppeteer, feUrl: FE_URL, apiUrl: API_URL, outDir: OUT, ctx: api.ctx, sysCreds: SYSTEM_ADMIN });
    all.push(...ui.results);
  }

  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(all, null, 2));
  const count = (s) => all.filter(r => r.status === s).length;
  const failed = all.filter(r => r.status === 'fail');
  const known = all.filter(r => r.status === 'known');
  const fixed = all.filter(r => r.status === 'unexpected-pass');

  console.log('\n────────────────────────────────────────');
  console.log(`${count('pass')} passed · ${failed.length} failed · ${known.length} known issues · ${count('skipped')} skipped${fixed.length ? ` · ${fixed.length} known issue(s) now passing` : ''}`);
  for (const r of failed) console.log(`  ✖ [${r.phase}] ${r.name}\n      ${r.note}`);
  for (const r of known) console.log(`  ⚠ known: ${r.name}`);
  for (const r of fixed) console.log(`  ★ now passing — remove its "known" flag: ${r.name}`);
  console.log(`Details: test/e2e/output/results.json${WITH_UI ? ', screenshots in test/e2e/output/screenshots/' : ''}`);
  if (failed.length) process.exitCode = 1;
}

async function cleanup() {
  stopAll();
  if (dbCreated && !KEEP_DB) {
    await withClient('postgres', c => c.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)).catch(e => console.error('Could not drop the test database:', e.message));
  } else if (dbCreated) {
    console.log(`Kept database "${TEST_DB}" (--keep). Drop it later with: DROP DATABASE ${TEST_DB};`);
  }
}

process.once('SIGINT', async () => { await cleanup(); process.exit(130); });

try {
  await main();
} catch (e) {
  fail(e.message);
} finally {
  await cleanup();
}
