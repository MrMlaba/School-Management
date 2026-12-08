// Tests for email.js — run with:  npm test   (from backend/)
//
// No email is ever sent: tests pass a fake Resend client, or a fake fetch() for
// Gmail, that records what it was asked to do and answers like the real service.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { sendEmail, emailService, emailSetupProblem, emailSetupWarning, explainResendError, senderAddress } = require('../email');

const RESEND = { RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'School Applications <noreply@mail.example.co.za>' };
let n = 0;
const gmailEnv = () => ({
  GMAIL_CLIENT_ID: 'id.apps.googleusercontent.com', GMAIL_CLIENT_SECRET: 'secret',
  GMAIL_REFRESH_TOKEN: `email-test-refresh-${++n}`, GMAIL_SENDER: 'school@gmail.com',
});
const MESSAGE = { to: 'learner@example.com', subject: 'Hello', html: '<p>Hi</p>' };

// A fake Resend client. `answer` is what emails.send() resolves to.
function fakeResend(answer) {
  const calls = [];
  return { calls, emails: { send: async (msg) => { calls.push(msg); return answer; } } };
}

// A fake fetch for Gmail: token endpoint, then send endpoint.
function fakeGoogleFetch() {
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    const body = url.includes('oauth2') ? { access_token: 'ya29.x', expires_in: 3599 } : { id: 'gmail-msg' };
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetch, urls };
}

describe('which service sends', () => {
  test('Gmail when all four Gmail settings are set, even if Resend is set too', () => {
    assert.deepEqual(emailService({ ...gmailEnv(), ...RESEND }), { service: 'Gmail' });
  });

  test('Resend when only Resend is set', () => {
    assert.deepEqual(emailService(RESEND), { service: 'Resend' });
  });

  test('half-set-up Gmail names exactly what is missing', () => {
    const env = gmailEnv();
    delete env.GMAIL_REFRESH_TOKEN;
    assert.match(emailSetupProblem(env), /only partly set up: GMAIL_REFRESH_TOKEN is not set/);
  });

  test('nothing set up (or only a Resend key, like production before Gmail) means off', () => {
    assert.match(emailSetupProblem({}), /no email service is set up/);
    assert.match(emailSetupProblem({ RESEND_API_KEY: 're_x' }), /no email service is set up/);
    assert.match(emailSetupWarning({}), /^Email is off/);
  });

  test('warns about resend.dev, which only delivers to the account owner', () => {
    assert.match(emailSetupWarning({ ...RESEND, RESEND_FROM_EMAIL: 'onboarding@resend.dev' }), /test sender/);
    assert.equal(emailSetupWarning(RESEND), null);
    assert.equal(emailSetupWarning(gmailEnv()), null);
  });

  test('senderAddress is the bare address of the service in use', () => {
    assert.equal(senderAddress(gmailEnv()), 'school@gmail.com');
    assert.equal(senderAddress(RESEND), 'noreply@mail.example.co.za');
    assert.equal(senderAddress({}), null);
  });
});

describe('sendEmail through Gmail', () => {
  test('sends, and reports success', async () => {
    const g = fakeGoogleFetch();
    assert.deepEqual(await sendEmail(MESSAGE, { env: gmailEnv(), fetch: g.fetch }), { sent: true, id: 'gmail-msg' });
    assert.equal(g.urls.length, 2); // sign in, then send
  });

  test('a Gmail problem becomes a plain reason', async () => {
    const fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) });
    const result = await sendEmail(MESSAGE, { env: gmailEnv(), fetch });
    assert.equal(result.sent, false);
    assert.match(result.error, /expired or was removed/);
  });

  test('gives up when Gmail doesn\'t answer in time', async () => {
    const fetch = () => new Promise(() => {}); // never answers
    const result = await sendEmail(MESSAGE, { env: gmailEnv(), fetch, timeoutMs: 50 });
    assert.deepEqual(result, { sent: false, error: 'Gmail didn\'t answer in time' });
  });
});

describe('sendEmail through Resend', () => {
  test('sends from RESEND_FROM_EMAIL and reports success', async () => {
    const client = fakeResend({ data: { id: 'abc' }, error: null });
    assert.deepEqual(await sendEmail(MESSAGE, { env: RESEND, resendClient: client }), { sent: true, id: 'abc' });
    assert.equal(client.calls[0].from, RESEND.RESEND_FROM_EMAIL);
    assert.equal(client.calls[0].to, MESSAGE.to);
  });

  test('without any service it doesn\'t try, and says email isn\'t set up', async () => {
    const client = fakeResend({ data: { id: 'x' }, error: null });
    const result = await sendEmail(MESSAGE, { env: { RESEND_API_KEY: 'k' }, resendClient: client });
    assert.equal(result.sent, false);
    assert.match(result.error, /isn't set up/);
    assert.equal(client.calls.length, 0);
  });

  test('no address: nothing is attempted', async () => {
    const client = fakeResend({ data: { id: 'x' }, error: null });
    const result = await sendEmail({ ...MESSAGE, to: '' }, { env: RESEND, resendClient: client });
    assert.equal(result.sent, false);
    assert.equal(client.calls.length, 0);
  });

  test('an unverified domain is explained in plain words', async () => {
    const client = fakeResend({ data: null, error: { statusCode: 403, name: 'validation_error', message: 'The example.co.za domain is not verified. Please, add and verify your domain on https://resend.com/domains' } });
    assert.deepEqual(await sendEmail(MESSAGE, { env: RESEND, resendClient: client }), { sent: false, error: 'the sender\'s domain isn\'t verified in Resend yet' });
  });

  test('Resend\'s test-mode error never reaches the admin with the account owner\'s address in it', async () => {
    const raw = 'You can only send testing emails to your own email address (owner@private.example). To send emails to other recipients, please verify a domain.';
    const client = fakeResend({ data: null, error: { statusCode: 403, name: 'validation_error', message: raw } });
    const result = await sendEmail(MESSAGE, { env: RESEND, resendClient: client });
    assert.equal(result.sent, false);
    assert.match(result.error, /test mode/);
    assert.ok(!result.error.includes('owner@private.example'), 'leaked the Resend account owner\'s address');
  });

  test('a client that throws is caught (sendEmail never throws)', async () => {
    const client = { emails: { send: async () => { throw new Error('socket hang up'); } } };
    assert.deepEqual(await sendEmail(MESSAGE, { env: RESEND, resendClient: client }), { sent: false, error: 'the server couldn\'t reach Resend' });
  });

  test('gives up when Resend doesn\'t answer in time', async () => {
    const client = { emails: { send: () => new Promise(() => {}) } };
    const started = Date.now();
    assert.deepEqual(await sendEmail(MESSAGE, { env: RESEND, resendClient: client, timeoutMs: 50 }), { sent: false, error: 'Resend didn\'t answer in time' });
    assert.ok(Date.now() - started < 1000);
  });
});

describe('explainResendError', () => {
  test('common Resend errors', () => {
    assert.match(explainResendError({ statusCode: 401, message: 'API key is invalid' }), /API key/);
    assert.match(explainResendError({ statusCode: 403, message: 'API key is invalid' }), /API key/);
    assert.match(explainResendError({ statusCode: 429, message: 'You have reached your daily email sending quota.' }), /limit/);
    assert.match(explainResendError({ statusCode: 422, message: 'Invalid `to` field.' }), /recipient/);
    assert.match(explainResendError({ statusCode: 422, message: 'Invalid `from` field.' }), /sender/);
    assert.equal(explainResendError({ statusCode: 500, message: 'Something internal' }), 'Resend refused it (HTTP 500)');
  });
});
