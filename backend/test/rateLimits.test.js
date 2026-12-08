// Tests for rateLimits.js — run with:  npm test   (from backend/)
//
// Starts a tiny Express app on a random free port with the real limiters in
// front of dummy routes, and calls it with fetch(). Each test uses its own
// fake client IPs (X-Forwarded-For, trusted one hop like the real server) so
// tests don't share counters.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

// Always set our own, five DIFFERENT secrets. These tests check that a token
// is recognised by the secret that signed it, which only works when each role's
// secret is different. CI sets all five to the same dummy value, so we can't
// rely on whatever the environment already has. (Each test file runs in its
// own process, so this doesn't affect any other test.)
process.env.JWT_SECRET         = 'test-school-admin-secret';
process.env.STUDENT_JWT_SECRET = 'test-student-secret';
process.env.TEACHER_JWT_SECRET = 'test-teacher-secret';
process.env.SYSTEM_JWT_SECRET  = 'test-system-secret';
process.env.PARENT_JWT_SECRET  = 'test-parent-secret';

const limits = require('../rateLimits');

describe('actorFromToken', () => {
  const req = (token) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });

  test('knows the role from which secret signed the token', () => {
    const token = jwt.sign({ id: 7 }, process.env.STUDENT_JWT_SECRET);
    assert.deepEqual({ role: limits.actorFromToken(req(token)).role, id: limits.actorFromToken(req(token)).id }, { role: 'student', id: 7 });
    const t2 = jwt.sign({ id: 3 }, process.env.TEACHER_JWT_SECRET);
    assert.equal(limits.actorFromToken(req(t2)).role, 'teacher');
  });

  test('a forged or missing token is anonymous', () => {
    assert.equal(limits.actorFromToken(req(jwt.sign({ id: 1 }, 'not-our-secret'))), null);
    assert.equal(limits.actorFromToken(req('garbage')), null);
    assert.equal(limits.actorFromToken(req()), null);
  });
});

describe('limits in front of a real server', () => {
  let server, base;
  before(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use('/api', limits.generalApi);
    app.get('/api/ping', (req, res) => res.json({ ok: true }));
    app.post('/api/teacher-login', limits.teacherSignIn, (req, res) =>
      req.body.password === 'right' ? res.json({ ok: true }) : res.status(401).json({ ok: false }));
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  const call = (path, { ip, token, body } = {}) => fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Forwarded-For': ip, ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });

  test('signed-in people each get their own budget, even on one shared IP', async () => {
    const ip = '10.1.0.1';
    const busy = jwt.sign({ id: 1 }, process.env.STUDENT_JWT_SECRET);
    const other = jwt.sign({ id: 2 }, process.env.STUDENT_JWT_SECRET);
    let last;
    for (let i = 0; i <= limits.PER_PERSON_PER_15_MIN; i++) last = await call('/api/ping', { ip, token: busy });
    assert.equal(last.status, 429, 'the busy student should hit their own limit');
    assert.equal((await call('/api/ping', { ip, token: other })).status, 200, 'another student on the same IP must not be affected');
    assert.equal((await call('/api/ping', { ip })).status, 200, 'anonymous visitors on that IP must not be affected');
  });

  test('a student and a teacher with the same id are different people', async () => {
    const ip = '10.1.0.2';
    const student = jwt.sign({ id: 9 }, process.env.STUDENT_JWT_SECRET);
    const teacher = jwt.sign({ id: 9 }, process.env.TEACHER_JWT_SECRET);
    for (let i = 0; i <= limits.PER_PERSON_PER_15_MIN; i++) await call('/api/ping', { ip, token: student });
    assert.equal((await call('/api/ping', { ip, token: teacher })).status, 200);
  });

  test('failed sign-ins lock out only that account on a shared network', async () => {
    const ip = '10.1.0.3';
    let last;
    for (let i = 0; i < 11; i++) last = await call('/api/teacher-login', { ip, body: { username: 'Mistyper', password: 'wrong' } });
    assert.equal(last.status, 429, 'the account should be locked after 10 failures');
    assert.equal((await call('/api/teacher-login', { ip, body: { username: 'mistyper ', password: 'right' } })).status, 429,
      'the same account (any case/spacing) stays locked');
    assert.equal((await call('/api/teacher-login', { ip, body: { username: 'colleague', password: 'right' } })).status, 200,
      'a colleague on the same network can still sign in');
  });

  test('successful sign-ins are not counted', async () => {
    const ip = '10.1.0.4';
    for (let i = 0; i < 15; i++) {
      assert.equal((await call('/api/teacher-login', { ip, body: { username: 'regular', password: 'right' } })).status, 200);
    }
  });

  test('guessing passwords across many accounts from one network is still capped', async () => {
    const ip = '10.1.0.5';
    let last;
    for (let i = 0; i < 101; i++) last = await call('/api/teacher-login', { ip, body: { username: `user${i}`, password: 'wrong' } });
    assert.equal(last.status, 429);
  });
});
