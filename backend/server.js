const express    = require('express');
const cors       = require('cors');
const multer     = require('multer');
const path       = require('path');
const crypto     = require('crypto');
const jwt        = require('jsonwebtoken');
const bcrypt     = require('bcrypt');
require('dotenv').config();

const pool = require('./db');
const { runMigrations } = require('./migrate');

const { router: authRouter, requireSchoolAdmin, requireSystemAdmin, logAudit, schoolAdminSelfReset } = require('./auth');
const { router: teacherRouter, requireTeacher, login: teacherLogin, setTeacherCredentials } = require('./routes/teacherRoutes');
const { setStudentCredentials, resetStudentPassword, bulkGenerate, studentLogin, studentChangePassword, requireStudent } = require('./routes/studentAuth');
const { requireParent, resetParentCredentials, parentLogin, parentChangePassword } = require('./routes/parentAuth');
const { schoolAdminTicketsRouter, systemAdminTicketsRouter } = require('./routes/supportRoutes');
const { router: systemRouter, requireSystemAdmin: requireSystemAdminFromSystem } = require('./routes/systemRoutes');
const { router: managementRoutes, getStudentReportData, buildReportCardHTML, htmlToPdfBuffer, getSchoolLogoUrl } = require('./routes/managementRoutes');
const { inClass, studentInClass } = require('./classScope');
const phase2Routes            = require('./routes/phase2Routes');
const phase3Routes            = require('./routes/phase3Routes');
const systemSchoolMgmtRoutes  = require('./routes/systemSchoolMgmtRoutes');
const eventsRoutes     = require('./routes/eventsRoutes');
const { teacherQuizRouter, studentQuizRouter } = require('./routes/quizRoutes');
const chatRoutes       = require('./routes/chatRoutes');
const metrics          = require('./metrics');
const limits           = require('./rateLimits');
const { buildStatusEmail, escapeHtml } = require('./statusEmail');
const email            = require('./email');

const app  = express();
const PORT = process.env.PORT || 8080;

const SCHOOL_JWT_SECRET = process.env.JWT_SECRET;
if (!SCHOOL_JWT_SECRET) throw new Error('JWT_SECRET environment variable is required');
const TOKEN_EXPIRY      = '8h';

// ─── FIX 1: Trust proxy — Railway sits behind a load balancer ────────────────
// Without this, express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
// and BLOCKS requests. This was silently preventing writes from reaching the DB.
app.set('trust proxy', 1);

// ─── Monitoring (see metrics.js) ──────────────────────────────────────────────
// Registered first so every request is timed, including ones that CORS, the
// readiness gate, a rate limiter or an auth guard reject further down. /metrics
// sits above the readiness gate on purpose: "still starting up" is exactly when
// you want to be able to see what the server is doing.
app.use(metrics.httpMetrics);
app.get('/metrics', metrics.metricsHandler);

// ─── CORS ─────────────────────────────────────────────────────────────────────
// Explicit origins (comma-separated) win first; ALLOWED_ORIGINS should list the
// production Vercel domain and any custom domain. Beyond that, only THIS
// project's own Vercel preview deployments are trusted — not "any *.vercel.app",
// which would let any other Vercel-hosted site make credentialed requests here.
const explicitAllowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://school-application.vercel.app')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);
const VERCEL_PREVIEW_PREFIX = process.env.VERCEL_PROJECT_SLUG || 'school-application';

app.use(cors({
  origin: function(origin, callback) {
    if (!origin) return callback(null, true);
    if (
      explicitAllowedOrigins.includes(origin) ||
      (/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin) && origin.startsWith(`https://${VERCEL_PREVIEW_PREFIX}-`)) ||
      origin.includes('localhost') ||
      origin.includes('127.0.0.1')
    ) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));

app.use(express.json({ limit: '10mb' }));

// ─── Readiness gate ───────────────────────────────────────────────────────────
// app.listen() below happens before the migrations in migrate.js finish, so
// the port (which Render needs bound quickly) opens immediately. Without
// this gate, requests landing in that window would 500 with a raw
// "relation/column does not exist" error instead of a clear, retryable
// "starting up" response — this is exactly what caused the audit_logs
// outage referenced in migrations/1787047445173_baseline-schema.js.
let dbReady = false;
app.use((req, res, next) => {
  if (!dbReady) return res.status(503).json({ message: 'Server is starting up, please retry shortly' });
  next();
});

// ─── Rate limiters (see rateLimits.js) ────────────────────────────────────────
// A baseline cap for everything under /api (per signed-in person, or per IP
// when anonymous), plus much tighter limits on sign-in forms and applicant lookups.
app.use('/api', limits.generalApi);

app.use('/api/system/login', limits.systemAdminSignIn);
app.use('/api/applicant-applications', limits.applicantLookup);
app.use(authRouter);

// ─── System Admin Routes ──────────────────────────────────────────────────────
app.use('/api/system', systemRouter);
app.use('/api/system', requireSystemAdmin, systemAdminTicketsRouter);
app.use('/api/system/schools/:schoolId', requireSystemAdmin, systemSchoolMgmtRoutes);

// GET /api/system/health — real infrastructure status, not app-level stats.
// Pings the database directly rather than trusting the pool's last-known state,
// so a genuinely down DB shows up even if no query has been attempted recently.
app.get('/api/system/health', requireSystemAdmin, async (req, res) => {
  const start = Date.now();
  let dbConnected = false;
  let dbLatencyMs = null;
  try {
    await pool.query('SELECT 1');
    dbConnected = true;
    dbLatencyMs = Date.now() - start;
  } catch {}

  let errors24h = null;
  if (dbConnected) {
    try {
      const { rows } = await pool.query(
        `SELECT COUNT(*) AS count FROM system_errors WHERE created_at > NOW() - INTERVAL '24 hours'`
      );
      errors24h = Number(rows[0].count);
    } catch {}
  }

  res.json({
    status: dbConnected ? 'operational' : 'degraded',
    database: { connected: dbConnected, latencyMs: dbLatencyMs },
    server: {
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion:   process.version,
      memoryMb:      Math.round(process.memoryUsage().rss / 1024 / 1024),
    },
    errors24h,
    checkedAt: new Date().toISOString(),
  });
});

// GET /api/system/monitoring — live metrics + the last hour of history for the
// System Admin "Monitoring" page. Built from the same counters /metrics exposes.
app.get('/api/system/monitoring', requireSystemAdmin, metrics.monitoringSummaryHandler(pool));

// GET /api/system/email — is email set up? Shown on the Monitoring page.
app.get('/api/system/email', requireSystemAdmin, (req, res) => {
  const { service } = email.emailService();
  res.json({
    configured: Boolean(service),
    service: service || null,          // 'Gmail' | 'Resend' | null
    from: email.senderAddress(),
    warning: email.emailSetupWarning(),
  });
});

// POST /api/system/email/test { to } — sends a short test email, so the setup
// can be checked in production without creating a fake application.
app.post('/api/system/email/test', requireSystemAdmin, limits.testEmail, async (req, res) => {
  const to = String(req.body?.to || '').trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) {
    return res.status(400).json({ sent: false, error: 'Enter one valid email address.' });
  }
  const sentBy = escapeHtml(req.sysAdmin.username);
  const result = await email.sendEmail({
    to,
    subject: 'Test email from the School Platform',
    html: `<p>This is a test email from the School Platform, sent by system admin <strong>${sentBy}</strong>.</p>`
        + '<p>If you can read this, emails to applicants are being delivered.</p>',
  });
  await logAudit(pool, {
    actor: req.sysAdmin.username, actorRole: 'system_admin', action: 'SEND_TEST_EMAIL',
    target: to, detail: result.sent ? 'sent' : `not sent: ${result.error}`,
  });
  res.json({ ...result, from: email.senderAddress() });
});

