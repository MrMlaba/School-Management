// Tests for gmailSender.js — run with:  npm test   (from backend/)
//
// Nothing goes to Google: every test passes a fake fetch() that records the
// requests and answers the way Google's token and Gmail endpoints would.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const gmail = require('../gmailSender');

// The sender caches access tokens per refresh token, so each test uses its own.
let n = 0;
const envFor = () => ({
  GMAIL_CLIENT_ID: 'id.apps.googleusercontent.com', GMAIL_CLIENT_SECRET: 'secret',
  GMAIL_REFRESH_TOKEN: `refresh-${++n}`, GMAIL_SENDER: 'school@gmail.com',
});
const MSG = { fromName: 'School Applications', fromAddress: 'school@gmail.com', to: 'learner@example.com', subject: 'Application Approved – Banqobile High', html: '<p>Dear Nomsa</p>' };

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// Routes requests to the token endpoint or the send endpoint.
function fakeGoogle({ token = () => reply(200, { access_token: 'ya29.access', expires_in: 3599 }), send = () => reply(200, { id: 'msg-1' }) } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return url === gmail.TOKEN_URL ? token(init) : send(init);
  };
  return { fetch, calls, sends: () => calls.filter(c => c.url !== gmail.TOKEN_URL), tokens: () => calls.filter(c => c.url === gmail.TOKEN_URL) };
}

// Turns the `raw` field sent to Gmail back into its headers and decoded HTML body.
function decodeSent(call) {
  const mime = Buffer.from(JSON.parse(call.init.body).raw, 'base64url').toString('utf8');
  const [head, body] = mime.split('\r\n\r\n');
  return { head, html: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') };
}

describe('gmailSender.send', () => {
  test('signs in with the refresh token, then sends a proper email', async () => {
    const g = fakeGoogle();
    const env = envFor();
    assert.deepEqual(await gmail.send(MSG, { env, fetch: g.fetch }), { id: 'msg-1' });

    const form = new URLSearchParams(g.tokens()[0].init.body.toString());
    assert.equal(form.get('grant_type'), 'refresh_token');
    assert.equal(form.get('refresh_token'), env.GMAIL_REFRESH_TOKEN);

    const sent = g.sends()[0];
    assert.equal(sent.init.headers.Authorization, 'Bearer ya29.access');
    const { head, html } = decodeSent(sent);
    assert.match(head, /^From: "School Applications" <school@gmail\.com>$/m);
    assert.match(head, /^To: learner@example\.com$/m);
    // The "–" isn't plain ASCII, so the subject must be encoded, not sent raw.
    assert.match(head, /^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/m);
    const encoded = head.match(/^Subject: =\?UTF-8\?B\?([^?]+)\?=$/m)[1];
    assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), MSG.subject);
    assert.equal(html, MSG.html);
  });

  test('reuses the access token for the next email (one sign-in per hour, not per email)', async () => {
    const g = fakeGoogle();
    const env = envFor();
    await gmail.send(MSG, { env, fetch: g.fetch });
    await gmail.send(MSG, { env, fetch: g.fetch });
    assert.equal(g.tokens().length, 1);
    assert.equal(g.sends().length, 2);
  });

  test('a line break in a field is refused before anything is sent (no hidden extra headers)', async () => {
    const g = fakeGoogle();
    await assert.rejects(gmail.send({ ...MSG, to: 'a@example.com\r\nBcc: everyone@example.com' }, { env: envFor(), fetch: g.fetch }), /address looks invalid/);
    await assert.rejects(gmail.send({ ...MSG, subject: 'Hi\r\nBcc: x@example.com' }, { env: envFor(), fetch: g.fetch }), /line break/);
    assert.equal(g.calls.length, 0);
  });

  test('expired or removed access says to authorize again', async () => {
    const g = fakeGoogle({ token: () => reply(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }) });
    await assert.rejects(gmail.send(MSG, { env: envFor(), fetch: g.fetch }),
      (err) => /expired or was removed/.test(err.reason) && /gmail-authorize/.test(err.reason));
  });

  test('wrong client ID/secret is named', async () => {
    const g = fakeGoogle({ token: () => reply(401, { error: 'invalid_client' }) });
    await assert.rejects(gmail.send(MSG, { env: envFor(), fetch: g.fetch }), (err) => /GMAIL_CLIENT_ID/.test(err.reason));
  });

  test('Gmail\'s daily limit and a disabled Gmail API are explained', async () => {
    const limit = fakeGoogle({ send: () => reply(429, { error: { message: 'Daily user sending limit exceeded.', errors: [{ reason: 'dailyLimitExceeded' }] } }) });
    await assert.rejects(gmail.send(MSG, { env: envFor(), fetch: limit.fetch }), (err) => /daily sending limit/.test(err.reason));
    const off = fakeGoogle({ send: () => reply(403, { error: { message: 'Gmail API has not been used in project 123 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } }) });
    await assert.rejects(gmail.send(MSG, { env: envFor(), fetch: off.fetch }), (err) => /isn't enabled/.test(err.reason));
  });

  test('a 401 while sending forgets the access token, so the next email signs in again', async () => {
    let first = true;
    const g = fakeGoogle({ send: () => { if (first) { first = false; return reply(401, { error: { message: 'Invalid Credentials' } }); } return reply(200, { id: 'msg-2' }); } });
    const env = envFor();
    await assert.rejects(gmail.send(MSG, { env, fetch: g.fetch }));
    assert.deepEqual(await gmail.send(MSG, { env, fetch: g.fetch }), { id: 'msg-2' });
    assert.equal(g.tokens().length, 2);
  });

  test('no network: a plain reason, never a crash', async () => {
    const fetch = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(gmail.send(MSG, { env: envFor(), fetch }), (err) => err.reason === 'the server couldn\'t reach Gmail');
  });
});
