// One-time setup: lets the app send email as your Gmail account.
//
//   cd backend
//   npm run gmail-authorize
//
// First create an OAuth client in Google Cloud (docs/EMAIL.md, part 1). Then this:
//   1. asks for that client's ID and secret (the secret isn't shown as you type),
//   2. opens Google's "allow access" page in your browser and waits for you to
//      click Allow. Google sends the answer back to a tiny web server on this PC
//      (127.0.0.1, unreachable from outside) that stops as soon as it has it,
//   3. sends a test email from your Gmail to your Gmail, to prove it works,
//   4. copies the four settings Render needs to your clipboard in .env format,
//      for Render → Environment → "Add from .env". No secret is printed.
//
// It deliberately doesn't write them into backend/.env: the local database holds
// old copies of real applications, and a local server that can send email could
// email those applicants while you test.
//
// Security: PKCE and a random `state` make sure only the browser tab this run
// opened can hand back the code, and the permission asked for is send-only.

const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { ask, askHidden } = require('./ask');
const gmail = require('../gmailSender');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const WAIT_MINUTES = 5;
const NO_BROWSER = process.argv.includes('--no-browser');

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function openInBrowser(url) {
  // No shell in between, so the "&"s in the link can't be read as commands.
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
}

function copyToClipboard(text) {
  const [cmd, args] = process.platform === 'win32' ? ['clip', []]
    : process.platform === 'darwin' ? ['pbcopy', []]
    : ['xclip', ['-selection', 'clipboard']];
  return new Promise(resolve => {
    try {
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => resolve(false));
      child.on('close', code => resolve(code === 0));
      child.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

// Google sends the browser back to us with ?code=… (or ?error=… if you cancel).
function waitForGoogle(server, state) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`No answer from Google within ${WAIT_MINUTES} minutes. Nothing was changed; run the script again.`)),
      WAIT_MINUTES * 60_000,
    );
    server.on('request', (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      // "Connection: close" so the browser doesn't hold the connection open
      // (which would keep this script running after it's finished).
      if (!code && !error) { res.writeHead(404, { Connection: 'close' }).end(); return; } // e.g. /favicon.ico
      const ok = Boolean(code) && url.searchParams.get('state') === state;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      res.end('<!DOCTYPE html><meta charset="utf-8"><title>School Platform</title>'
        + '<body style="font-family:sans-serif;padding:40px">'
        + (ok ? '<h2>Done. You can close this tab.</h2><p>Go back to the terminal.</p>'
              : '<h2>That didn\'t work.</h2><p>Go back to the terminal for details.</p>'));
      clearTimeout(timer);
      if (error) reject(new Error(error === 'access_denied' ? 'You clicked Cancel on Google\'s page. Nothing was changed.' : `Google answered with an error (${error}). Nothing was changed.`));
      else if (!ok) reject(new Error('The answer from Google didn\'t match this run. Nothing was changed; run the script again.'));
      else resolve(code);
    });
  });
}

// The Gmail address that clicked Allow, from Google's signed ID token.
// (Decoded, not verified: it came straight from Google over HTTPS.)
function emailFromIdToken(idToken) {
  try {
    return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')).email || null;
  } catch {
    return null;
  }
}

async function main() {
  console.log('This connects the School Platform to a Gmail account, so it can send application emails.\n');

  // Environment variables are only for automated runs; normally you type them.
  const clientId = (process.env.GMAIL_CLIENT_ID || await ask('OAuth client ID: ')).trim();
  if (!clientId.endsWith('.apps.googleusercontent.com')) {
    throw new Error('That doesn\'t look like an OAuth client ID (it ends in .apps.googleusercontent.com). See docs/EMAIL.md.');
  }
  let clientSecret = process.env.GMAIL_CLIENT_SECRET;
  if (!clientSecret) {
    if (!process.stdin.isTTY) throw new Error('No terminal to ask for the client secret: set GMAIL_CLIENT_SECRET.');
    clientSecret = await askHidden('OAuth client secret (hidden as you type): ');
  }
  clientSecret = clientSecret.trim();
  if (!clientSecret) throw new Error('No client secret entered. Nothing was changed.');

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  const authUrl = `${AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: `${gmail.SCOPE} openid email`,
    access_type: 'offline',   // ask for a refresh token…
    prompt: 'consent',        // …every time, even if you allowed this before
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  })}`;

  console.log('\nIn the browser: sign in with the Gmail account the emails should come FROM, then click Continue/Allow.');
  console.log('"Google hasn\'t verified this app" is expected for your own app: click Advanced, then "Go to … (unsafe)".');
  console.log(`If no browser opened, paste this link into one:\n\n${authUrl}\n`);
  console.log(`Waiting for you to click Allow (up to ${WAIT_MINUTES} minutes)…`);
  if (!NO_BROWSER) openInBrowser(authUrl);

  let code;
  try {
    code = await waitForGoogle(server, state);
  } finally {
    server.close();
  }

  // Swap the one-time code for the tokens.
  const res = await fetch(gmail.TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
      grant_type: 'authorization_code', code_verifier: verifier,
    }),
  });
  const tokens = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google refused: ${gmail.explainTokenError(res.status, tokens)}. Nothing was changed.`);
  if (!String(tokens.scope || '').split(' ').includes(gmail.SCOPE)) {
    throw new Error('Google didn\'t give permission to send email. Run the script again and leave "Send email on your behalf" ticked.');
  }
  if (!tokens.refresh_token) {
    throw new Error('Google didn\'t send a refresh token. Remove the app at https://myaccount.google.com/permissions and run the script again.');
  }

  const sender = emailFromIdToken(tokens.id_token) || (await ask('Which Gmail address did you allow? ')).trim();
  const settings = {
    GMAIL_CLIENT_ID: clientId,
    GMAIL_CLIENT_SECRET: clientSecret,
    GMAIL_REFRESH_TOKEN: tokens.refresh_token,
    GMAIL_SENDER: sender,
  };

  console.log(`\nSending a test email from ${sender} to ${sender}…`);
  try {
    await gmail.send({
      fromName: 'School Applications', fromAddress: sender, to: sender,
      subject: 'School Platform: Gmail is connected',
      html: '<p>The School Platform can now send emails from this Gmail account.</p>'
          + '<p>Next: put the four settings into Render (they\'re on your clipboard).</p>',
    }, { env: settings });
  } catch (err) {
    throw new Error(`Allowed, but the test email failed: ${err.reason || err.message}. See docs/EMAIL.md.`);
  }

  const block = `${Object.entries(settings).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
  if (await copyToClipboard(block)) {
    console.log(`\n✅ Gmail is connected, and a test email is on its way to ${sender}.\n`);
    console.log('The four settings for Render are on your clipboard (not shown here, because two are secret):');
    console.log(`   GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_SENDER=${sender}\n`);
    console.log('Next: Render → your backend service → Environment → "Add from .env" → paste (Ctrl+V) → Save and deploy.');
    console.log('Don\'t paste them into backend/.env (see the note at the top of this script).');
  } else {
    console.log(`\n✅ Gmail is connected, and a test email is on its way to ${sender}.`);
    console.log('\nCouldn\'t use the clipboard, so here are the settings for Render. Two are SECRET: don\'t share or screenshot them.\n');
    console.log(block);
  }
}

// process.exitCode, not process.exit(): exiting while fetch() still holds a
// network connection open crashes Node on Windows ("Assertion failed …
// UV_HANDLE_CLOSING"). Node exits on its own once the connections close.
main().then(
  () => { process.exitCode = 0; },
  (err) => { console.error(`\n✖ ${err.message}`); process.exitCode = 1; },
);
