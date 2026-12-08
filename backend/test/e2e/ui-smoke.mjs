// UI smoke test in headless Chrome: logs in through each portal's real login
// form, opens every page and dashboard section, and records crashes (the
// ErrorBoundary's "Something went wrong"), console errors and failed API calls.
// Runs after api-flow.mjs, using the accounts and records it created.

import fs from 'node:fs';
import path from 'node:path';

const CRASH_TEXT = 'Something went wrong';

/**
 * @param {object} o
 * @param {object} o.puppeteer  the puppeteer module
 * @param {string} o.feUrl      React dev server, e.g. http://localhost:3055
 * @param {string} o.apiUrl     backend the frontend talks to
 * @param {string} o.outDir     where screenshots go
 * @param {object} o.ctx        ids and credentials from runApiFlow
 * @param {object} o.sysCreds   system admin { username, password }
 */
export async function runUiSmoke({ puppeteer, feUrl, apiUrl, outDir, ctx, sysCreds, log = console.log }) {
  const results = [];
  const shots = path.join(outDir, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  const browser = await puppeteer.launch({ headless: true });

  const ROLES = [
    { name: 'public', ip: '10.50.0.1', pages: ['/', `/schools/${ctx.schoolId}`, '/apply', '/login-applicant'], applicant: ctx.app1 },
    { name: 'system', ip: '10.50.0.2', login: ['/system', sysCreds, '/system/dashboard'],
      pages: ['dashboard', 'schools', 'admins', 'logs', 'monitoring', 'tickets', 'team', 'school-setup', 'school-teachers', 'school-timetable'].map(p => `/system/${p}`),
      emailCheck: true },
    { name: 'admin', ip: '10.50.0.3', login: ['/login', ctx.adminCreds, '/admin'],
      sections: ['/management', ['Dashboard', 'School Setup', 'Students', 'Teachers', 'Timetable', 'Events', 'Announcements', 'Reports', 'Support']],
      pages: ['/admin', '/students', '/setup', '/timetable'] },
    { name: 'teacher', ip: '10.50.0.4', login: ['/teacher-login', ctx.teacherCreds, '/teacher/dashboard'],
      sections: ['/teacher/dashboard', ['Dashboard', 'Timetable', 'Attendance', 'Students', 'Assignments', 'Assessments', 'Learning Materials', 'AI Quizzes']],
      pages: [`/teacher/gradebook/${ctx.class8}`], badge: '10A' },
    { name: 'student', ip: '10.50.0.5', login: ['/student-login', ctx.studentCreds, '/student-dashboard'],
      sections: ['/student-dashboard', ['Overview', 'Announcements', 'Assignments', 'Quizzes', 'Results', 'Deadlines', 'Exams', 'Attendance', 'Materials', 'My Profile']],
      pages: ['/student/timetable', `/assignments/${ctx.asgId}`, '/classroom-chat/8'],
      worksheet: `/assignments/${ctx.asgId}` },
    { name: 'parent', ip: '10.50.0.6', login: ['/parent-login', ctx.parentCreds, '/parent/dashboard'],
      sections: ['/parent/dashboard', ['My Children', 'Announcements', 'Events']] },
  ];

  try {
    for (const role of ROLES) {
      log(`\n=== UI — ${role.name}`);
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      await page.setViewport({ width: 1440, height: 900 });

      // Each role browses from its own IP, like real users, so they don't
      // share one rate-limit budget.
      await page.setRequestInterception(true);
      page.on('request', r => {
        if (r.isInterceptResolutionHandled()) return;
        if (r.url().startsWith(apiUrl)) r.continue({ headers: { ...r.headers(), 'x-forwarded-for': role.ip } });
        else r.continue();
      });
      let cur = null;
      page.on('console', m => { if (cur && m.type() === 'error') cur.push(`console: ${m.text().slice(0, 200)}`); });
      page.on('pageerror', e => { if (cur) cur.push(`page error: ${String(e.message).slice(0, 200)}`); });
      page.on('response', r => {
        if (cur && r.url().startsWith(apiUrl) && r.status() >= 400) cur.push(`api: ${r.status()} ${r.request().method()} ${r.url().replace(apiUrl, '')}`);
      });
      const settle = async () => { try { await page.waitForNetworkIdle({ idleTime: 700, timeout: 12000 }); } catch {} };
      const shot = (label) => page.screenshot({ path: path.join(shots, `${role.name}__${label.replace(/\W+/g, '_').slice(0, 40)}.png`) });

      async function check(name, fn) {
        cur = [];
        try {
          await fn();
          if (await page.evaluate(t => document.body.innerText.includes(t), CRASH_TEXT)) cur.push('page crashed (error boundary shown)');
        } catch (e) { cur.push(e.message.slice(0, 200)); }
        const problems = [...new Set(cur)];
        cur = null;
        results.push({ phase: `UI — ${role.name}`, name, status: problems.length ? 'fail' : 'pass', note: problems.join(' | ') });
        log(`  ${problems.length ? 'FAIL' : 'PASS'}  ${name}${problems.length ? ' — ' + problems.join(' | ') : ''}`);
      }

      if (role.login) {
        const [loginPath, creds, landing] = role.login;
        await check(`Sign in through ${loginPath}`, async () => {
          await page.goto(feUrl + loginPath, { waitUntil: 'domcontentloaded' }); await settle();
          const user = (await page.$$('input:not([type=hidden]):not([type=password]):not([type=checkbox]):not([type=radio])'))[0];
          await user.click({ clickCount: 3 }); await user.type(creds.username);
          const pw = await page.$('input[type=password]');
          await pw.click({ clickCount: 3 }); await pw.type(creds.password);
          await page.keyboard.press('Enter');
          await page.waitForFunction(p => location.pathname === p, { timeout: 15000 }, landing)
            .catch(() => { throw new Error(`did not reach ${landing} (at ${new URL(page.url()).pathname})`); });
          await settle(); await shot('login');
        });
      }

      if (role.sections) {
        const [dashboard, labels] = role.sections;
        await page.goto(feUrl + dashboard, { waitUntil: 'domcontentloaded' }); await settle();
        for (const label of labels) {
          await check(`${dashboard} → "${label}"`, async () => {
            const clicked = await page.evaluate((label) => {
              // The smallest visible element whose first line of text is the label.
              const cands = [...document.querySelectorAll('body *')].filter(e =>
                e.offsetParent !== null && (e.innerText || '').trim().split('\n')[0].trim() === label);
              cands.sort((a, b) => a.innerText.length - b.innerText.length || b.querySelectorAll('*').length - a.querySelectorAll('*').length);
              const el = cands.find(e => getComputedStyle(e).cursor === 'pointer') || cands[0];
              if (!el) return false;
              el.click(); return true;
            }, label);
            if (!clicked) throw new Error('navigation item not found');
            await settle(); await shot(label);
          });
        }
      }

      for (const p of role.pages || []) {
        await check(`Open ${p}`, async () => {
          await page.goto(feUrl + p, { waitUntil: 'domcontentloaded' }); await settle(); await shot(p);
        });
      }

      if (role.badge) {
        await check(`"My Classes" badge "${role.badge}" fits without clipping`, async () => {
          await page.goto(feUrl + '/teacher/dashboard', { waitUntil: 'domcontentloaded' }); await settle();
          const result = await page.evaluate(label => {
            const el = [...document.querySelectorAll('p, span')].find(e => e.innerText.trim() === label);
            if (!el) return 'badge not found';
            const box = el.parentElement;
            return box.scrollWidth <= box.clientWidth + 1 ? 'ok' : `clipped: text is ${box.scrollWidth}px in a ${box.clientWidth}px badge`;
          }, role.badge);
          if (result !== 'ok') throw new Error(result);
        });
      }

      if (role.emailCheck) {
        await check('Monitoring → "Email setup": shows the sender and the result of a test email', async () => {
          await page.goto(feUrl + '/system/monitoring', { waitUntil: 'domcontentloaded' }); await settle();
          const shows = (text) => page.evaluate(t => document.body.innerText.includes(t), text);
          if (!(await shows('Email is on: sending through Gmail as e2e-sender@example.com'))) throw new Error('email setup status not shown');
          const box = await page.$('input[aria-label="Send a test email to"]');
          if (!box) throw new Error('"Send a test email" box not found');
          await box.type('nobody@example.com');
          await Promise.all([
            page.waitForResponse(r => r.url().endsWith('/api/system/email/test') && r.request().method() === 'POST', { timeout: 20000 }),
            page.keyboard.press('Enter'),
          ]);
          // The test server's Gmail credentials are fake, so the panel must say it wasn't sent, and why.
          await page.waitForFunction(() => document.body.innerText.includes('Not sent:'), { timeout: 5000 })
            .catch(() => { throw new Error('no "Not sent: …" result shown'); });
          await shot('email-check');
        });
      }

      if (role.applicant) {
        const app = role.applicant;
        const shows = (text) => page.evaluate(t => document.body.innerText.includes(t), text);
        await check('Applicant finds their application with ID number + email', async () => {
          await page.goto(feUrl + '/login-applicant', { waitUntil: 'domcontentloaded' }); await settle();
          const [idBox, emailBox] = await page.$$('form input'); // ID, email, then reference code
          await idBox.type(app.nationalId); await emailBox.type(app.email);
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => location.pathname === '/applicant-dashboard', { timeout: 10000 });
          await page.waitForFunction(ref => document.body.innerText.includes(ref), { timeout: 10000 }, app.referenceCode)
            .catch(() => { throw new Error('the application did not appear on the dashboard'); });
          if (page.url().includes(app.nationalId)) throw new Error('the ID number is in the URL');
          await settle(); await shot('applicant dashboard');
        });
        await check('The link in status emails opens the application', async () => {
          await page.goto(`${feUrl}/applicant-dashboard?applicationId=${app.referenceCode}`, { waitUntil: 'domcontentloaded' }); await settle();
          if (!(await shows(app.referenceCode))) throw new Error('application not shown');
        });
        await check('Links in older emails (/check-status) open the status check', async () => {
          await page.goto(feUrl + '/check-status', { waitUntil: 'domcontentloaded' }); await settle();
          if (!(await shows('Check Application'))) throw new Error('status check page not shown');
        });
      }

      if (role.worksheet) {
        await check('Open the worksheet the teacher attached ("View")', async () => {
          await page.goto(feUrl + role.worksheet, { waitUntil: 'domcontentloaded' }); await settle();
          // Wait for the GET itself: the browser first sends a CORS preflight
          // (OPTIONS → 204) to the same URL, because the API is another origin.
          const docResponse = page.waitForResponse(r => r.url().includes('/api/documents/') && r.request().method() === 'GET', { timeout: 10000 });
          const clicked = await page.evaluate(() => {
            const btn = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'View');
            if (!btn) return false;
            btn.click(); return true;
          });
          if (!clicked) throw new Error('no "View" button for the worksheet');
          const r = await docResponse;
          if (r.status() !== 200) throw new Error(`worksheet download returned ${r.status()}`);
          await settle();
          if (await page.evaluate(() => document.body.innerText.includes('Could not open this file'))) throw new Error('page says "Could not open this file."');
        });
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return { results };
}