// GET /api/system/errors — recent unhandled server errors, for the health panel.
// Only unhandled/crash-level errors land here (see the global error handler near
// the bottom of this file) — routes that already return their own 4xx/5xx via
// try/catch are working as designed and aren't "errors" in this sense.
app.get('/api/system/errors', requireSystemAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, method, path, message, created_at AS "createdAt"
       FROM system_errors ORDER BY created_at DESC LIMIT 50`
    );
    res.json(rows);
  } catch (err) {
    console.error('[system errors list]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/management', requireSchoolAdmin, managementRoutes);
app.use('/api/setup',      requireSchoolAdmin, phase2Routes);
app.use('/api/management', requireSchoolAdmin, phase3Routes);
app.use('/api/management', requireSchoolAdmin, schoolAdminTicketsRouter);

app.post('/api/admin-login', limits.schoolAdminSignIn, async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ success: false, message: 'Username and password required' });
  try {
    const { rows } = await pool.query(
      `SELECT sa.id, sa.username, sa.name, sa.password_hash, sa.is_active, sa.temp_password_flag,
              s.name AS school, s.id AS school_id
       FROM school_admins sa JOIN schools s ON s.id = sa.school_id
       WHERE sa.username = $1`,
      [username]
    );
    const admin = rows[0];
    if (!admin) return res.status(401).json({ success: false, message: 'Invalid credentials' });
    if (!admin.is_active) return res.status(403).json({ success: false, message: 'Account suspended.' });
    const valid = await bcrypt.compare(password, admin.password_hash);
    if (!valid) return res.status(401).json({ success: false, message: 'Invalid credentials' });
    await pool.query('UPDATE school_admins SET last_login = NOW() WHERE id = $1', [admin.id]);
    await logAudit(pool, { actor: admin.username, actorRole: 'school_admin', action: 'LOGIN', target: null, school: admin.school, schoolId: admin.school_id });
    const token = jwt.sign(
      { id: admin.id, username: admin.username, name: admin.name, school: admin.school, schoolId: admin.school_id },
      SCHOOL_JWT_SECRET,
      { expiresIn: TOKEN_EXPIRY }
    );
    return res.json({ success: true, token, school: admin.school, name: admin.name, tempPasswordFlag: admin.temp_password_flag });
  } catch (err) {
    console.error('admin-login error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/teacher-login', limits.teacherSignIn, teacherLogin);
app.post('/api/student-login', limits.studentSignIn, studentLogin);
app.post('/api/parent-login',  limits.parentSignIn,  parentLogin);

app.use('/api/teacher', requireTeacher, teacherRouter);
app.post('/api/management/teachers/:id/set-credentials', requireSchoolAdmin, setTeacherCredentials);
app.post('/api/student/change-password',                 requireStudent,      studentChangePassword);
app.post('/api/management/students/:id/set-credentials', requireSchoolAdmin, setStudentCredentials);
app.post('/api/management/students/generate-credentials',requireSchoolAdmin, bulkGenerate);
app.post('/api/management/students/:id/reset-password',  requireSchoolAdmin, resetStudentPassword);
app.post('/api/admin/change-password',                   requireSchoolAdmin, schoolAdminSelfReset);
app.post('/api/parent/change-password',                  requireParent,      parentChangePassword);
app.post('/api/management/parents/:id/reset-password',   requireSchoolAdmin, resetParentCredentials);

app.post('/api/management/teachers/:id/reset-password', requireSchoolAdmin, async (req, res) => {
  const schoolId  = req.admin.schoolId;
  const teacherId = req.params.id;
  try {
    const { rows } = await pool.query(
      'SELECT id, first_name, last_name, username FROM teachers WHERE id = $1 AND school_id = $2',
      [teacherId, schoolId]
    );
    if (!rows.length) return res.status(404).json({ message: 'Teacher not found' });
    const teacher  = rows[0];
    const tempPass = crypto.randomBytes(4).toString('hex');
    const hash     = await bcrypt.hash(tempPass, 10);
    await pool.query(
      'UPDATE teachers SET password_hash = $1, temp_password_flag = true, updated_at = NOW() WHERE id = $2',
      [hash, teacherId]
    );
    try {
      await pool.query(
        `INSERT INTO audit_logs (school_id, admin_id, actor, actor_role, action, target_type, target_id, target, created_at)
         VALUES ($1,$2,$3,'school_admin','RESET_TEACHER_PASSWORD','teacher',$4,$5,NOW())`,
        [schoolId, req.admin.id, req.admin.username, teacherId, `${teacher.first_name} ${teacher.last_name}`]
      );
    } catch {}
    res.json({
      success: true, username: teacher.username,
      firstName: teacher.first_name, lastName: teacher.last_name,
      tempPassword: tempPass,
      message: 'Password reset. Show this password to the teacher — it will not be shown again.',
    });
  } catch (err) {
    console.error('[reset teacher password]', err);
    res.status(500).json({ message: 'Failed to reset teacher password' });
  }
});

app.use('/api/management', requireSchoolAdmin, eventsRoutes);
app.use('/api/teacher',    requireTeacher,     teacherQuizRouter);
app.use('/api/student',    requireStudent,     studentQuizRouter);
app.use('/api/student',    requireStudent,     chatRoutes);

// ─── File Uploads — stored in PostgreSQL, not on disk ────────────────────────
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const allowedFileTypes = {
  id:          ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'],
  parentId:    ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'],
  removal:     ['application/pdf'],
  gradeResult: ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'],
  gradeReport: ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'],
  additional:  ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'],
  schoolForm:  ['application/pdf'],
};
const MAX_FILE_SIZE = 5 * 1024 * 1024;

function validateFile(file, expectedType) {
  if (file.size > MAX_FILE_SIZE)
    return { valid: false, error: 'File size exceeds 5 MB limit' };
  const typeKey = expectedType?.startsWith('schoolForm_') ? 'schoolForm' : expectedType;
  const allowed = allowedFileTypes[typeKey] || allowedFileTypes.additional;
  if (!allowed.includes(file.mimetype))
    return { valid: false, error: `Invalid file type. Allowed: ${allowed.join(', ')}` };
  return { valid: true };
}

// ─── Accept any valid token (school admin / student / teacher / system / parent) ─
// Tags req.actor.role by *which* secret verified — none of these JWTs carry
// their own role claim. The rate limiter needs the same answer, so both use
// actorFromToken in rateLimits.js.
const requireAnyAuth = (req, res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer '))
    return res.status(401).json({ message: 'No token provided' });
  const actor = limits.actorFromToken(req);
  if (!actor) return res.status(401).json({ message: 'Invalid or expired token' });
  req.actor = actor;
  next();
};

// ─── Serve uploaded documents ─────────────────────────────────────────────────
// document_files is a flat blob store shared by several unrelated features
// (applications, teacher materials, assignment worksheets and submissions, exam scans) with
// no owner/school column of its own, so filename alone used to be the only
// "access control" — any of the 5 JWT roles could fetch any file by name.
// This resolves which feature/school actually owns a filename and checks the
// requester is entitled to it before returning the bytes.
async function resolveDocumentOwner(filename) {
  const app = await pool.query(
    `SELECT school_id AS "schoolId" FROM applications, jsonb_array_elements(documents) doc
     WHERE doc->>'filename' = $1 LIMIT 1`,
    [filename]
  );
  if (app.rows.length) return { kind: 'application', schoolId: app.rows[0].schoolId };

  const material = await pool.query(
    'SELECT school_id FROM teacher_materials WHERE filename = $1 LIMIT 1',
    [filename]
  );
  if (material.rows.length) return { kind: 'material', schoolId: material.rows[0].school_id };

  const submission = await pool.query(
    `SELECT a.school_id AS "schoolId", a.teacher_id AS "teacherId", s.student_id AS "studentId"
     FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id
     WHERE s.filename = $1 LIMIT 1`,
    [filename]
  );
  if (submission.rows.length) return { kind: 'submission', ...submission.rows[0] };

  const examScan = await pool.query(
    `SELECT ass.school_id AS "schoolId", es.student_id AS "studentId"
     FROM exam_submissions es JOIN assessments ass ON ass.id = es.assessment_id
     WHERE es.filename = $1 LIMIT 1`,
    [filename]
  );
  if (examScan.rows.length) return { kind: 'exam_scan', ...examScan.rows[0] };

  // Worksheets/instructions a teacher attached to an assignment (not a
  // student's submission — that's assignment_submissions above).
  const worksheet = await pool.query(
    `SELECT a.school_id AS "schoolId", a.class_id AS "classId"
     FROM assignment_files f JOIN assignments a ON a.id = f.assignment_id
     WHERE f.filename = $1 LIMIT 1`,
    [filename]
  );
  if (worksheet.rows.length) return { kind: 'assignment_file', ...worksheet.rows[0] };

  return null;
}

async function actorCanAccessDocument(actor, owner) {
  if (actor.role === 'system_admin') return true;
  switch (owner.kind) {
    case 'application':
      // By school id, not name: names can change, and used to be able to repeat.
      return actor.role === 'school_admin' && owner.schoolId != null && actor.schoolId === owner.schoolId;
    case 'material':
      return actor.schoolId === owner.schoolId;
    case 'submission':
      return (
        (actor.role === 'student' && actor.id === owner.studentId) ||
        (actor.role === 'teacher' && actor.id === owner.teacherId) ||
        (actor.role === 'school_admin' && actor.schoolId === owner.schoolId)
      );
    case 'exam_scan':
      return (
        (actor.role === 'student' && actor.id === owner.studentId) ||
        (actor.role === 'teacher' && actor.schoolId === owner.schoolId) ||
        (actor.role === 'school_admin' && actor.schoolId === owner.schoolId)
      );
    case 'assignment_file':
      // Staff of the school, and students in the class the assignment was set for.
      if (actor.role === 'teacher' || actor.role === 'school_admin') return actor.schoolId === owner.schoolId;
      if (actor.role === 'student') return studentInClass(pool, owner.schoolId, actor.id, owner.classId);
      return false;
    default:
      return false;
  }
}

app.get('/api/documents/:filename', requireAnyAuth, async (req, res) => {
  const filename = path.basename(req.params.filename);
  if (!filename || !/^[a-zA-Z0-9_.-]+$/.test(filename))
    return res.status(400).json({ success: false, message: 'Invalid filename' });
  try {
    const owner = await resolveDocumentOwner(filename);
    if (!owner) return res.status(404).json({ success: false, message: 'File not found' });
    if (!(await actorCanAccessDocument(req.actor, owner)))
      return res.status(403).json({ success: false, message: 'Not authorized to access this file' });

    // Documents are stored as binary data in Postgres — see document_files.
    const { rows } = await pool.query(
      'SELECT data, mimetype, original_name FROM document_files WHERE filename = $1',
      [filename]
    );
    if (rows.length) {
      res.setHeader('Content-Type', rows[0].mimetype || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${rows[0].original_name || filename}"`);
      return res.send(rows[0].data);
    }
    res.status(404).json({ success: false, message: 'File not found' });
  } catch (err) {
    console.error('GET /api/documents error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── Student endpoints ────────────────────────────────────────────────────────
app.get('/api/student/me', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, student_number AS "studentNumber", first_name AS "firstName", last_name AS "lastName",
              email, phone, grade, stream, school_id AS "schoolId", enrollment_date AS "enrollmentDate"
       FROM enrolled_students WHERE id = $1`,
      [req.student.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Student not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('[student me]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Students may only update their own contact details — phone and email —
// nothing else about their record (name, grade, class, etc.) is self-service.
app.patch('/api/student/me', requireStudent, async (req, res) => {
  const { phone, email } = req.body || {};
  if (email && !/^\S+@\S+\.\S+$/.test(email))
    return res.status(400).json({ message: 'Enter a valid email address' });
  if (phone && !/^[0-9+\s-]{7,15}$/.test(phone))
    return res.status(400).json({ message: 'Enter a valid phone number' });
  try {
    const { rows } = await pool.query(
      `UPDATE enrolled_students SET phone = COALESCE($1, phone), email = COALESCE($2, email), updated_at = NOW()
       WHERE id = $3
       RETURNING id, phone, email`,
      [phone || null, email || null, req.student.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Student not found' });
    res.json({ success: true, ...rows[0] });
  } catch (err) {
    console.error('[student me PATCH]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/student/assignments', requireStudent, async (req, res) => {
  try {
    // Only the student's own class's assignments — see classScope.js. (This used
    // to match every class of the grade, so 9A and 9B saw each other's work.)
    const { rows } = await pool.query(
      `SELECT a.id, a.title, a.description, a.due_date AS "dueDate", a.total_marks AS "totalMarks",
              c.name AS "className", ss.name AS "subjectName"
       FROM assignments a
       JOIN classes c ON c.id = a.class_id
       JOIN enrolled_students es ON es.id = $1 AND es.school_id = c.school_id
       JOIN school_subjects ss ON ss.id = a.subject_id
       WHERE ${inClass('es', 'c')}
       ORDER BY a.due_date DESC`,
      [req.student.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student assignments]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Reference files the teacher attached to the assignment itself (instructions,
// worksheets, etc.) — distinct from the student's own submitted file.
app.get('/api/student/assignments/:id/files', requireStudent, async (req, res) => {
  try {
    const { rows: visible } = await pool.query(
      `SELECT a.id FROM assignments a
       JOIN classes c ON c.id = a.class_id
       JOIN enrolled_students es ON es.id = $2 AND es.school_id = c.school_id
       WHERE a.id = $1 AND ${inClass('es', 'c')}`,
      [req.params.id, req.student.id]
    );
    if (!visible.length) return res.status(404).json({ message: 'Assignment not found' });
    const { rows } = await pool.query(
      'SELECT id, filename, originalname, mimetype, uploaded_at AS "uploadedAt" FROM assignment_files WHERE assignment_id = $1 ORDER BY uploaded_at DESC',
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student assignment files]', err);
    res.status(500).json({ message: 'Failed to load files' });
  }
});

// GET /api/student/exams
app.get('/api/student/exams', requireStudent, async (req, res) => {
  try {
    // The student's own class's exams — see classScope.js. This used to guess one
    // class by grade+stream (with no ORDER BY, so not even a stable guess).
    const { rows } = await pool.query(
      `SELECT e.id, e.title, e.exam_date AS "examDate", e.total_marks AS "totalMarks",
              e.type, ss.name AS "subjectName",
              r.marks_obtained AS "marksObtained", r.percentage, r.captured_at AS "capturedAt"
       FROM exams e
       JOIN classes c ON c.id = e.class_id
       JOIN enrolled_students es ON es.id = $1 AND es.school_id = e.school_id
       JOIN school_subjects ss ON ss.id = e.subject_id
       LEFT JOIN results r ON r.exam_id = e.id AND r.student_id = es.id
       WHERE ${inClass('es', 'c')}
       ORDER BY e.exam_date DESC`,
      [req.student.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student exams]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/student/results
app.get('/api/student/results', requireStudent, async (req, res) => {
  try {
    const studentId = req.student.id;
    const schoolId  = req.student.schoolId;
    const { rows } = await pool.query(
      `SELECT r.id, r.marks_obtained AS "marksObtained", r.percentage,
              r.captured_at AS "capturedAt",
              e.id AS "examId", e.title AS "examTitle",
              e.exam_date AS "examDate", e.total_marks AS "totalMarks", e.type,
              ss.name AS "subjectName"
       FROM results r
       JOIN exams e ON e.id = r.exam_id
       JOIN school_subjects ss ON ss.id = e.subject_id
       WHERE r.student_id = $1 AND r.school_id = $2
       ORDER BY r.captured_at DESC`,
      [studentId, schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student results]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/student/submissions', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (s.assignment_id)
         s.assignment_id AS "assignmentId", s.id AS "submissionId",
         s.marks_obtained AS "marksObtained", s.percentage,
         s.submitted_at AS "submittedAt", s.graded_at AS "gradedAt",
         s.originalname, s.filename, a.total_marks AS "totalMarks"
       FROM assignment_submissions s
       JOIN assignments a ON a.id = s.assignment_id
       WHERE s.student_id = $1
       ORDER BY s.assignment_id, s.submitted_at DESC`,
      [req.student.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student submissions bulk]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/student/assignments/:id/submission', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.assignment_id AS "assignmentId", s.filename, s.originalname, s.mimetype,
              s.marks_obtained AS "marksObtained", s.percentage,
              s.submitted_at AS "submittedAt", s.graded_at AS "gradedAt",
              a.total_marks AS "totalMarks"
       FROM assignment_submissions s
       JOIN assignments a ON a.id = s.assignment_id
       WHERE s.assignment_id = $1 AND s.student_id = $2
       ORDER BY s.submitted_at DESC LIMIT 1`,
      [req.params.id, req.student.id]
    );
    res.json(rows[0] || null);
  } catch (err) {
    console.error('[student submission GET]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.delete('/api/student/assignments/:id/submission', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `DELETE FROM assignment_submissions
       WHERE assignment_id = $1 AND student_id = $2 AND graded_at IS NULL
       RETURNING id`,
      [req.params.id, req.student.id]
    );
    if (!rows.length)
      return res.status(400).json({ message: 'Nothing to delete, or submission already graded.' });
    res.json({ success: true, deleted: rows.length });
  } catch (err) {
    console.error('[student submission DELETE]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Resolves a student's class. Prefers the direct class_id set at enrolment —
// the only accurate answer when a grade has several classes (9A vs 9B) — and
// falls back to a grade+stream guess only for students enrolled before
// class_id existed. Shared by the student and parent timetables so they can
// never disagree. Returns null when there's no class.
async function getStudentClass(schoolId, studentId) {
  const { rows: stu } = await pool.query(
    'SELECT grade, stream, class_id FROM enrolled_students WHERE id = $1 AND school_id = $2',
    [studentId, schoolId]
  );
  if (!stu.length) return null;
  const { grade, stream, class_id } = stu[0];
  if (class_id) {
    const { rows } = await pool.query(
      'SELECT id, name, grade, stream FROM classes WHERE id = $1 AND school_id = $2 AND is_active = true',
      [class_id, schoolId]
    );
    if (rows.length) return rows[0];
  }
  const numericGrade = parseInt((grade || '').replace(/[^0-9]/g, ''), 10);
  if (!numericGrade) return null;
  const { rows } = await pool.query(
    `SELECT id, name, grade, stream FROM classes
     WHERE school_id = $1 AND grade = $2
       AND (($3::TEXT IS NULL AND stream IS NULL) OR stream = $3)
       AND is_active = true
     ORDER BY letter LIMIT 1`,
    [schoolId, numericGrade, stream || null]
  );
  return rows[0] || null;
}

async function getClassTimetable(schoolId, classId) {
  const [slotsRes, periodsRes] = await Promise.all([
    pool.query(
      `SELECT ts.day_of_week AS "dayOfWeek", ss.name AS "subjectName",
              t.first_name AS "teacherFirstName", t.last_name AS "teacherLastName",
              sp.period_number AS "periodNumber"
       FROM timetable_slots ts
       JOIN school_subjects ss ON ss.id = ts.subject_id
       JOIN teachers t ON t.id = ts.teacher_id
       JOIN school_periods sp ON sp.id = ts.period_id
       WHERE ts.class_id = $1 AND ts.school_id = $2
       ORDER BY sp.period_number`,
      [classId, schoolId]
    ),
    pool.query(
      `SELECT period_number AS "periodNumber", name, time_start AS "timeStart",
              time_end AS "timeEnd", is_break AS "isBreak"
       FROM school_periods WHERE school_id = $1 ORDER BY period_number`,
      [schoolId]
    ),
  ]);
  return { slots: slotsRes.rows, periods: periodsRes.rows };
}

app.get('/api/student/timetable', requireStudent, async (req, res) => {
  try {
    const schoolId = req.student.schoolId;
    const cls = await getStudentClass(schoolId, req.student.id);
    if (!cls) return res.json({ class: null, slots: [], periods: [] });
    res.json({ class: cls, ...(await getClassTimetable(schoolId, cls.id)) });
  } catch (err) {
    console.error('[student timetable]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Announcements the school addressed to everyone or to students. Teachers and
// parents have their own endpoints filtering on their own audience.
app.get('/api/student/announcements', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, body, audience, is_pinned AS "isPinned", created_at AS "createdAt"
       FROM announcements
       WHERE school_id = $1 AND is_active = true AND audience IN ('all', 'students')
       ORDER BY is_pinned DESC, created_at DESC LIMIT 50`,
      [req.student.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student announcements]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/assignments/:id/submit', requireStudent, upload.single('file'), async (req, res) => {
  const assignmentId = req.params.id;
  const studentId    = req.student.id;
  if (!req.file) return res.status(400).json({ success: false, message: 'File required' });
  const v = validateFile(req.file, 'additional');
  if (!v.valid) return res.status(400).json({ success: false, message: v.error });
  try {
    // Only assignments set for the student's own class can be submitted to.
    const { rows: asg } = await pool.query(
      `SELECT a.id FROM assignments a
       JOIN classes c ON c.id = a.class_id
       JOIN enrolled_students es ON es.id = $2 AND es.school_id = c.school_id
       WHERE a.id = $1 AND ${inClass('es', 'c')}`,
      [assignmentId, studentId]
    );
    if (!asg.length) return res.status(404).json({ success: false, message: 'Assignment not found' });
    const ext      = path.extname(req.file.originalname).toLowerCase();
    const filename = crypto.randomBytes(16).toString('hex') + ext;
    await pool.query(
      'INSERT INTO document_files (filename, original_name, mimetype, file_size, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (filename) DO NOTHING',
      [filename, req.file.originalname, req.file.mimetype, req.file.size, req.file.buffer]
    );
    const { rows } = await pool.query(
      `INSERT INTO assignment_submissions (assignment_id, student_id, filename, originalname, mimetype)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [assignmentId, studentId, filename, req.file.originalname, req.file.mimetype]
    );
    res.status(201).json({ success: true, submissionId: rows[0].id, url: '/api/documents/' + filename });
  } catch (err) {
    console.error('[submit assignment]', err);
    res.status(500).json({ success: false, message: 'Failed to submit' });
  }
});

// ─── Student: attendance, performance, and released report cards ────────────
app.get('/api/student/attendance', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT date, status, note
       FROM attendance
       WHERE student_id = $1 AND school_id = $2
       ORDER BY date DESC LIMIT 90`,
      [req.student.id, req.student.schoolId]
    );
    const total   = rows.length;
    const present = rows.filter(r => ['present', 'late'].includes(r.status)).length;
    res.json({
      records: rows,
      summary: { total, present, percentage: total ? Math.round((present / total) * 100) : null },
    });
  } catch (err) {
    console.error('[student attendance]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/student/performance — subject-by-subject results plus a properly
// combined average (assignments + exams, weighted the same way the official
// report card is) for the student's current term. Replaces the old
// frontend-only average, which only ever counted graded assignments.
app.get('/api/student/performance', requireStudent, async (req, res) => {
  try {
    const { rows: termRows } = await pool.query(
      `SELECT id FROM terms WHERE school_id = $1 AND is_current = true LIMIT 1`,
      [req.student.schoolId]
    );
    const termId = termRows[0]?.id || null;
    const data = await getStudentReportData(req.student.schoolId, req.student.id, termId);
    if (!data) return res.status(404).json({ message: 'Student not found' });
    res.json({ termId, subjectResults: data.subjectResults, average: data.average });
  } catch (err) {
    console.error('[student performance]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/student/report-terms — terms whose report cards the school has released
app.get('/api/student/report-terms', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, term_number AS "termNumber", start_date AS "startDate",
              end_date AS "endDate", released_at AS "releasedAt"
       FROM terms
       WHERE school_id = $1 AND reports_released = true
       ORDER BY term_number DESC`,
      [req.student.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[student report-terms]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/student/report-card/:termId/pdf — the student's own official report
// card, reusing the exact same generator the school office uses. Only ever
// reachable once the school has released that term's reports.
app.get('/api/student/report-card/:termId/pdf', requireStudent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id FROM terms WHERE id = $1 AND school_id = $2 AND reports_released = true`,
      [req.params.termId, req.student.schoolId]
    );
    if (!rows.length) return res.status(403).json({ message: 'This report has not been released yet' });

    const data = await getStudentReportData(req.student.schoolId, req.student.id, req.params.termId);
    if (!data) return res.status(404).json({ message: 'Student not found' });

    const logo = await getSchoolLogoUrl(req, req.student.schoolId);
    const html = buildReportCardHTML(data, logo);
    const pdf  = await htmlToPdfBuffer(html);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report_${data.student.studentNumber}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('[student report-card pdf]', err);
    res.status(500).json({ message: 'Failed to generate report card' });
  }
});

// ─── Parent endpoints ─────────────────────────────────────────────────────────
app.get('/api/parent/children', requireParent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT es.id, es.student_number AS "studentNumber", es.first_name AS "firstName",
              es.last_name AS "lastName", es.grade, es.stream
       FROM student_parents sp
       JOIN enrolled_students es ON es.id = sp.student_id
       WHERE sp.parent_id = $1 AND es.school_id = $2 AND es.is_active = true
       ORDER BY es.first_name`,
      [req.parent.id, req.parent.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[parent children]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Confirms the requesting parent is actually linked to this student before
// returning anything for them — otherwise a parent could read any student's
// records just by changing the studentId in the URL.
async function assertParentChild(parentId, studentId) {
  // A non-numeric id would make Postgres throw (surfacing as a 500), so treat
  // it as "not linked" instead.
  if (!/^\d+$/.test(String(studentId))) return false;
  const { rows } = await pool.query(
    'SELECT 1 FROM student_parents WHERE parent_id = $1 AND student_id = $2',
    [parentId, studentId]
  );
  return rows.length > 0;
}

app.get('/api/parent/children/:studentId/attendance', requireParent, async (req, res) => {
  const { studentId } = req.params;
  try {
    if (!(await assertParentChild(req.parent.id, studentId)))
      return res.status(403).json({ message: 'Not linked to this student' });
    const { rows } = await pool.query(
      `SELECT date, status, note
       FROM attendance
       WHERE student_id = $1 AND school_id = $2
       ORDER BY date DESC LIMIT 90`,
      [studentId, req.parent.schoolId]
    );
    const total   = rows.length;
    const present = rows.filter(r => ['present', 'late'].includes(r.status)).length;
    res.json({
      records: rows,
      summary: { total, present, percentage: total ? Math.round((present / total) * 100) : null },
    });
  } catch (err) {
    console.error('[parent child attendance]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/parent/children/:studentId/results', requireParent, async (req, res) => {
  const { studentId } = req.params;
  try {
    if (!(await assertParentChild(req.parent.id, studentId)))
      return res.status(403).json({ message: 'Not linked to this student' });
    const { rows } = await pool.query(
      `SELECT r.id, r.marks_obtained AS "marksObtained", r.percentage, r.captured_at AS "capturedAt",
              e.id AS "examId", e.title AS "examTitle", e.exam_date AS "examDate",
              e.total_marks AS "totalMarks", e.type, ss.name AS "subjectName"
       FROM results r
       JOIN exams e ON e.id = r.exam_id
       JOIN school_subjects ss ON ss.id = e.subject_id
       WHERE r.student_id = $1 AND r.school_id = $2
       ORDER BY r.captured_at DESC`,
      [studentId, req.parent.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[parent child results]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── Parent portal: school-wide info, timetable and report cards ─────────────
// Everything below is read-only and scoped to the parent's own school; the
// per-child routes also require the parent to be linked to that child.
app.get('/api/parent/announcements', requireParent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, body, audience, is_pinned AS "isPinned", created_at AS "createdAt"
       FROM announcements
       WHERE school_id = $1 AND is_active = true AND audience IN ('all', 'parents')
       ORDER BY is_pinned DESC, created_at DESC LIMIT 50`,
      [req.parent.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[parent announcements]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/parent/events', requireParent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, description, to_char(event_date, 'YYYY-MM-DD') AS "eventDate",
              event_time AS "eventTime", location, type
       FROM events
       WHERE school_id = $1 AND event_date >= CURRENT_DATE
       ORDER BY event_date ASC, event_time ASC NULLS LAST LIMIT 30`,
      [req.parent.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[parent events]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/parent/children/:studentId/timetable', requireParent, async (req, res) => {
  const { studentId } = req.params;
  const schoolId = req.parent.schoolId;
  try {
    if (!(await assertParentChild(req.parent.id, studentId)))
      return res.status(403).json({ message: 'Not linked to this student' });
    const cls = await getStudentClass(schoolId, studentId);
    if (!cls) return res.json({ class: null, slots: [], periods: [] });
    res.json({ class: cls, ...(await getClassTimetable(schoolId, cls.id)) });
  } catch (err) {
    console.error('[parent child timetable]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Terms whose report cards the school has released — same rule students get.
app.get('/api/parent/report-terms', requireParent, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, term_number AS "termNumber", start_date AS "startDate",
              end_date AS "endDate", released_at AS "releasedAt"
       FROM terms
       WHERE school_id = $1 AND reports_released = true
       ORDER BY term_number DESC`,
      [req.parent.schoolId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[parent report-terms]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/api/parent/children/:studentId/report-card/:termId/pdf', requireParent, async (req, res) => {
  const { studentId, termId } = req.params;
  const schoolId = req.parent.schoolId;
  try {
    if (!(await assertParentChild(req.parent.id, studentId)))
      return res.status(403).json({ message: 'Not linked to this student' });
    if (!/^\d+$/.test(termId))
      return res.status(400).json({ message: 'Invalid term' });
    const { rows } = await pool.query(
      'SELECT id FROM terms WHERE id = $1 AND school_id = $2 AND reports_released = true',
      [termId, schoolId]
    );
    if (!rows.length) return res.status(403).json({ message: 'This report has not been released yet' });

    const data = await getStudentReportData(schoolId, studentId, termId);
    if (!data) return res.status(404).json({ message: 'Student not found' });

    const logo = await getSchoolLogoUrl(req, schoolId);
    const pdf  = await htmlToPdfBuffer(buildReportCardHTML(data, logo));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report_${data.student.studentNumber}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('[parent report-card pdf]', err);
    res.status(500).json({ message: 'Failed to generate report card' });
  }
});

// ─── Gradebook endpoints ──────────────────────────────────────────────────────
app.post('/api/assessments', requireTeacher, async (req, res) => {
  try {
    const schoolId = req.teacher.schoolId || req.teacher.school_id || req.teacher.school;
    const { title, type, date, maxScore, weight, term, classId, subjectId } = req.body;
    if (!title) return res.status(400).json({ message: 'title required' });
    const { rows } = await pool.query(
      `INSERT INTO assessments (school_id, class_id, subject_id, title, type, date, max_score, weight, term, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [schoolId, classId || null, subjectId || null, title, type || null, date || null, maxScore || 100, weight || 1, term || null, req.teacher.id || null]
    );
    await logAudit(pool, { actor: req.teacher.username || req.teacher.id, actorRole: 'teacher', action: 'CREATE_ASSESSMENT', target: rows[0].id, school: req.teacher.school || null, detail: JSON.stringify({ title }) });
    res.json(rows[0]);
  } catch (err) {
    console.error('[POST /api/assessments]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/marks', requireTeacher, async (req, res) => {
  try {
    const marks  = Array.isArray(req.body.marks) ? req.body.marks : [req.body];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const schoolId = req.teacher.schoolId || req.teacher.school_id || req.teacher.school;
      for (const m of marks) {
        const assessmentId = m.assessmentId || m.assessment_id;
        const studentId    = m.studentId    || m.student_id;
        if (!assessmentId || !studentId) throw new Error('assessmentId and studentId required');
        const { rows: aRows } = await client.query('SELECT id FROM assessments WHERE id = $1 AND school_id = $2', [assessmentId, schoolId]);
        if (!aRows.length) throw new Error(`Assessment ${assessmentId} not found`);
        const { rows: sRows } = await client.query('SELECT id FROM enrolled_students WHERE id = $1 AND school_id = $2', [studentId, schoolId]);
        if (!sRows.length) throw new Error(`Student ${studentId} not found`);
        const existing = await client.query(
          'SELECT score FROM marks WHERE assessment_id = $1 AND student_id = $2',
          [assessmentId, studentId]
        );
        const oldScore = existing.rows[0]?.score ?? null;
        await client.query(
          `INSERT INTO marks (assessment_id, student_id, score, max_score, source, entered_by)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (assessment_id, student_id)
           DO UPDATE SET score = EXCLUDED.score, max_score = EXCLUDED.max_score,
             source = EXCLUDED.source, entered_by = EXCLUDED.entered_by, entered_at = NOW()`,
          [assessmentId, studentId, m.score, m.maxScore || m.max_score || null, m.source || 'manual', req.teacher.id || null]
        );
        if (oldScore !== null && oldScore !== m.score) {
          await client.query(
            `INSERT INTO grade_audit_log (school_id, student_id, assessment_id, old_score, new_score, changed_by)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [req.teacher.schoolId || req.teacher.school || null, studentId, assessmentId, oldScore, m.score, req.teacher.id]
          );
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await logAudit(pool, { actor: req.teacher.username || req.teacher.id, actorRole: 'teacher', action: 'UPLOAD_MARKS', target: null, school: req.teacher.school || null, detail: `marks_count=${marks.length}` });
    res.json({ success: true, uploaded: marks.length });
  } catch (err) {
    console.error('[POST /api/marks]', err);
    res.status(500).json({ message: err.message || 'Server error' });
  }
});

// ─── FIX 3: /api/exams/upload — was crashing because it tried to insert into
// exam_submissions with an assessment_id that doesn't exist in assessments.
// Fixed: verify the assessment exists first, return clear error if not found.
app.post('/api/exams/upload', requireTeacher, upload.single('file'), async (req, res) => {
  try {
    const { assessmentId, studentId } = req.body;
    if (!req.file)    return res.status(400).json({ message: 'No file uploaded' });
    const v = validateFile(req.file, 'gradeResult');
    if (!v.valid)     return res.status(400).json({ message: v.error });
    if (!assessmentId || !studentId) return res.status(400).json({ message: 'assessmentId and studentId required' });

    // FIX: Verify assessment exists before inserting — prevents FK constraint crash
    const { rows: aRows } = await pool.query(
      'SELECT id FROM assessments WHERE id = $1', [assessmentId]
    );
    if (!aRows.length) {
      return res.status(404).json({ message: `Assessment ${assessmentId} not found. Create it first via POST /api/assessments.` });
    }

    const ext      = path.extname(req.file.originalname).toLowerCase();
    const filename = crypto.randomBytes(16).toString('hex') + ext;
    await pool.query(
      'INSERT INTO document_files (filename, original_name, mimetype, file_size, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (filename) DO NOTHING',
      [filename, req.file.originalname, req.file.mimetype, req.file.size, req.file.buffer]
    );
    const { rows } = await pool.query(
      `INSERT INTO exam_submissions (assessment_id, student_id, filename, filepath, status)
       VALUES ($1,$2,$3,$4,'uploaded') RETURNING *`,
      [assessmentId, studentId, filename, '/api/documents/' + filename]
    );
    await logAudit(pool, { actor: req.teacher.username || req.teacher.id, actorRole: 'teacher', action: 'UPLOAD_EXAM_SCAN', target: rows[0].id, school: req.teacher.school || null, detail: JSON.stringify({ filename: req.file.originalname }) });
    res.json({ success: true, submission: rows[0] });
  } catch (err) {
    console.error('[POST /api/exams/upload]', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── Email helper ─────────────────────────────────────────────────────────────
// The email is built in statusEmail.js (which escapes names into the HTML) and
// sent by email.js. Never throws: resolves to { sent: true } or { sent: false, error }.
function sendStatusEmail(to, applicantName, schoolName, status, referenceCode) {
  const { subject, html } = buildStatusEmail({
    applicantName, schoolName, status, referenceCode,
    portalLink: process.env.FRONTEND_URL || 'https://school-application.vercel.app',
  });
  return email.sendEmail({ to, subject, html });
}

// ─── DB row → camelCase mapper ────────────────────────────────────────────────
function toApp(row) {
  return {
    id: row.id, referenceCode: row.reference_code,
    nationalId: row.national_id, firstName: row.first_name, lastName: row.last_name,
    dateOfBirth: row.date_of_birth, gender: row.gender, email: row.email, phone: row.phone,
    address: row.address, city: row.city, parentName: row.parent_name, parentPhone: row.parent_phone,
    parentEmail: row.parent_email, parentOccupation: row.parent_occupation, relationship: row.relationship,
    school: row.school, grade: row.grade, subject: row.subject, previousSchool: row.previous_school,
    achievements: row.achievements, whyAttend: row.why_attend, emergencyContact: row.emergency_contact,
    emergencyPhone: row.emergency_phone, documents: row.documents, documentCount: row.document_count,
    requiredDocuments: row.required_documents, status: row.status, comment: row.comment,
    submittedAt: row.submitted_at, updatedAt: row.updated_at,
  };
}

// Public-facing lookup key for /api/applicant-applications. Deliberately NOT the
// sequential primary key — that would let anyone enumerate every application in
// the system by counting 1, 2, 3... This is random enough that guessing one is
// infeasible, so it's safe to hand out without pairing it with a national ID.
function generateReferenceCode() {
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}

// ─── Schools (public) ─────────────────────────────────────────────────────────
// Shared "is this school currently accepting applications" expression —
// used by both public school endpoints below, and re-checked server-side in
// POST /api/applications so a closed school can never be bypassed by the
// client sending a stale/forged value.
const APPLICATIONS_OPEN_SQL = `(
  applications_enabled
  AND (application_open_from IS NULL OR CURRENT_DATE >= application_open_from)
  AND (application_open_until IS NULL OR CURRENT_DATE <= application_open_until)
)`;

app.get('/api/schools', async (req, res) => {
  try {
    const baseUrl = process.env.API_BASE || `${req.protocol}://${req.get('host')}`;
    const { rows } = await pool.query(
      `SELECT
        id, name, location, phone, email, principal, grades, streams, is_active, created_at, image_id,
        application_form_required, application_form_originalname,
        application_open_from, application_open_until,
        ${APPLICATIONS_OPEN_SQL} AS applications_open,
        CASE
          WHEN image_id IS NOT NULL THEN $1 || '/api/system/schools/' || id || '/image?v=' || image_id
          ELSE NULL
        END as image,
        CASE
          WHEN application_form_filename IS NOT NULL THEN $1 || '/api/schools/application-form/' || id
          ELSE NULL
        END as application_form_url
       FROM schools
       WHERE is_active = true
       ORDER BY id ASC`,
      [baseUrl]
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/schools error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/schools/:id — full public profile for the "click a school to see
// its page" view on the homepage. GET /api/schools above stays list-only/
// light (used for the homepage grid); this one adds about/programs/sports,
// the logo, and the photo gallery for a single school.
app.get('/api/schools/:id', async (req, res) => {
  try {
    const baseUrl = process.env.API_BASE || `${req.protocol}://${req.get('host')}`;
    const { rows } = await pool.query(
      `SELECT
        id, name, location, phone, email, principal, grades, streams, is_active, created_at,
        about, programs, sports, image_id, logo_id,
        application_form_required, application_form_originalname,
        application_open_from, application_open_until,
        ${APPLICATIONS_OPEN_SQL} AS applications_open,
        CASE
          WHEN image_id IS NOT NULL THEN $1 || '/api/system/schools/' || id || '/image?v=' || image_id
          ELSE NULL
        END as image,
        CASE
          WHEN logo_id IS NOT NULL THEN $1 || '/api/system/schools/' || id || '/logo?v=' || logo_id
          ELSE NULL
        END as logo,
        CASE
          WHEN application_form_filename IS NOT NULL THEN $1 || '/api/schools/application-form/' || id
          ELSE NULL
        END as application_form_url
       FROM schools
       WHERE id = $2 AND is_active = true`,
      [baseUrl, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'School not found' });

    const { rows: galleryRows } = await pool.query(
      `SELECT id, caption FROM school_gallery_images WHERE school_id = $1 ORDER BY sort_order ASC, id ASC`,
      [req.params.id]
    );
    const gallery = galleryRows.map(r => ({
      ...r,
      url: `${baseUrl}/api/system/schools/${req.params.id}/gallery/${r.id}/image`,
    }));

    res.json({ ...rows[0], gallery });
  } catch (err) {
    console.error('GET /api/schools/:id error:', err);
    res.status(500).json({ success: false, message: 'Server error', details: err.message });
  }
});

// NOTE: application-form management (require/not + template upload) used to
// live here as school-admin self-service. It's now a system-admin-only
// control — see routes/systemSchoolMgmtRoutes.js (/application-form).

// ─── Public: download school application form template ────────────────────────
app.get('/api/schools/application-form/:schoolId', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT application_form_filename, application_form_originalname FROM schools WHERE id = $1 AND is_active = true',
      [req.params.schoolId]
    );
    if (!rows[0]?.application_form_filename)
      return res.status(404).json({ message: 'No application form available' });
    const { rows: fileRows } = await pool.query(
      'SELECT data, mimetype, original_name FROM document_files WHERE filename = $1',
      [rows[0].application_form_filename]
    );
    if (!fileRows.length)
      return res.status(404).json({ message: 'Form file not found' });
    res.setHeader('Content-Disposition', `attachment; filename="${rows[0].application_form_originalname || fileRows[0].original_name}"`);
    res.setHeader('Content-Type', fileRows[0].mimetype || 'application/pdf');
    res.send(fileRows[0].data);
  } catch (err) {
    console.error('GET /api/schools/application-form error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── Submit Application ───────────────────────────────────────────────────────
app.post('/api/applications', upload.array('documents', 10), async (req, res) => {
  const { nationalId, firstName, lastName, dateOfBirth, gender, email, phone, address, city, parentName, parentPhone, parentEmail, parentOccupation, relationship, grade, subject, previousSchool, achievements, whyAttend, emergencyContact, emergencyPhone } = req.body;
  let schools = req.body.schools;
  if (!nationalId) return res.status(400).json({ success: false, message: 'National ID is required' });
  if (['Grade 10', 'Grade 11', 'Grade 12'].includes(grade) && !subject)
    return res.status(400).json({ success: false, message: 'Subject stream is required for Grade 10–12' });
  if (typeof schools === 'string') {
    try { const p = JSON.parse(schools); schools = Array.isArray(p) ? p : [p]; } catch { schools = schools.split(',').map(s => s.trim()); }
  }
  // The form sends schoolIds (current app) and schools = names (older app
  // versions still cached by the service worker send only names).
  let schoolIds = req.body.schoolIds;
  if (typeof schoolIds === 'string') { try { schoolIds = JSON.parse(schoolIds); } catch { schoolIds = undefined; } }
  const useIds = Array.isArray(schoolIds) && schoolIds.length > 0;
  if (!useIds && (!Array.isArray(schools) || schools.length === 0))
    return res.status(400).json({ success: false, message: 'At least one school must be selected' });

  // Resolve the choice to school rows (applications are linked by school_id),
  // then re-check applications are actually open server-side — never trust the
  // client on this. Rejects the whole submission (not a partial one) so the
  // applicant can deselect the closed school(s) and resubmit knowingly,
  // rather than silently losing part of their application.
  let targetSchools;
  try {
    let unresolved;
    if (useIds) {
      const ids = [...new Set(schoolIds.map(Number).filter(Number.isInteger))];
      const { rows } = await pool.query(
        `SELECT id, name, ${APPLICATIONS_OPEN_SQL} AS open FROM schools WHERE id = ANY($1::int[]) AND is_active = true`,
        [ids]
      );
      targetSchools = rows;
      unresolved = ids.length !== rows.length || ids.length === 0;
    } else {
      const wanted = [...new Set(schools.map(s => String(s).trim().toLowerCase()))];
      const { rows } = await pool.query(
        `SELECT id, name, ${APPLICATIONS_OPEN_SQL} AS open FROM schools WHERE lower(btrim(name)) = ANY($1::text[]) AND is_active = true`,
        [wanted]
      );
      targetSchools = rows;
      // Every name must match exactly one school — a name shared by two
      // schools (possible on databases that predate unique names) is ambiguous.
      unresolved = rows.length !== wanted.length;
    }
    if (unresolved) {
      return res.status(400).json({
        success: false,
        message: 'One or more of the selected schools could not be found. Please refresh the page and choose again.',
      });
    }
    const closedRows = targetSchools.filter(s => !s.open);
    if (closedRows.length) {
      return res.status(400).json({
        success: false,
        message: `Applications are currently closed for: ${closedRows.map(r => r.name).join(', ')}. Please deselect ${closedRows.length > 1 ? 'these schools' : 'this school'} and try again.`,
      });
    }
  } catch (err) {
    console.error('POST /api/applications applyability check error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }

  const documents     = req.files || [];
  const documentTypes = req.body.documentTypes ? JSON.parse(req.body.documentTypes) : [];
  for (let i = 0; i < documents.length; i++) {
    const v = validateFile(documents[i], documentTypes[i] || 'additional');
    if (!v.valid) return res.status(400).json({ success: false, message: `File validation failed: ${v.error}` });
  }
  const DOC_NAMES = { id: 'SA ID Copy', parentId: 'Parent/Guardian ID Copy', removal: 'School Removal Letter', gradeResult: 'Previous Grade Result', gradeReport: 'Grade Report' };
  const baseRequired  = grade === 'Grade 8' ? ['id', 'parentId', 'gradeResult', 'gradeReport'] : ['id', 'parentId', 'removal', 'gradeResult', 'gradeReport'];
  // Generate stable filenames and build uploadedTypes
  const uploadedTypes = documents.map((file, i) => {
    const ext = path.extname(file.originalname).toLowerCase();
    return { type: documentTypes[i] || 'additional', filename: crypto.randomBytes(16).toString('hex') + ext, originalname: file.originalname, mimetype: file.mimetype };
  });
  const missing = baseRequired.filter(r => !uploadedTypes.some(u => u.type === r));
  if (missing.length > 0) {
    const names = missing.map(t => DOC_NAMES[t] || t);
    return res.status(400).json({ success: false, message: `Missing required documents: ${names.join(', ')}` });
  }
  const requiredDocuments = baseRequired;
  try {
    // Save file buffers to PostgreSQL
    for (let i = 0; i < documents.length; i++) {
      await pool.query(
        'INSERT INTO document_files (filename, original_name, mimetype, file_size, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (filename) DO NOTHING',
        [uploadedTypes[i].filename, documents[i].originalname, documents[i].mimetype, documents[i].size, documents[i].buffer]
      );
    }
    const insertedApps = [];
    for (const school of targetSchools) {
      // school_id is the real link; school (the name) is kept for display and
      // follows renames (see PATCH /api/system/schools/:schoolId).
      const { rows } = await pool.query(
        `INSERT INTO applications (national_id,first_name,last_name,date_of_birth,gender,email,phone,address,city,parent_name,parent_phone,parent_email,parent_occupation,relationship,school,grade,subject,previous_school,achievements,why_attend,emergency_contact,emergency_phone,documents,document_count,required_documents,status,comment,submitted_at,reference_code,school_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,'pending','',$26,$27,$28) RETURNING *`,
        [nationalId,firstName,lastName,dateOfBirth||null,gender,email,phone,address,city,parentName,parentPhone,parentEmail,parentOccupation,relationship,school.name,grade,subject||null,previousSchool,achievements,whyAttend,emergencyContact||null,emergencyPhone||null,JSON.stringify(uploadedTypes),documents.length,JSON.stringify(requiredDocuments),new Date().toISOString(),generateReferenceCode(),school.id]
      );
      insertedApps.push(toApp(rows[0]));
    }
    res.json({ success: true, applications: insertedApps });
  } catch (err) {
    console.error('POST /api/applications error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ─── Get Applications ─────────────────────────────────────────────────────────
app.get('/api/applications', requireSchoolAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM applications WHERE school_id = $1 ORDER BY submitted_at DESC', [req.admin.schoolId]);
    res.json(rows.map(toApp));
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// How applicants get back to their applications. Either:
//   • the reference code (random; shown on their dashboard and in every status
//     email), or
//   • their ID number TOGETHER WITH the email address on the application
//     (theirs or their parent's).
// An ID number alone is not enough. SA ID numbers aren't secret: they're on
// countless forms and start with the date of birth. Yet the full record holds
// the home address, parent contacts and documents list, and accept/edit used
// to trust the ID number alone.
// POST is what the app uses, so ID numbers and emails stay out of URLs and
// server logs; GET still works for reference-code links.
async function lookupApplicantApplications(req, res) {
  const src = (req.method === 'GET' ? req.query : req.body) || {};
  const referenceCode = String(src.referenceCode || src.applicationId || '').trim().toUpperCase();
  const nationalId    = String(src.nationalId || '').trim();
  const email         = String(src.email || '').trim().toLowerCase();
  try {
    if (referenceCode) {
      // The opaque reference_code, NOT the sequential id, which anyone could count through.
      const { rows } = await pool.query('SELECT * FROM applications WHERE reference_code = $1', [referenceCode]);
      return res.json(rows.map(toApp));
    }
    if (nationalId && email) {
      const { rows } = await pool.query(
        `SELECT * FROM applications
         WHERE national_id = $1 AND (lower(btrim(email)) = $2 OR lower(btrim(parent_email)) = $2)
         ORDER BY submitted_at DESC`,
        [nationalId, email]
      );
      return res.json(rows.map(toApp));
    }
    if (nationalId) {
      return res.status(400).json({
        success: false, code: 'EMAIL_REQUIRED',
        message: 'For your privacy, please also enter the email address you used on your application. If you can\'t see an email box, refresh the page.',
      });
    }
    res.status(400).json({ success: false, message: 'Enter your reference code, or your ID number and email address.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
}
app.get('/api/applicant-applications', lookupApplicantApplications);
app.post('/api/applicant-applications', lookupApplicantApplications);

const VERIFY_AGAIN = 'We couldn\'t verify this application. Please open it again from "Check Application" (refresh the page if you\'ve had it open for a while).';

app.patch('/api/applications/:id', requireSchoolAdmin, async (req, res) => {
  const { id } = req.params;
  const { status, comment } = req.body;
  if (!['approved', 'rejected', 'pending', 'accepted'].includes(status))
    return res.status(400).json({ success: false, message: 'Invalid status' });
  try {
    const { rows } = await pool.query(
      `UPDATE applications SET status=$1, comment=COALESCE($2,comment), updated_at=NOW()
       WHERE id=$3 AND school_id=$4 RETURNING *`,
      [status, comment ?? null, id, req.admin.schoolId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Application not found' });
    await logAudit(pool, { actor: req.admin.username, actorRole: 'school_admin', action: `${status.toUpperCase()}_APPLICATION`, target: `${rows[0].first_name} ${rows[0].last_name}`, school: rows[0].school, schoolId: req.admin.schoolId });
    // Waited for (at most 10 s) so the admin is told if the applicant wasn't
    // emailed. The status change is already saved either way.
    const emailResult = await sendStatusEmail(rows[0].email, rows[0].first_name, rows[0].school, status, rows[0].reference_code);
    res.json({ success: true, application: toApp(rows[0]), email: emailResult });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Accepting an offer needs the application's reference code (which the
// dashboard has), not the ID number, which anyone who knows the applicant may have.
app.patch('/api/applications/:id/accept', async (req, res) => {
  const { id } = req.params;
  const referenceCode = String(req.body?.referenceCode || '').trim().toUpperCase();
  if (!referenceCode) return res.status(400).json({ success: false, message: VERIFY_AGAIN });
  try {
    const { rows } = await pool.query(
      `UPDATE applications SET status='accepted', comment='Offer accepted by applicant', updated_at=NOW()
       WHERE id=$1 AND reference_code=$2 AND status='approved' RETURNING *`,
      [id, referenceCode]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Application not found, already accepted, or not approved yet' });
    // Not waited for: the applicant is looking at the confirmation on screen,
    // so the email is a copy. Failures are logged and counted in monitoring.
    sendStatusEmail(rows[0].email, rows[0].first_name, rows[0].school, 'accepted', rows[0].reference_code);
    res.json({ success: true, application: toApp(rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.put('/api/applications/:id', upload.array('documents', 10), async (req, res) => {
  const { id } = req.params;
  const { nationalId, firstName, lastName, dateOfBirth, gender, email, phone, address, city, parentName, parentPhone, parentEmail, parentOccupation, relationship, grade, subject, previousSchool, achievements, whyAttend, emergencyContact, emergencyPhone } = req.body;
  if (!nationalId || !firstName || !lastName || !email || !phone)
    return res.status(400).json({ success: false, message: 'Required fields are missing' });
  if (['Grade 10', 'Grade 11', 'Grade 12'].includes(grade) && !subject)
    return res.status(400).json({ success: false, message: 'Subject stream is required for Grade 10–12' });
  try {
    const existing = await pool.query('SELECT * FROM applications WHERE id = $1', [id]);
    if (!existing.rows.length) return res.status(404).json({ success: false, message: 'Application not found' });
    // Editing needs the reference code too, for the same reason as accepting (see above).
    const referenceCode = String(req.body.referenceCode || '').trim().toUpperCase();
    if (!referenceCode || existing.rows[0].reference_code !== referenceCode)
      return res.status(403).json({ success: false, message: VERIFY_AGAIN });
    if (existing.rows[0].national_id !== nationalId)
      return res.status(403).json({ success: false, message: 'National ID does not match this application' });
    if (!['pending', 'rejected'].includes(existing.rows[0].status))
      return res.status(403).json({ success: false, message: 'Only pending or rejected applications can be edited' });
    const newFiles      = req.files || [];
    const documentTypes = req.body.documentTypes ? JSON.parse(req.body.documentTypes) : [];
    for (let i = 0; i < newFiles.length; i++) {
      const v = validateFile(newFiles[i], documentTypes[i] || 'additional');
      if (!v.valid) return res.status(400).json({ success: false, message: `File validation failed: ${v.error}` });
    }
    const DOC_NAMES_PUT    = { id: 'SA ID Copy', parentId: 'Parent/Guardian ID Copy', removal: 'School Removal Letter', gradeResult: 'Previous Grade Result', gradeReport: 'Grade Report' };
    const requiredDocuments = grade === 'Grade 8' ? ['id', 'parentId', 'gradeResult', 'gradeReport'] : ['id', 'parentId', 'removal', 'gradeResult', 'gradeReport'];
    const newUploaded = newFiles.map((file, i) => {
      const ext = path.extname(file.originalname).toLowerCase();
      return { type: documentTypes[i] || 'additional', filename: crypto.randomBytes(16).toString('hex') + ext, originalname: file.originalname, mimetype: file.mimetype };
    });
    // Save new file buffers to PostgreSQL
    for (let i = 0; i < newFiles.length; i++) {
      await pool.query(
        'INSERT INTO document_files (filename, original_name, mimetype, file_size, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (filename) DO NOTHING',
        [newUploaded[i].filename, newFiles[i].originalname, newFiles[i].mimetype, newFiles[i].size, newFiles[i].buffer]
      );
    }
    const existingDocs = Array.isArray(existing.rows[0].documents) ? existing.rows[0].documents : JSON.parse(existing.rows[0].documents || '[]');
    const allDocuments = [...existingDocs, ...newUploaded];
    const missing      = requiredDocuments.filter(r => !allDocuments.some(u => u.type === r));
    if (missing.length > 0) {
      const names = missing.map(t => DOC_NAMES_PUT[t] || t);
      return res.status(400).json({ success: false, message: `Missing required documents: ${names.join(', ')}` });
    }
    const { rows } = await pool.query(
      `UPDATE applications SET national_id=$1,first_name=$2,last_name=$3,date_of_birth=$4,gender=$5,email=$6,phone=$7,address=$8,city=$9,parent_name=$10,parent_phone=$11,parent_email=$12,parent_occupation=$13,relationship=$14,grade=$15,subject=$16,previous_school=$17,achievements=$18,why_attend=$19,emergency_contact=$20,emergency_phone=$21,documents=$22,document_count=$23,required_documents=$24,status='pending',comment='',updated_at=NOW() WHERE id=$25 RETURNING *`,
      [nationalId,firstName,lastName,dateOfBirth||null,gender,email,phone,address,city,parentName,parentPhone,parentEmail,parentOccupation,relationship,grade,subject||null,previousSchool,achievements,whyAttend,emergencyContact||null,emergencyPhone||null,JSON.stringify(allDocuments),allDocuments.length,JSON.stringify(requiredDocuments),id]
    );
    res.json({ success: true, application: toApp(rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ─── Delete Applications ──────────────────────────────────────────────────────
app.delete('/api/applications', requireSchoolAdmin, async (req, res) => {
  const { ids } = req.body;
  try {
    let result;
    if (ids === 'all') {
      result = await pool.query('DELETE FROM applications WHERE school_id = $1', [req.admin.schoolId]);
    } else if (Array.isArray(ids) && ids.length > 0) {
      result = await pool.query(
        'DELETE FROM applications WHERE id = ANY($1::int[]) AND school_id = $2',
        [ids, req.admin.schoolId]
      );
    } else {
      return res.status(400).json({ success: false, message: 'No IDs provided' });
    }
    res.json({ success: true, deleted: result.rowCount });
  } catch (err) {
    console.error('DELETE /api/applications error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.delete('/api/applications/:id', requireSchoolAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id FROM applications WHERE id = $1 AND school_id = $2',
      [req.params.id, req.admin.schoolId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Application not found' });
    await pool.query('DELETE FROM applications WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/applications/:id error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/document-stats', requireSchoolAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM applications WHERE school_id = $1', [req.admin.schoolId]);
    const stats = { totalApplications: rows.length, applicationsWithDocuments: rows.filter(a => a.documents?.length > 0).length, averageDocumentsPerApp: 0, documentTypeBreakdown: { id: 0, removal: 0, gradeResult: 0, gradeReport: 0, additional: 0 }, gradeBreakdown: {} };
    let totalDocs = 0;
    rows.forEach(a => {
      const docs = Array.isArray(a.documents) ? a.documents : [];
      totalDocs += docs.length;
      docs.forEach(d => { if (d.type) stats.documentTypeBreakdown[d.type] = (stats.documentTypeBreakdown[d.type] || 0) + 1; });
      if (a.grade) stats.gradeBreakdown[a.grade] = (stats.gradeBreakdown[a.grade] || 0) + 1;
    });
    stats.averageDocumentsPerApp = rows.length > 0 ? (totalDocs / rows.length).toFixed(1) : 0;
    res.json(stats);
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/students', requireSchoolAdmin, async (req, res) => {
  try {
    let query    = 'SELECT * FROM applications WHERE school_id = $1 AND status = $2';
    const params = [req.admin.schoolId, 'accepted'];
    if (req.query.recent) query += " AND submitted_at >= NOW() - INTERVAL '7 days'";
    query += ' ORDER BY submitted_at DESC';
    const { rows } = await pool.query(query, params);
    res.json(rows.map(toApp));
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});
// Schema is managed by node-pg-migrate — see migrations/ and migrate.js.
// ensureTables() used to live here as a hand-rolled CREATE TABLE / ALTER
// TABLE block; migrations/1787047445173_baseline-schema.js is a straight
// port of its final state, and all schema changes from now on are new
// migration files, not edits to this comment.

// ─── Global error handler — must be registered after all routes ─────────────
// Catches anything passed to next(err) or thrown in middleware and logs it to
// system_errors so /api/system/health has a real signal to report on. Routes
// that already catch their own errors and return a 4xx/5xx never reach this.
app.use((err, req, res, next) => {
  console.error('[unhandled error]', err);
  metrics.recordUnhandledError();
  pool.query(
    'INSERT INTO system_errors (method, path, message, stack) VALUES ($1,$2,$3,$4)',
    [req.method, req.originalUrl, err.message, err.stack]
  ).catch(() => {});
  if (res.headersSent) return next(err);
  res.status(500).json({ message: 'Server error' });
});

// Listen immediately — Render needs fast response. Requests are held off
// by the readiness gate above until the migrations below resolve.
app.listen(PORT, '0.0.0.0', () => console.log(`Backend running on http://localhost:${PORT}`));

// Say so loudly at startup if emails can't go out (shows in Render's logs).
const emailWarning = email.emailSetupWarning();
if (emailWarning) console.warn(`⚠️  ${emailWarning}`);

metrics.trackPool(pool);
metrics.startSampler();

// Run pending migrations after — non-blocking for the port bind, but the app
// won't serve real traffic until this finishes (or logs why it never will).
runMigrations()
  .then(() => {
    dbReady = true;
    metrics.markDbReady();
    console.log('✅ Migrations applied — accepting traffic');
  })
  .catch(err => {
    console.error('❌ Migration failed — requests will keep 503ing until this is resolved:', err);
  });