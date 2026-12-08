// Sends the app's emails, through whichever service is set up:
//
//   Gmail (gmailSender.js): sends as your own Gmail account. Needs no domain.
//     GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_SENDER
//   Resend (https://resend.com): needs a domain you own, verified with Resend.
//     RESEND_API_KEY, RESEND_FROM_EMAIL
//
// If both are set up, Gmail is used. Both go over HTTPS, because Render's free
// plan blocks the SMTP ports ordinary mail servers use. Setup: docs/EMAIL.md.
//
// sendEmail() never throws. It resolves to { sent: true } or { sent: false, error },
// so a failed email never undoes the action that triggered it (the application
// is still approved), but the caller can tell the person what happened.
// `error` is written for a school admin to read and never contains a service's
// raw message (Resend's can include the account owner's address). The raw
// error goes to the server log instead.

const { Resend } = require('resend');
const metrics = require('./metrics');
const gmail = require('./gmailSender');

const SEND_TIMEOUT_MS = 10_000;
const DEFAULT_FROM_NAME = 'School Applications';

const GMAIL_SETTINGS  = ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_SENDER'];
const RESEND_SETTINGS = ['RESEND_API_KEY', 'RESEND_FROM_EMAIL'];

const listMissing = (keys) => {
  const names = keys.join(', ');
  return `${names} ${keys.length === 1 ? 'is' : 'are'} not set`;
};

// Which service sends: { service: 'Gmail' | 'Resend' }, or { problem } if none can.
function emailService(env = process.env) {
  const gmailMissing = GMAIL_SETTINGS.filter(k => !env[k]);
  if (gmailMissing.length === 0) return { service: 'Gmail' };
  if (gmailMissing.length < GMAIL_SETTINGS.length) return { problem: `Gmail is only partly set up: ${listMissing(gmailMissing)}` };
  if (RESEND_SETTINGS.every(k => env[k])) return { service: 'Resend' };
  return { problem: `no email service is set up (for Gmail, ${listMissing(GMAIL_SETTINGS)})` };
}

// What's missing, or null when sending is possible.
function emailSetupProblem(env = process.env) {
  return emailService(env).problem || null;
}

// One line for the startup log and the System Admin console, or null if all is well.
function emailSetupWarning(env = process.env) {
  const { service, problem } = emailService(env);
  if (problem) return `Email is off: ${problem}, so applicants won't get status emails. See docs/EMAIL.md.`;
  if (service === 'Resend' && /@resend\.dev\b/i.test(env.RESEND_FROM_EMAIL)) {
    return 'RESEND_FROM_EMAIL uses resend.dev, Resend\'s test sender, which only delivers to the Resend account owner. Use an address on your verified domain. See docs/EMAIL.md.';
  }
  return null;
}

// The address emails come from (no display name), or null if email is off.
function senderAddress(env = process.env) {
  const { service } = emailService(env);
  const from = service === 'Gmail' ? env.GMAIL_SENDER : service === 'Resend' ? env.RESEND_FROM_EMAIL : '';
  const m = (from || '').match(/<([^>]+)>/);
  return (m ? m[1] : from || '').trim() || null;
}

// ── Resend ───────────────────────────────────────────────────────────────────
// Resend's error → a short reason a school admin can read (no raw details).
function explainResendError(error) {
  const msg  = String(error?.message || '');
  const code = error?.statusCode;
  if (/domain is not verified/i.test(msg))           return 'the sender\'s domain isn\'t verified in Resend yet';
  if (/testing emails|own email address/i.test(msg)) return 'Resend is still in test mode (it only delivers to the account owner until a domain is verified)';
  if (/`?from`?/i.test(msg) && code === 422)         return 'the sender address (RESEND_FROM_EMAIL) isn\'t valid';
  if (/api key/i.test(msg) || code === 401)          return 'Resend rejected the API key (RESEND_API_KEY)';
  if (code === 429 || /quota|rate limit/i.test(msg)) return 'Resend\'s sending limit was reached (100 a day on the free plan); try again later';
  if (code === 422)                                  return 'the recipient\'s email address looks invalid';
  if (/unable to fetch|could not be resolved|fetch failed/i.test(msg)) return 'the server couldn\'t reach Resend';
  return `Resend refused it${code ? ` (HTTP ${code})` : ''}`;
}

let cachedResend = null;
let cachedResendKey = null;
// Created on first use, not at startup: `new Resend()` throws without a key,
// and a missing email key shouldn't stop the whole server from starting.
function resendFor(apiKey) {
  if (!cachedResend || cachedResendKey !== apiKey) {
    cachedResend = new Resend(apiKey);
    cachedResendKey = apiKey;
  }
  return cachedResend;
}

async function sendWithResend({ to, subject, html }, { env, client }) {
  // The Resend SDK doesn't throw when sending fails: it resolves with { error }.
  const { data, error } = await (client || resendFor(env.RESEND_API_KEY)).emails.send({ from: env.RESEND_FROM_EMAIL, to, subject, html });
  if (error) throw Object.assign(new Error(error.message), { reason: explainResendError(error), detail: error });
  return { id: data?.id };
}

// ── Sending ──────────────────────────────────────────────────────────────────
function withTimeout(promise, ms, service) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer from ${service} within ${ms / 1000} s`), { timedOut: true })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// `options` exist for tests: another environment, a fake Resend client or
// fetch (for Gmail), a short timeout.
async function sendEmail({ to, subject, html }, { env = process.env, resendClient, fetch: fetchImpl = globalThis.fetch, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  if (!to) return { sent: false, error: 'there is no email address to send to' };

  const { service, problem } = emailService(env);
  if (problem) {
    metrics.recordEmail(false);
    return { sent: false, error: 'email isn\'t set up on the server yet' };
  }

  try {
    const sending = service === 'Gmail'
      ? gmail.send({ fromName: env.EMAIL_FROM_NAME || DEFAULT_FROM_NAME, fromAddress: senderAddress(env), to, subject, html }, { env, fetch: fetchImpl })
      : sendWithResend({ to, subject, html }, { env, client: resendClient });
    const { id } = await withTimeout(sending, timeoutMs, service);
    metrics.recordEmail(true);
    return { sent: true, id };
  } catch (err) {
    // A timeout lands here too. (If the service answers after we gave up, the
    // email may still go out; we only stop waiting for it.)
    console.error(`[email] ${service} didn't send it:`, err.detail || err);
    metrics.recordEmail(false);
    return {
      sent: false,
      error: err.reason || (err.timedOut ? `${service} didn't answer in time` : `the server couldn't reach ${service}`),
    };
  }
}

module.exports = {
  sendEmail, emailService, emailSetupProblem, emailSetupWarning, explainResendError, senderAddress,
  SEND_TIMEOUT_MS, GMAIL_SETTINGS,
};
