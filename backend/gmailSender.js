// Sends email as one Gmail account, through the Gmail API over HTTPS.
//
// Why not Gmail's SMTP server (nodemailer): Render's free plan blocks the SMTP
// ports (25, 465, 587). The Gmail API is ordinary HTTPS, which isn't blocked.
//
// How it signs in (OAuth 2.0):
//   • Once, on your PC, `npm run gmail-authorize` (scripts/gmail-authorize.js)
//     has you click "Allow" for your Gmail account. Google returns a long-lived
//     REFRESH token. Its only permission is "send email" (scope gmail.send): it
//     can't read, list or delete anything in the mailbox.
//   • On each send, the refresh token is swapped for a short-lived ACCESS token
//     (valid about an hour, cached below), which is what actually sends.
//
// Settings: GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_SENDER.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL  = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const SCOPE     = 'https://www.googleapis.com/auth/gmail.send';

// `reason` is shown to the school admin; `detail` only goes to the server log.
const serviceError = (reason, detail) => Object.assign(new Error(reason), { reason, detail });

// ── Access token (cached until a minute before it expires) ───────────────────
let cached = { refreshToken: null, accessToken: null, expiresAt: 0 };

function explainTokenError(status, body) {
  if (body?.error === 'invalid_grant') {
    return 'the app\'s Gmail access has expired or was removed (run npm run gmail-authorize again)';
  }
  if (body?.error === 'invalid_client' || body?.error === 'unauthorized_client') {
    return 'Gmail rejected the app\'s sign-in details (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET)';
  }
  return `signing in to Gmail failed (HTTP ${status})`;
}

async function accessToken(env, fetchImpl) {
  if (cached.refreshToken === env.GMAIL_REFRESH_TOKEN && Date.now() < cached.expiresAt - 60_000) {
    return cached.accessToken;
  }
  let res;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GMAIL_CLIENT_ID,
        client_secret: env.GMAIL_CLIENT_SECRET,
        refresh_token: env.GMAIL_REFRESH_TOKEN,
        grant_type: 'refresh_token',
      }),
    });
  } catch (err) {
    throw serviceError('the server couldn\'t reach Gmail', err);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    // Only Google's error code and description are logged, never a token.
    throw serviceError(explainTokenError(res.status, body), { step: 'sign-in', status: res.status, error: body.error, description: body.error_description });
  }
  cached = {
    refreshToken: env.GMAIL_REFRESH_TOKEN,
    accessToken: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  };
  return cached.accessToken;
}

// ── The email itself (MIME, the format every email is sent in) ──────────────
const PLAIN_HEADER = /^[\x20-\x7e]*$/; // printable ASCII

// Non-ASCII text in a header (e.g. the "–" in "Application Approved – School")
// must be "encoded-word" form, or some mail apps show garbage.
function headerText(text) {
  return PLAIN_HEADER.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function displayName(name) {
  return PLAIN_HEADER.test(name) ? `"${name.replace(/["\\]/g, '')}"` : headerText(name);
}

const ADDRESS = /^[^\s@<>,;"()\\]+@[^\s@<>,;"()\\]+\.[^\s@<>,;"()\\]+$/;

function buildMime({ fromName, fromAddress, to, subject, html }) {
  // A line break in a header would let text become extra headers (e.g. a
  // hidden Bcc), so refuse it outright. Addresses must be one plain address.
  if ([fromName, subject].some(v => /[\r\n]/.test(v))) throw serviceError('the email had a line break where none is allowed');
  if (!ADDRESS.test(to)) throw serviceError('the recipient\'s email address looks invalid');
  if (!ADDRESS.test(fromAddress)) throw serviceError('the sender address (GMAIL_SENDER) isn\'t a valid email address');
  return [
    `From: ${displayName(fromName)} <${fromAddress}>`,
    `To: ${to}`,
    `Subject: ${headerText(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(html, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

// ── Sending ──────────────────────────────────────────────────────────────────
function explainSendError(status, body) {
  const err = body?.error || {};
  const reasons = (err.errors || []).map(e => e.reason).join(' ');
  const text = `${reasons} ${err.message || ''}`;
  if (status === 429 || /dailyLimitExceeded|RateLimitExceeded|sending limit/i.test(text)) {
    return 'Gmail\'s daily sending limit was reached (about 500 a day); try again tomorrow';
  }
  if (/accessNotConfigured|has not been used in project|is disabled/i.test(text)) {
    return 'the Gmail API isn\'t enabled in the Google Cloud project';
  }
  if (status === 401) return 'the app\'s Gmail access has expired or was removed (run npm run gmail-authorize again)';
  if (status === 403 && /insufficient|scope|permission/i.test(text)) {
    return 'the app\'s Gmail access doesn\'t include sending (run npm run gmail-authorize again)';
  }
  if (status === 400 && /invalid to|recipient|address/i.test(text)) return 'the recipient\'s email address looks invalid';
  return `Gmail refused it (HTTP ${status})`;
}

// Resolves to { id } or throws an error with a `reason` for the admin.
async function send({ fromName, fromAddress, to, subject, html }, { env = process.env, fetch: fetchImpl = globalThis.fetch } = {}) {
  const raw = Buffer.from(buildMime({ fromName, fromAddress, to, subject, html }), 'utf8').toString('base64url');
  const token = await accessToken(env, fetchImpl);
  let res;
  try {
    res = await fetchImpl(SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    });
  } catch (err) {
    throw serviceError('the server couldn\'t reach Gmail', err);
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) cached = { ...cached, accessToken: null, expiresAt: 0 }; // sign in again next time
  if (!res.ok) throw serviceError(explainSendError(res.status, body), { step: 'send', status: res.status, error: body.error });
  return { id: body.id };
}

module.exports = { send, buildMime, explainSendError, explainTokenError, SCOPE, TOKEN_URL };
