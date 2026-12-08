// Creates the FIRST system admin on a database that has none.
//
// Every other account in the app is created by someone already signed in: a
// system admin creates schools and their admins, school admins create
// teachers, and so on. The very first system admin has nobody to create them,
// so on a brand-new or rebuilt database, run this once:
//
//   cd backend
//   npm run create-system-admin -- --username your.name --name "Your Name"
//
// It asks for the password twice, without showing it. (For scripts, set
// SYSTEM_ADMIN_PASSWORD instead; the prompt is skipped when there's no terminal.)
//
// Safety:
//   • It writes to the database backend/.env points at (the same one the app
//     uses) and prints which one before doing anything.
//   • It refuses if ANY system admin already exists, so it can't be used to slip
//     an extra admin into a live system. Add more admins from System Admin → Team.
//   • That check is the very first thing it does: before asking for a password
//     and before running migrations. So on a database that already has an admin
//     (like production) it reads one number and changes nothing at all.
//   • Only on a database with no admins does it run pending migrations, so it
//     also works on a completely empty database.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const readline = require('readline');
const bcrypt = require('bcrypt');
const { Client } = require('pg');
const dbConfig = require('../db-config');
const { runMigrations } = require('../migrate');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

function describeTarget() {
  if (dbConfig.connectionString) {
    try {
      const u = new URL(dbConfig.connectionString);
      return `${u.pathname.slice(1)} on ${u.hostname} (from DATABASE_URL)`;
    } catch {
      return 'the database in DATABASE_URL';
    }
  }
  return `${dbConfig.database} on ${dbConfig.host}:${dbConfig.port}`;
}

// Reads a line without echoing what's typed.
function askHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => { if (!muted || s.includes('\n')) rl.output.write(muted ? '\n' : s); };
    rl.question(question, answer => { rl.close(); resolve(answer); });
    muted = true;
  });
}

const alreadyHasAdmins = (n) =>
  new Error(`This database already has ${n} system admin(s). Nothing was changed. Add more from System Admin → Team.`);

// How many system admins exist, or 0 if the table isn't there yet (empty database).
// Read-only: it never creates or migrates anything.
async function countExistingAdmins() {
  const client = new Client(dbConfig);
  await client.connect();
  try {
    const { rows: [t] } = await client.query(`SELECT to_regclass('public.system_admin') IS NOT NULL AS exists`);
    if (!t.exists) return 0;
    const { rows: [c] } = await client.query('SELECT COUNT(*)::int AS n FROM system_admin');
    return c.n;
  } finally {
    await client.end();
  }
}

async function main() {
  const username = (arg('username') || '').trim();
  const name = (arg('name') || username).trim();
  if (!username) {
    throw new Error('Usage: npm run create-system-admin -- --username <username> [--name "Full Name"]');
  }

  console.log(`Database: ${describeTarget()}`);

  // Check first, so a database that already has an admin is left exactly as it was.
  const existing = await countExistingAdmins();
  if (existing > 0) throw alreadyHasAdmins(existing);

  let password = process.env.SYSTEM_ADMIN_PASSWORD;
  if (!password) {
    if (!process.stdin.isTTY) throw new Error('No terminal to ask for a password: set SYSTEM_ADMIN_PASSWORD.');
    password = await askHidden('Password (min 8 characters): ');
    const again = await askHidden('Type it again: ');
    if (password !== again) throw new Error('The passwords did not match. Nothing was changed.');
  }
  if (password.length < 8) throw new Error('The password must be at least 8 characters. Nothing was changed.');

  await runMigrations();

  const client = new Client(dbConfig);
  await client.connect();
  try {
    await client.query('BEGIN');
    // Checked again, under a lock, so two runs at the same moment can't both
    // see "no admins yet" and both insert one.
    await client.query('LOCK TABLE system_admin IN EXCLUSIVE MODE');
    const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM system_admin');
    if (rows[0].n > 0) {
      await client.query('ROLLBACK');
      throw alreadyHasAdmins(rows[0].n);
    }
    const hash = await bcrypt.hash(password, 10);
    await client.query(
      `INSERT INTO system_admin (name, username, password_hash, created_by) VALUES ($1, $2, $3, 'create-system-admin script')`,
      [name, username, hash]
    );
    await client.query('COMMIT');
    console.log(`✅ Created system admin "${username}". Sign in at /system.`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().then(
  () => process.exit(0),
  (err) => { console.error(`✖ ${err.message}`); process.exit(1); }
);
