// Rate limits for the API.
//
// Counting by IP address alone broke down at real schools: every learner on
// the school Wi-Fi reaches us from the SAME public IP, so they all shared one
// budget. One learner with class chat open could use it up and lock the whole
// school out, and 15 mistyped passwords locked every learner out of signing in.
//
// So:
//   • Signed-in requests are counted per PERSON: the role and id inside their
//     verified token. Everyone gets their own budget, whatever network they're on.
//   • Anonymous requests (public pages, sign-in forms) are still counted per IP.
//     That cap is higher because a whole school may share it.
//   • Failed sign-ins are counted per ACCOUNT on a network (IP + username). A
//     learner who keeps mistyping only locks out themselves. A looser cap per IP
//     still stops one machine from trying passwords against many accounts.

const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const jwt = require('jsonwebtoken');

const MINUTE = 60 * 1000;

// Each portal signs its tokens with its own secret, and the tokens carry no
// role claim, so the secret that verifies a token is what tells us the role.
// Read lazily: the modules that own these secrets check they're set at startup.
function roleSecrets() {
  return [
    ['school_admin', process.env.JWT_SECRET],
    ['student',      process.env.STUDENT_JWT_SECRET],
    ['teacher',      process.env.TEACHER_JWT_SECRET],
    ['system_admin', process.env.SYSTEM_JWT_SECRET],
    ['parent',       process.env.PARENT_JWT_SECRET],
  ];
}

// The signed-in person behind a request: { role, ...tokenPayload }, or null
// for no token or an invalid/expired one. Verified (not just decoded), so
// nobody can invent ids to get a fresh budget. Cached on the request.
function actorFromToken(req) {
  if (req._actorFromToken !== undefined) return req._actorFromToken;
  let actor = null;
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice(7);
    for (const [role, secret] of roleSecrets()) {
      if (!secret) continue;
      try { actor = { role, ...jwt.verify(token, secret) }; break; } catch {}
    }
  }
  req._actorFromToken = actor;
  return actor;
}

const ipKey = (req) => `ip:${ipKeyGenerator(req.ip)}`;

// ── Everything under /api ────────────────────────────────────────────────────
// A person with class chat open (one check every 5 s while visible) uses ~180
// of their 600; normal clicking around adds far fewer.
const PER_PERSON_PER_15_MIN = 600;
const PER_ANONYMOUS_IP_PER_15_MIN = 1000;

const generalApi = rateLimit({
  windowMs: 15 * MINUTE,
  limit: (req) => (actorFromToken(req) ? PER_PERSON_PER_15_MIN : PER_ANONYMOUS_IP_PER_15_MIN),
  keyGenerator: (req) => {
    const actor = actorFromToken(req);
    return actor ? `person:${actor.role}:${actor.id}` : ipKey(req);
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please slow down and try again shortly.' },
});

// ── Sign-in forms ────────────────────────────────────────────────────────────
// Returns two middlewares: a per-network cap, then a per-account cap. Both
// count only FAILED attempts (skipSuccessfulRequests: a response under 400
// gives the attempt back).
function signInLimiters({ minutes, perAccount, perNetwork, usernameField = 'username' }) {
  const shared = { windowMs: minutes * MINUTE, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false };
  return [
    rateLimit({
      ...shared,
      limit: perNetwork,
      keyGenerator: ipKey,
      message: { success: false, message: `Too many failed sign-ins from this network. Try again in ${minutes} minutes.` },
    }),
    rateLimit({
      ...shared,
      limit: perAccount,
      keyGenerator: (req) => `${ipKey(req)}:account:${String(req.body?.[usernameField] ?? '').trim().toLowerCase()}`,
      message: { success: false, message: `Too many login attempts. Try again in ${minutes} minutes.` },
    }),
  ];
}

const studentSignIn     = signInLimiters({ minutes: 15, perAccount: 15, perNetwork: 150, usernameField: 'studentNumber' });
const teacherSignIn     = signInLimiters({ minutes: 15, perAccount: 10, perNetwork: 100 });
const parentSignIn      = signInLimiters({ minutes: 15, perAccount: 10, perNetwork: 100 });
const schoolAdminSignIn = signInLimiters({ minutes: 30, perAccount: 8,  perNetwork: 40 });
const systemAdminSignIn = signInLimiters({ minutes: 60, perAccount: 5,  perNetwork: 20 });

// ── Applicant status lookups (public) ────────────────────────────────────────
// Every lookup counts, found or not: this guards against guessing.
const applicantLookup = rateLimit({
  windowMs: 15 * MINUTE,
  limit: 20,
  keyGenerator: ipKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many lookup attempts. Try again in 15 minutes.' },
});

// ── System Admin → "Send test email" ─────────────────────────────────────────
// Email services cap sends per day (Gmail about 500, Resend's free plan 100),
// shared with the real applicant emails, so a stuck or repeatedly clicked test
// button mustn't use them up.
// The route sits behind requireSystemAdmin, so the token is always verified here.
const testEmail = rateLimit({
  windowMs: 60 * MINUTE,
  limit: 10,
  keyGenerator: (req) => {
    const actor = actorFromToken(req);
    return actor ? `person:${actor.role}:${actor.id}` : ipKey(req);
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { sent: false, error: 'That\'s 10 test emails this hour. Try again later.' },
});

module.exports = {
  actorFromToken,
  generalApi,
  studentSignIn, teacherSignIn, parentSignIn, schoolAdminSignIn, systemAdminSignIn,
  applicantLookup, testEmail,
  PER_PERSON_PER_15_MIN, PER_ANONYMOUS_IP_PER_15_MIN,
};
