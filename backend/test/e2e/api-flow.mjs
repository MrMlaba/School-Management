// End-to-end API walk-through of every role, in the order things happen in
// real life: a school is onboarded, an applicant applies, the school reviews,
// accepts and enrols them, a teacher teaches, the student learns, the parent
// follows along, and the platform team supports the school. Plus the checks
// that each role can only see what it should.
//
// Run through run.mjs, which starts a backend against a throwaway database.

const IP = { sys: '10.0.0.1', applicant: '10.0.0.2', admin: '10.0.0.3', teacher: '10.0.0.4',
  student: '10.0.0.5', parent: '10.0.0.6', admin2: '10.0.0.7', other: '10.0.0.8', student2: '10.0.0.9' };

// Tiny but valid-looking files.
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const pdfBlob = () => new Blob([PDF], { type: 'application/pdf' });
const pngBlob = () => new Blob([PNG], { type: 'image/png' });

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };

export const SYSTEM_ADMIN = { username: 'e2e_root', password: 'E2e-SysAdmin-Pass1' };

/**
 * @param {object} o
 * @param {string} o.base      backend URL, e.g. http://127.0.0.1:5071
 * @param {Buffer} o.textPdf   a PDF containing real text (for learning materials)
 * @param {boolean} o.aiEnabled whether GROQ/GEMINI keys are configured
 */
export async function runApiFlow({ base, textPdf, aiEnabled, log = console.log }) {
  const results = [];
  const ctx = {};
  let phase = '';
  const today = new Date();
  const weekday = today.toLocaleDateString('en-US', { weekday: 'long' });
  const schoolDay = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].includes(weekday) ? weekday : 'Monday';
  const isSchoolDay = schoolDay === weekday;

  const section = (name) => { phase = name; log(`\n=== ${name}`); };

  // Each persona gets its own client IP (X-Forwarded-For; the app trusts one
  // proxy hop) so the per-IP rate limits behave as they would for real users.
  async function api(method, path, { token, body, form, ip = '10.9.9.9' } = {}) {
    const headers = { 'X-Forwarded-For': ip };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const t0 = Date.now();
    const res = await fetch(base + path, { method, headers, body: payload });
    const ms = Date.now() - t0;
    const ct = res.headers.get('content-type') || '';
    let data;
    if (ct.includes('json')) data = await res.json().catch(() => null);
    else {
      const buf = Buffer.from(await res.arrayBuffer());
      data = { __bytes: buf.length, __ct: ct, __head: buf.subarray(0, 5).toString('latin1') };
    }
    return { status: res.status, data, ms };
  }

  // known: a documented, not-yet-fixed issue — its failure doesn't fail the run,
  // and if it starts passing you're told so the flag can be removed.
  async function step(name, fn, { known, skip } = {}) {
    if (skip) {
      results.push({ phase, name, status: 'skipped', note: skip });
      log(`  SKIP  ${name} — ${skip}`);
      return;
    }
    try {
      const note = await fn();
      if (known) {
        results.push({ phase, name, status: 'unexpected-pass', note: `now passes — "${known}" looks fixed; remove its known flag` });
        log(`  PASS* ${name} — now passes; "${known}" looks fixed, remove the known flag`);
      } else {
        results.push({ phase, name, status: 'pass', note: note ?? '' });
        log(`  PASS  ${name}${note ? ` — ${note}` : ''}`);
      }
    } catch (e) {
      if (known) {
        results.push({ phase, name, status: 'known', note: `${known} (${e.message.slice(0, 160)})` });
        log(`  KNOWN ${name} — ${known}`);
      } else {
        results.push({ phase, name, status: 'fail', note: e.message });
        log(`  FAIL  ${name} — ${e.message}`);
      }
    }
  }

  function expect(r, status, what = '') {
    const ok = Array.isArray(status) ? status.includes(r.status) : r.status === status;
    if (!ok) throw new Error(`${what}expected ${status}, got ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    return r.data;
  }
  function assert(cond, msg) { if (!cond) throw new Error(msg); }

  // How the current apply form submits (names + ids). Pass namesOnly to mimic
  // an older app version still cached by the service worker.
  function applicationForm({ nationalId, firstName, lastName, grade, subject, school, docs, parentPhone, email, namesOnly = false }) {
    const fd = new FormData();
    const fields = {
      nationalId, firstName, lastName, dateOfBirth: '2012-03-14', gender: 'Female', email,
      phone: '0710000001', address: '12 Test Street', city: 'Durban', parentName: 'Thandi Testparent',
      parentPhone, parentEmail: 'parent.e2e@example.com', parentOccupation: 'Nurse', relationship: 'Mother',
      grade, subject: subject || '', previousSchool: 'Old Primary', achievements: 'Maths olympiad',
      whyAttend: 'Strong science programme', emergencyContact: 'Uncle Test', emergencyPhone: '0710000009',
    };
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    fd.append('schools', JSON.stringify([school.name]));
    if (!namesOnly && school.id) fd.append('schoolIds', JSON.stringify([school.id]));
    for (const d of docs) fd.append('documents', d === 'gradeReport' ? pngBlob() : pdfBlob(), d === 'gradeReport' ? `${d}.png` : `${d}.pdf`);
    fd.append('documentTypes', JSON.stringify(docs));
    return fd;
  }
  const ALL8 = ['id', 'parentId', 'gradeResult', 'gradeReport'];
  const ALL10 = ['id', 'parentId', 'removal', 'gradeResult', 'gradeReport'];
  const high = () => ({ id: ctx.schoolId, name: ctx.schoolName });
  const other = () => ({ id: ctx.school2Id, name: 'E2E Other College' });

  // ══════════════════════════════════════════════════════════════════════════
  section('0. Platform');
  await step('Backend is up and migrations finished', async () => {
    const r = await api('GET', '/api/schools'); expect(r, 200); assert(Array.isArray(r.data), 'not an array');
  });
  await step('/metrics refuses anonymous callers', async () => { expect(await api('GET', '/metrics'), 401); });
  await step('Unknown API route returns 404', async () => { expect(await api('GET', '/api/does-not-exist'), 404); });

  // ══════════════════════════════════════════════════════════════════════════
  section('1. System admin — onboard a school');
  await step('Wrong password is rejected', async () => {
    expect(await api('POST', '/api/system/login', { ip: IP.sys, body: { username: SYSTEM_ADMIN.username, password: 'nope' } }), 401);
  });
  await step('System admin signs in', async () => {
    const d = expect(await api('POST', '/api/system/login', { ip: IP.sys, body: SYSTEM_ADMIN }), 200);
    assert(d.token, 'no token'); ctx.sys = d.token;
  });
  await step('Create school "E2E High School" with picture and logo', async () => {
    const d = expect(await api('POST', '/api/system/schools', { token: ctx.sys, ip: IP.sys, body: {
      name: 'E2E High School', location: 'Durban', phone: '0310000000', email: 'office@e2e-high.example',
      principal: 'Dr Test', about: 'Test school', programs: ['Robotics'], sports: ['Soccer'],
      imageBase64: 'data:image/png;base64,' + PNG.toString('base64'),
      logoBase64: 'data:image/png;base64,' + PNG.toString('base64'),
    } }), 201);
    ctx.schoolId = d.school.id; ctx.schoolName = d.school.name;
    assert(d.school.image_id && d.school.logo_id, 'image/logo not stored');
  });
  await step('Create a second school (for isolation tests)', async () => {
    const d = expect(await api('POST', '/api/system/schools', { token: ctx.sys, ip: IP.sys, body: { name: 'E2E Other College', location: 'Cape Town' } }), 201);
    ctx.school2Id = d.school.id;
  });
  await step('Duplicate school name is refused (409)', async () => {
    expect(await api('POST', '/api/system/schools', { token: ctx.sys, ip: IP.sys, body: { name: 'E2E High School', location: 'X' } }), 409);
  });
  await step('Duplicate name with different case/spaces is refused (409)', async () => {
    expect(await api('POST', '/api/system/schools', { token: ctx.sys, ip: IP.sys, body: { name: '  e2e high SCHOOL ', location: 'X' } }), 409);
  });
  await step('Renaming a school to another school\'s name is refused (409)', async () => {
    expect(await api('PATCH', `/api/system/schools/${ctx.school2Id}`, { token: ctx.sys, ip: IP.sys, body: { name: 'E2E High School' } }), 409);
  });
  await step('A new school starts closed to applications', async () => {
    const d = expect(await api('GET', '/api/schools'), 200);
    const s = d.find(x => x.id === ctx.schoolId);
    assert(s?.applications_open === false, `applications_open=${s?.applications_open}`);
  });
  await step('Ticking "Accepting Applications" when creating a school is saved', async () => {
    const s = expect(await api('POST', '/api/system/schools', { token: ctx.sys, ip: IP.sys, body: {
      name: 'E2E Open Academy', location: 'Pietermaritzburg',
      applicationsEnabled: true, applicationOpenFrom: addDays(-1), applicationOpenUntil: addDays(60) } }), 201).school;
    assert(s.applications_enabled === true, `applications_enabled=${s.applications_enabled}`);
    assert(s.application_open_until && iso(new Date(s.application_open_until)) <= addDays(60), `window not saved: ${s.application_open_until}`);
  });
  await step('Set the application window for E2E High School', async () => {
    const d = expect(await api('PATCH', `/api/system/schools/${ctx.schoolId}`, { token: ctx.sys, ip: IP.sys, body: {
      applicationsEnabled: true, applicationOpenFrom: addDays(-7), applicationOpenUntil: addDays(30) } }), 200);
    assert(d.school.applications_enabled === true, 'flag not saved');
  });
  await step('Switch applications OFF for E2E Other College', async () => {
    expect(await api('PATCH', `/api/system/schools/${ctx.school2Id}`, { token: ctx.sys, ip: IP.sys, body: { applicationsEnabled: false } }), 200);
  });
  await step('Create school admin accounts', async () => {
    expect(await api('POST', '/api/system/admins', { token: ctx.sys, ip: IP.sys, body: {
      name: 'Pat Principal', username: 'e2e_admin', password: 'TempPass123', schoolId: ctx.schoolId } }), 201);
    expect(await api('POST', '/api/system/admins', { token: ctx.sys, ip: IP.sys, body: {
      name: 'Other Admin', username: 'e2e_admin2', password: 'TempPass456', schoolId: ctx.school2Id } }), 201);
  });
  await step('Duplicate admin username refused (409)', async () => {
    expect(await api('POST', '/api/system/admins', { token: ctx.sys, ip: IP.sys, body: {
      name: 'Dup', username: 'e2e_admin', password: 'x12345678', schoolId: ctx.schoolId } }), 409);
  });
  for (const [label, path] of [
    ['Schools list', '/api/system/schools'], ['Platform stats', '/api/system/stats'], ['Overview', '/api/system/overview'],
    ['Health', '/api/system/health'], ['Monitoring', '/api/system/monitoring'], ['Audit log', '/api/system/logs'],
    ['Admins list', '/api/system/admins'], ['IT team list', '/api/system/team'], ['Error log', '/api/system/errors'],
    ['School admins of school', `/api/system/schools/${ctx.schoolId}/admins`], ['School gallery', `/api/system/schools/${ctx.schoolId}/gallery`],
  ]) {
    await step(`System: ${label} loads`, async () => { expect(await api('GET', path, { token: ctx.sys, ip: IP.sys }), 200); });
  }
  await step('Public: school picture and logo are served', async () => {
    expect(await api('GET', `/api/system/schools/${ctx.schoolId}/image`), 200);
    expect(await api('GET', `/api/system/schools/${ctx.schoolId}/logo`), 200);
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('2. Applicant — find a school and apply');
  await step('Homepage lists the school as open', async () => {
    const r = await api('GET', '/api/schools', { ip: IP.applicant }); expect(r, 200);
    const s = r.data.find(x => x.id === ctx.schoolId); assert(s?.applications_open === true, `applications_open=${s?.applications_open}`);
  });
  await step('School profile page loads', async () => {
    const d = expect(await api('GET', `/api/schools/${ctx.schoolId}`, { ip: IP.applicant }), 200);
    assert(d.logo && d.image, 'logo/image URL missing');
  });
  await step('Missing required documents is rejected with a clear message', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant', grade: 'Grade 8',
      school: high(), docs: ['id'], parentPhone: '0820000001', email: 'nomsa.e2e@example.com' });
    return expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 400).message;
  });
  await step('Wrong file type is rejected', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant', grade: 'Grade 8',
      school: high(), docs: [], parentPhone: '0820000001', email: 'x@example.com' });
    fd.append('documents', new Blob(['MZ'], { type: 'application/x-msdownload' }), 'virus.exe');
    fd.set('documentTypes', JSON.stringify(['id']));
    expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 400);
  });
  await step('Applying to a school that switched applications off is rejected', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant', grade: 'Grade 8',
      school: other(), docs: ALL8, parentPhone: '0820000001', email: 'x@example.com' });
    return expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 400).message;
  });
  await step('Applying after a school\'s window ended is rejected', async () => {
    expect(await api('PATCH', `/api/system/schools/${ctx.school2Id}`, { token: ctx.sys, ip: IP.sys, body: {
      applicationsEnabled: true, applicationOpenFrom: addDays(-30), applicationOpenUntil: addDays(-1) } }), 200);
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant', grade: 'Grade 8',
      school: other(), docs: ALL8, parentPhone: '0820000001', email: 'x@example.com' });
    expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 400);
  });
  await step('Applying to a school that doesn\'t exist is rejected', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant', grade: 'Grade 8',
      school: { id: 999999, name: 'Nowhere High' }, docs: ALL8, parentPhone: '0820000001', email: 'x@example.com' });
    expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 400);
  });
  await step('Grade 10 without a subject stream is rejected', async () => {
    const fd = applicationForm({ nationalId: '1003140000082', firstName: 'Sipho', lastName: 'Applicant', grade: 'Grade 10',
      school: high(), docs: ALL10, parentPhone: '0820000002', email: 'x@example.com' });
    expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 400);
  });
  await step('Grade 8 applicant submits a complete application', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant', grade: 'Grade 8',
      school: high(), docs: ALL8, parentPhone: '0820000001', email: 'nomsa.e2e@example.com' });
    const a = expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 200).applications[0];
    ctx.app1 = a; return `ref ${a.referenceCode}, status ${a.status}`;
  });
  await step('Grade 10 Physics applicant submits (sibling — same parent phone)', async () => {
    const fd = applicationForm({ nationalId: '1003140000082', firstName: 'Sipho', lastName: 'Applicant', grade: 'Grade 10', subject: 'Physics',
      school: high(), docs: ALL10, parentPhone: '0820000001', email: 'sipho.e2e@example.com' });
    ctx.app2 = expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 200).applications[0];
  });
  await step('An older app version (sends school names only) can still apply', async () => {
    const fd = applicationForm({ nationalId: '1105050000083', firstName: 'Reject', lastName: 'Me', grade: 'Grade 8',
      school: high(), docs: ALL8, parentPhone: '0820000003', email: 'reject.e2e@example.com', namesOnly: true });
    ctx.app3 = expect(await api('POST', '/api/applications', { form: fd, ip: IP.applicant }), 200).applications[0];
  });
  await step('Applicant checks status by reference code', async () => {
    const d = expect(await api('GET', `/api/applicant-applications?applicationId=${ctx.app1.referenceCode}`, { ip: IP.applicant }), 200);
    assert(d.length === 1 && d[0].status === 'pending', JSON.stringify(d).slice(0, 200));
  });
  await step('An ID number alone no longer opens the application', async () => {
    const r = await api('GET', '/api/applicant-applications?nationalId=1203140000081', { ip: IP.applicant });
    expect(r, 400); assert(r.data.code === 'EMAIL_REQUIRED', JSON.stringify(r.data));
  });
  await step('Applicant checks status with ID number + email (any case, extra spaces)', async () => {
    const d = expect(await api('POST', '/api/applicant-applications', { ip: IP.applicant, body: { nationalId: '1203140000081', email: '  Nomsa.E2E@example.com ' } }), 200);
    assert(d.length === 1 && d[0].referenceCode === ctx.app1.referenceCode, `got ${d.length}`);
  });
  await step("The parent's email works too", async () => {
    const d = expect(await api('POST', '/api/applicant-applications', { ip: IP.applicant, body: { nationalId: '1203140000081', email: 'parent.e2e@example.com' } }), 200);
    assert(d.length === 1, `got ${d.length}`);
  });
  await step('ID number with the wrong email finds nothing', async () => {
    const d = expect(await api('POST', '/api/applicant-applications', { ip: IP.other, body: { nationalId: '1203140000081', email: 'nosy@example.com' } }), 200);
    assert(d.length === 0, `leaked ${d.length}`);
  });
  await step('Guessing a sequential application id does not work', async () => {
    const d = expect(await api('GET', `/api/applicant-applications?applicationId=${ctx.app1.id}`, { ip: IP.applicant }), 200);
    assert(d.length === 0, 'sequential id leaked a record');
  });
  await step('Applicant edits their pending application (with its reference code)', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Nomsa', lastName: 'Applicant-Edited', grade: 'Grade 8',
      school: high(), docs: [], parentPhone: '0820000001', email: 'nomsa.e2e@example.com' });
    fd.append('referenceCode', ctx.app1.referenceCode);
    const d = expect(await api('PUT', `/api/applications/${ctx.app1.id}`, { form: fd, ip: IP.applicant }), 200);
    assert(d.application.lastName === 'Applicant-Edited', 'edit not saved');
  });
  await step('Knowing the ID number is not enough to edit it', async () => {
    const fd = applicationForm({ nationalId: '1203140000081', firstName: 'Hacker', lastName: 'X', grade: 'Grade 8',
      school: high(), docs: [], parentPhone: '0', email: 'h@example.com' });
    expect(await api('PUT', `/api/applications/${ctx.app1.id}`, { form: fd, ip: IP.other }), 403);
    fd.append('referenceCode', 'ABCDEF123456');
    expect(await api('PUT', `/api/applications/${ctx.app1.id}`, { form: fd, ip: IP.other }), 403);
  });
  await step('The wrong national ID cannot edit it, even with the reference code', async () => {
    const fd = applicationForm({ nationalId: '9999999999999', firstName: 'Hacker', lastName: 'X', grade: 'Grade 8',
      school: high(), docs: [], parentPhone: '0', email: 'h@example.com' });
    fd.append('referenceCode', ctx.app1.referenceCode);
    expect(await api('PUT', `/api/applications/${ctx.app1.id}`, { form: fd, ip: IP.other }), 403);
  });
  await step('Applicant cannot accept an offer before approval', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app1.id}/accept`, { ip: IP.applicant, body: { referenceCode: ctx.app1.referenceCode } }), 404);
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('3. School admin — first sign-in and review applications');
  await step('School admin signs in with temporary password', async () => {
    const d = expect(await api('POST', '/api/admin-login', { ip: IP.admin, body: { username: 'e2e_admin', password: 'TempPass123' } }), 200);
    ctx.admin = d.token; assert(d.tempPasswordFlag === true, `tempPasswordFlag=${d.tempPasswordFlag}`);
  });
  await step('School admin changes the temporary password', async () => {
    expect(await api('POST', '/api/admin/change-password', { token: ctx.admin, ip: IP.admin, body: { currentPassword: 'TempPass123', newPassword: 'NewAdminPass99' } }), 200);
    const d = expect(await api('POST', '/api/admin-login', { ip: IP.admin, body: { username: 'e2e_admin', password: 'NewAdminPass99' } }), 200);
    ctx.admin = d.token; ctx.adminCreds = { username: 'e2e_admin', password: 'NewAdminPass99' };
    assert(d.tempPasswordFlag === false, `tempPasswordFlag still ${d.tempPasswordFlag}`);
  });
  await step('Second school admin signs in', async () => {
    ctx.admin2 = expect(await api('POST', '/api/admin-login', { ip: IP.admin2, body: { username: 'e2e_admin2', password: 'TempPass456' } }), 200).token;
  });
  await step('Admin sees the 3 applications', async () => {
    const d = expect(await api('GET', '/api/applications', { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.length === 3, `got ${d.length}`); ctx.docFile = d.find(a => a.id === ctx.app1.id).documents[0].filename;
  });
  await step('Admin opens an uploaded document', async () => {
    const d = expect(await api('GET', `/api/documents/${ctx.docFile}`, { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.__head === '%PDF-', `not a PDF: ${d.__head}`);
  });
  await step('Other school admin cannot see these applications', async () => {
    const d = expect(await api('GET', '/api/applications', { token: ctx.admin2, ip: IP.admin2 }), 200);
    assert(d.length === 0, `leaked ${d.length}`);
  });
  await step("Other school admin cannot open this school's documents", async () => {
    expect(await api('GET', `/api/documents/${ctx.docFile}`, { token: ctx.admin2, ip: IP.admin2 }), 403);
  });
  await step('Other school admin cannot approve this application', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app1.id}`, { token: ctx.admin2, ip: IP.admin2, body: { status: 'approved' } }), 404);
  });
  await step('Document stats load', async () => { expect(await api('GET', '/api/document-stats', { token: ctx.admin, ip: IP.admin }), 200); });
  await step('Approve applications 1 and 2 (status emails are attempted)', async () => {
    const d = expect(await api('PATCH', `/api/applications/${ctx.app1.id}`, { token: ctx.admin, ip: IP.admin, body: { status: 'approved', comment: 'Welcome!' } }), 200);
    expect(await api('PATCH', `/api/applications/${ctx.app2.id}`, { token: ctx.admin, ip: IP.admin, body: { status: 'approved' } }), 200);
    // The test server's Gmail credentials are fake, so the email fails, and the admin is told why.
    assert(d.email && d.email.sent === false, `email result missing: ${JSON.stringify(d.email)}`);
    assert(typeof d.email.error === 'string' && d.email.error.length > 0, 'no reason given');
    assert(!d.email.error.includes('@'), `raw Resend message (may hold an address) reached the admin: ${d.email.error}`);
    return `admin told: "${d.email.error}"`;
  });
  await step('Reject application 3', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app3.id}`, { token: ctx.admin, ip: IP.admin, body: { status: 'rejected', comment: 'Grade full' } }), 200);
  });
  await step('Invalid status value is refused', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app3.id}`, { token: ctx.admin, ip: IP.admin, body: { status: 'enrolled' } }), 400);
  });

  section('4. Applicant — accept the offer');
  await step('Applicant sees "approved"', async () => {
    const d = expect(await api('GET', `/api/applicant-applications?applicationId=${ctx.app1.referenceCode}`, { ip: IP.applicant }), 200);
    assert(d[0].status === 'approved', d[0].status);
  });
  await step('Knowing the ID number is not enough to accept the offer', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app1.id}/accept`, { ip: IP.other, body: { nationalId: '1203140000081' } }), 400);
  });
  await step('A wrong reference code cannot accept the offer', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app1.id}/accept`, { ip: IP.other, body: { referenceCode: ctx.app2.referenceCode } }), 404);
  });
  await step('Both approved applicants accept (with their reference codes)', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app1.id}/accept`, { ip: IP.applicant, body: { referenceCode: ctx.app1.referenceCode } }), 200);
    expect(await api('PATCH', `/api/applications/${ctx.app2.id}/accept`, { ip: IP.applicant, body: { referenceCode: ctx.app2.referenceCode.toLowerCase() } }), 200);
  });
  await step('Rejected applicant cannot accept', async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app3.id}/accept`, { ip: IP.applicant, body: { referenceCode: ctx.app3.referenceCode } }), 404);
  });
  await step('Rejected applicant can edit and resubmit', async () => {
    const fd = applicationForm({ nationalId: '1105050000083', firstName: 'Reject', lastName: 'Me', grade: 'Grade 8',
      school: high(), docs: [], parentPhone: '0820000003', email: 'reject.e2e@example.com' });
    fd.append('referenceCode', ctx.app3.referenceCode);
    const d = expect(await api('PUT', `/api/applications/${ctx.app3.id}`, { form: fd, ip: IP.applicant }), 200);
    assert(d.application.status === 'pending', d.application.status);
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('5. School admin — academic setup');
  await step('Create academic year', async () => {
    ctx.yearId = expect(await api('POST', '/api/setup/academic-years', { token: ctx.admin, ip: IP.admin, body: { year: today.getFullYear() } }), 201).id;
  });
  await step('Create the current term (covers today)', async () => {
    ctx.termId = expect(await api('POST', '/api/setup/terms', { token: ctx.admin, ip: IP.admin, body: {
      academicYearId: ctx.yearId, termNumber: 4, startDate: addDays(-40), endDate: addDays(30) } }), 201).id;
    expect(await api('PATCH', `/api/setup/terms/${ctx.termId}/set-current`, { token: ctx.admin, ip: IP.admin }), 200);
  });
  await step('Term ending before it starts is refused', async () => {
    expect(await api('POST', '/api/setup/terms', { token: ctx.admin, ip: IP.admin, body: {
      academicYearId: ctx.yearId, termNumber: 3, startDate: addDays(10), endDate: addDays(1) } }), 400);
  });
  await step('Set up the bell schedule (periods)', async () => {
    const d = expect(await api('PUT', '/api/setup/periods', { token: ctx.admin, ip: IP.admin, body: { periods: [
      { periodNumber: 1, name: 'Period 1', timeStart: '08:00', timeEnd: '08:45' },
      { periodNumber: 2, name: 'Period 2', timeStart: '08:45', timeEnd: '09:30' },
      { periodNumber: 3, name: 'Break', timeStart: '09:30', timeEnd: '10:00', isBreak: true },
    ] } }), 200);
    ctx.period1 = d.find(p => p.period_number === 1).id; ctx.period2 = d.find(p => p.period_number === 2).id;
  });
  await step('National subject catalogue for Grade 8 and Grade 10 Physics', async () => {
    const g8 = expect(await api('GET', '/api/setup/national-subjects?grade=8', { token: ctx.admin, ip: IP.admin }), 200);
    const g10 = expect(await api('GET', '/api/setup/national-subjects?grade=10&stream=Physics', { token: ctx.admin, ip: IP.admin }), 200);
    ctx.nsMath8 = g8.find(s => /math/i.test(s.name)) || g8[0];
    ctx.nsPhys10 = g10.find(s => /physical/i.test(s.name)) || g10[0];
    assert(ctx.nsMath8 && ctx.nsPhys10, 'catalogue empty');
    return `${ctx.nsMath8.name}, ${ctx.nsPhys10.name}`;
  });
  await step('Add school subjects', async () => {
    const d = expect(await api('POST', '/api/setup/subjects', { token: ctx.admin, ip: IP.admin, body: [
      { academicYearId: ctx.yearId, nationalSubjectId: ctx.nsMath8.id, grade: 8 },
      { academicYearId: ctx.yearId, nationalSubjectId: ctx.nsPhys10.id, grade: 10, stream: 'Physics' },
    ] }), 201);
    ctx.subj8 = d[0].id; ctx.subj10 = d[1].id;
  });
  await step('Create classes 8A and 10A Physics', async () => {
    const d = expect(await api('POST', '/api/setup/classes', { token: ctx.admin, ip: IP.admin, body: [
      { academicYearId: ctx.yearId, grade: 8, letter: 'A', capacity: 30 },
      { academicYearId: ctx.yearId, grade: 10, letter: 'A', stream: 'Physics', capacity: 30 },
    ] }), 201);
    ctx.class8 = d[0].id; ctx.class10 = d[1].id;
  });
  await step('Grade 10 class without a stream is refused', async () => {
    expect(await api('POST', '/api/setup/classes', { token: ctx.admin, ip: IP.admin, body: { academicYearId: ctx.yearId, grade: 10, letter: 'B' } }), 400);
  });
  await step('Setup summary loads', async () => { expect(await api('GET', '/api/setup/summary', { token: ctx.admin, ip: IP.admin }), 200); });

  section('6. School admin — enrol the accepted students');
  await step('Pending enrolment lists both accepted applicants', async () => {
    const d = expect(await api('GET', '/api/management/pending-enrollment', { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.length === 2, `got ${d.length}`);
  });
  await step('Enrol applicant 1 → Grade 8 class', async () => {
    const d = expect(await api('POST', '/api/management/enroll', { token: ctx.admin, ip: IP.admin, body: { applicationId: ctx.app1.id } }), 201);
    ctx.stu1 = d.student; assert(d.student.className === '8A', d.student.className); return d.studentNumber;
  });
  await step('Enrol applicant 2 → Grade 10 Physics class', async () => {
    const d = expect(await api('POST', '/api/management/enroll', { token: ctx.admin, ip: IP.admin, body: { applicationId: ctx.app2.id } }), 201);
    ctx.stu2 = d.student; assert(d.student.className === '10A Physics', d.student.className);
  });
  await step('Enrolling the same applicant twice is refused', async () => {
    expect(await api('POST', '/api/management/enroll', { token: ctx.admin, ip: IP.admin, body: { applicationId: ctx.app1.id } }), [404, 409]);
  });
  await step('Other school admin cannot enrol this school\'s applicant', async () => {
    expect(await api('POST', '/api/management/enroll', { token: ctx.admin2, ip: IP.admin2, body: { applicationId: ctx.app2.id } }), [404, 409]);
  });
  await step('Siblings share one parent record', async () => {
    const d = expect(await api('GET', '/api/management/enrolled-students', { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.length === 2, `got ${d.length}`);
    const p1 = d.find(s => s.id === ctx.stu1.id).parents[0]; const p2 = d.find(s => s.id === ctx.stu2.id).parents[0];
    assert(p1 && p2 && p1.id === p2.id, 'parent not shared'); ctx.parentId = p1.id;
  });
  await step('Enrolment stats', async () => {
    const d = expect(await api('GET', '/api/management/enrollment-stats', { token: ctx.admin, ip: IP.admin }), 200);
    assert(Number(d.totalEnrolled) === 2 && Number(d.pendingEnrollment) === 0, JSON.stringify(d));
  });
  await step('Issue student logins (temporary passwords)', async () => {
    const d = expect(await api('POST', `/api/management/students/${ctx.stu1.id}/set-credentials`, { token: ctx.admin, ip: IP.admin, body: {} }), 200);
    ctx.stu1Pass = d.tempPassword; ctx.stu1Number = d.studentNumber;
    const d2 = expect(await api('POST', `/api/management/students/${ctx.stu2.id}/set-credentials`, { token: ctx.admin, ip: IP.admin, body: {} }), 200);
    ctx.stu2Pass = d2.tempPassword; ctx.stu2Number = d2.studentNumber;
  });
  await step('Issue parent login (temporary password)', async () => {
    const d = expect(await api('POST', `/api/management/parents/${ctx.parentId}/reset-password`, { token: ctx.admin, ip: IP.admin }), 200);
    ctx.parentUser = d.username; ctx.parentPass = d.tempPassword;
  });
  await step('Other school admin cannot issue logins for these students', async () => {
    expect(await api('POST', `/api/management/students/${ctx.stu1.id}/set-credentials`, { token: ctx.admin2, ip: IP.admin2, body: {} }), 404);
  });

  section('7. School admin — teachers and timetable');
  await step('Add a teacher', async () => {
    ctx.teacherId = expect(await api('POST', '/api/management/teachers', { token: ctx.admin, ip: IP.admin, body: {
      firstName: 'Tumi', lastName: 'Teacher', email: 'tumi.e2e@example.com', phone: '0720000000', employeeNumber: 'EMP001', gender: 'Female' } }), 201).id;
  });
  await step('Assign teacher subjects', async () => {
    const d = expect(await api('PUT', `/api/management/teachers/${ctx.teacherId}/subjects`, { token: ctx.admin, ip: IP.admin, body: { subjectIds: [ctx.nsMath8.id, ctx.nsPhys10.id] } }), 200);
    assert(d.length === 2, `got ${d.length}`);
  });
  await step('Give the teacher a login', async () => {
    expect(await api('POST', `/api/management/teachers/${ctx.teacherId}/set-credentials`, { token: ctx.admin, ip: IP.admin, body: { username: 'e2e_teacher', password: 'TeachTemp123' } }), 200);
  });
  await step(`Timetable: 8A Maths and 10A Physics on ${schoolDay}`, async () => {
    ctx.slot8 = expect(await api('POST', '/api/management/timetable', { token: ctx.admin, ip: IP.admin, body: {
      classId: ctx.class8, subjectId: ctx.subj8, teacherId: ctx.teacherId, periodId: ctx.period1, dayOfWeek: schoolDay } }), 201).id;
    ctx.slot10 = expect(await api('POST', '/api/management/timetable', { token: ctx.admin, ip: IP.admin, body: {
      classId: ctx.class10, subjectId: ctx.subj10, teacherId: ctx.teacherId, periodId: ctx.period2, dayOfWeek: schoolDay } }), 201).id;
  });
  await step('Double-booking the teacher is refused', async () => {
    expect(await api('POST', '/api/management/timetable', { token: ctx.admin, ip: IP.admin, body: {
      classId: ctx.class10, subjectId: ctx.subj10, teacherId: ctx.teacherId, periodId: ctx.period1, dayOfWeek: schoolDay } }), 409);
  });
  await step('Class timetable and teacher list load', async () => {
    expect(await api('GET', `/api/management/timetable/${ctx.class8}`, { token: ctx.admin, ip: IP.admin }), 200);
    expect(await api('GET', '/api/management/teachers', { token: ctx.admin, ip: IP.admin }), 200);
  });

  section('8. School admin — communication');
  await step('Create an event', async () => {
    const d = expect(await api('POST', '/api/management/events', { token: ctx.admin, ip: IP.admin, body: {
      title: 'Sports Day', description: 'Annual sports day', eventDate: addDays(5), eventTime: '09:00', location: 'Field', type: 'sports' } }), [200, 201]);
    ctx.eventId = d.id ?? d.event?.id;
  });
  await step('Create an announcement for everyone', async () => {
    expect(await api('POST', '/api/management/announcements', { token: ctx.admin, ip: IP.admin, body: {
      title: 'Welcome back', body: 'Term 4 starts now.', audience: 'all', isPinned: true } }), [200, 201]);
  });
  await step('Upcoming events (admin dashboard)', async () => { expect(await api('GET', '/api/management/upcoming-events', { token: ctx.admin, ip: IP.admin }), 200); });
  await step('Raise a support ticket to the platform team', async () => {
    const d = expect(await api('POST', '/api/management/support-tickets', { token: ctx.admin, ip: IP.admin, body: {
      subject: 'Need another Grade 9 class', description: 'Please help set up 9B.', priority: 'normal' } }), [200, 201]);
    ctx.ticketId = d.id ?? d.ticket?.id;
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('9. Teacher — sign in and teach');
  await step('Teacher signs in and changes the temporary password', async () => {
    ctx.teacher = expect(await api('POST', '/api/teacher-login', { ip: IP.teacher, body: { username: 'e2e_teacher', password: 'TeachTemp123' } }), 200).token;
    expect(await api('POST', '/api/teacher/change-password', { token: ctx.teacher, ip: IP.teacher, body: { currentPassword: 'TeachTemp123', newPassword: 'TeachNew4567' } }), 200);
    ctx.teacherCreds = { username: 'e2e_teacher', password: 'TeachNew4567' };
  });
  await step('Password change without the current password is refused cleanly (400)', async () => {
    expect(await api('POST', '/api/teacher/change-password', { token: ctx.teacher, ip: IP.teacher, body: { newPassword: 'Whatever12345' } }), 400);
  });
  await step('Password change with a wrong current password is refused (401)', async () => {
    expect(await api('POST', '/api/teacher/change-password', { token: ctx.teacher, ip: IP.teacher, body: { currentPassword: 'not-it', newPassword: 'Whatever12345' } }), 401);
  });
  for (const [label, path] of [['Dashboard', '/api/teacher/dashboard'], ['Timetable', '/api/teacher/timetable'],
    ['Terms', `/api/teacher/terms?academicYearId=${ctx.yearId}`], ['Announcements', '/api/teacher/announcements'], ['Events', '/api/teacher/events']]) {
    await step(`Teacher: ${label} loads`, async () => { expect(await api('GET', path, { token: ctx.teacher, ip: IP.teacher }), 200); });
  }
  await step("Dashboard shows today's lessons", async () => {
    const d = expect(await api('GET', '/api/teacher/dashboard', { token: ctx.teacher, ip: IP.teacher }), 200);
    assert((d.todaySlots || []).length === 2, `got ${(d.todaySlots || []).length}`);
  }, { skip: isSchoolDay ? null : `today is ${weekday} — no lessons scheduled` });
  await step('Class register (8A students)', async () => {
    const d = expect(await api('GET', `/api/teacher/classes/${ctx.class8}/students`, { token: ctx.teacher, ip: IP.teacher }), 200);
    const list = Array.isArray(d) ? d : d.students; assert(list.length === 1, `got ${list.length}`);
  });
  await step('Mark attendance for today', async () => {
    expect(await api('POST', '/api/teacher/attendance', { token: ctx.teacher, ip: IP.teacher, body: {
      slotId: ctx.slot8, date: iso(today), records: [{ studentId: ctx.stu1.id, status: 'present' }] } }), 200);
  });
  await step('Attendance for a future date is refused', async () => {
    expect(await api('POST', '/api/teacher/attendance', { token: ctx.teacher, ip: IP.teacher, body: {
      slotId: ctx.slot8, date: addDays(3), records: [{ studentId: ctx.stu1.id, status: 'present' }] } }), 400);
  });
  await step('Marking a student from another class is skipped', async () => {
    const d = expect(await api('POST', '/api/teacher/attendance', { token: ctx.teacher, ip: IP.teacher, body: {
      slotId: ctx.slot8, date: iso(today), records: [{ studentId: ctx.stu2.id, status: 'absent' }] } }), 200);
    assert(d.saved === 0, `saved ${d.saved}`);
  });
  await step('Create an assignment with an attached worksheet', async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ classId: ctx.class8, subjectId: ctx.subj8, title: 'Fractions worksheet',
      description: 'Complete all questions', dueDate: addDays(7), totalMarks: 50, termId: ctx.termId, weight: 20 })) fd.append(k, String(v));
    fd.append('file', pdfBlob(), 'worksheet.pdf');
    ctx.asgId = expect(await api('POST', '/api/teacher/assignments', { token: ctx.teacher, ip: IP.teacher, form: fd }), 201).id;
  });
  await step('Teacher opens the worksheet they attached', async () => {
    const f = expect(await api('GET', `/api/teacher/assignments/${ctx.asgId}/files`, { token: ctx.teacher, ip: IP.teacher }), 200);
    assert(f.length === 1, `files ${f.length}`); ctx.worksheetFile = f[0].filename;
    const d = expect(await api('GET', `/api/documents/${ctx.worksheetFile}`, { token: ctx.teacher, ip: IP.teacher }), 200);
    assert(d.__head === '%PDF-', 'not a PDF');
  });
  await step('Set term weights (assignments 40 / exams 60)', async () => {
    expect(await api('PUT', '/api/teacher/term-weights', { token: ctx.teacher, ip: IP.teacher, body: {
      classId: ctx.class8, subjectId: ctx.subj8, termId: ctx.termId, assignmentWeight: 40, examWeight: 60 } }), 200);
  });
  await step('Create an exam and capture marks', async () => {
    ctx.examId = expect(await api('POST', '/api/teacher/exams', { token: ctx.teacher, ip: IP.teacher, body: {
      classId: ctx.class8, subjectId: ctx.subj8, title: 'Term 4 Maths test', examDate: iso(today), totalMarks: 100, type: 'test', termId: ctx.termId, weight: 30 } }), 201).id;
    expect(await api('POST', `/api/teacher/exams/${ctx.examId}/results`, { token: ctx.teacher, ip: IP.teacher, body: {
      results: [{ studentId: ctx.stu1.id, marksObtained: 78 }] } }), 200);
  });
  await step('Marks over the total are refused', async () => {
    expect(await api('POST', `/api/teacher/exams/${ctx.examId}/results`, { token: ctx.teacher, ip: IP.teacher, body: {
      results: [{ studentId: ctx.stu1.id, marksObtained: 150 }] } }), 400);
  });
  for (const [label, path] of [['Marks table', `/api/teacher/marks-table?classId=${ctx.class8}&termId=${ctx.termId}`],
    ['Exam marks table', `/api/teacher/exams/marks-table?classId=${ctx.class8}&termId=${ctx.termId}`],
    ['Weight budget', `/api/teacher/weight-budget?classId=${ctx.class8}&subjectId=${ctx.subj8}&termId=${ctx.termId}`],
    ['Exam results', `/api/teacher/exams/${ctx.examId}/results`], ['Exams list', '/api/teacher/exams'], ['Assignments list', '/api/teacher/assignments']]) {
    await step(`Teacher: ${label} loads`, async () => { expect(await api('GET', path, { token: ctx.teacher, ip: IP.teacher }), 200); });
  }
  await step('Upload learning material (typed notes)', async () => {
    const fd = new FormData();
    fd.append('title', 'Fractions notes'); fd.append('subjectId', String(ctx.subj8)); fd.append('classId', String(ctx.class8));
    fd.append('textContent', 'A fraction represents a part of a whole. The numerator is the top number and shows how many parts we have. ' +
      'The denominator is the bottom number and shows how many equal parts the whole is divided into. To add fractions with the same ' +
      'denominator, add the numerators and keep the denominator. Equivalent fractions such as 1/2 and 2/4 represent the same amount. ' +
      'To simplify a fraction, divide the numerator and denominator by their highest common factor.');
    const d = expect(await api('POST', '/api/teacher/materials', { token: ctx.teacher, ip: IP.teacher, form: fd }), [200, 201]);
    ctx.materialId = d.id ?? d.material?.id;
  });
  await step('Upload learning material (PDF — text is extracted)', async () => {
    const fd = new FormData();
    fd.append('title', 'Fractions handout'); fd.append('subjectId', String(ctx.subj8)); fd.append('classId', String(ctx.class8));
    fd.append('file', new Blob([textPdf], { type: 'application/pdf' }), 'fractions.pdf');
    const d = expect(await api('POST', '/api/teacher/materials', { token: ctx.teacher, ip: IP.teacher, form: fd }), [200, 201]);
    ctx.materialPdfId = d.id ?? d.material?.id; return `${d.char_count} characters extracted`;
  });
  await step('Generate a quiz with AI from the notes (live Groq/Gemini call)', async () => {
    const r = await api('POST', '/api/teacher/quizzes/generate', { token: ctx.teacher, ip: IP.teacher, body: {
      materialIds: [ctx.materialId], questionCount: 3, difficulty: 'easy', topic: 'Fractions', subjectId: ctx.subj8, classId: ctx.class8 } });
    const d = expect(r, 200);
    ctx.aiQuestions = d.questions; assert(Array.isArray(d.questions) && d.questions.length, 'no questions');
    return `${d.questions.length} questions via ${d.provider} in ${(r.ms / 1000).toFixed(1)} s`;
  }, { skip: aiEnabled ? null : 'no GROQ_API_KEY/GEMINI_API_KEY' });
  await step('Save and publish the quiz', async () => {
    const questions = ctx.aiQuestions?.length ? ctx.aiQuestions : [
      { question: 'What is 1/2 + 1/2?', options: ['A. 1', 'B. 2', 'C. 1/4', 'D. 0'], correct: 'A', explanation: 'Same denominator' },
      { question: 'Simplify 2/4', options: ['A. 1/4', 'B. 1/2', 'C. 2', 'D. 4'], correct: 'B', explanation: 'Divide by 2' },
    ];
    ctx.quizId = expect(await api('POST', '/api/teacher/quizzes', { token: ctx.teacher, ip: IP.teacher, body: {
      title: 'Fractions quiz', description: 'Quick check', subjectId: ctx.subj8, classId: ctx.class8, timeLimitMinutes: 10, difficulty: 'easy', questions } }), 201).id;
    ctx.quizQs = questions;
    expect(await api('PATCH', `/api/teacher/quizzes/${ctx.quizId}/publish`, { token: ctx.teacher, ip: IP.teacher, body: { closesAt: null } }), 200);
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('10. Student — sign in and learn');
  await step('Student signs in and changes the temporary password', async () => {
    const t = expect(await api('POST', '/api/student-login', { ip: IP.student, body: { studentNumber: ctx.stu1Number, password: ctx.stu1Pass } }), 200);
    assert(t.tempPasswordFlag === true, `flag ${t.tempPasswordFlag}`);
    expect(await api('POST', '/api/student/change-password', { token: t.token, ip: IP.student, body: { currentPassword: ctx.stu1Pass, newPassword: 'StudentNew123' } }), 200);
    const d = expect(await api('POST', '/api/student-login', { ip: IP.student, body: { studentNumber: ctx.stu1Number, password: 'StudentNew123' } }), 200);
    ctx.student = d.token; ctx.studentCreds = { username: ctx.stu1Number, password: 'StudentNew123' };
    assert(d.tempPasswordFlag === false, `flag ${d.tempPasswordFlag}`);
  });
  await step('Second student (Grade 10) signs in', async () => {
    ctx.student2 = expect(await api('POST', '/api/student-login', { ip: IP.student2, body: { studentNumber: ctx.stu2Number, password: ctx.stu2Pass } }), 200).token;
  });
  for (const [label, path] of [['Profile', '/api/student/me'], ['Timetable', '/api/student/timetable'], ['Assignments', '/api/student/assignments'],
    ['Exams', '/api/student/exams'], ['Results', '/api/student/results'], ['Submissions', '/api/student/submissions'],
    ['Announcements', '/api/student/announcements'], ['Attendance', '/api/student/attendance'], ['Performance', '/api/student/performance'],
    ['Materials', '/api/student/materials'], ['Quizzes', '/api/student/quizzes'], ['Released reports', '/api/student/report-terms']]) {
    await step(`Student: ${label} loads`, async () => { expect(await api('GET', path, { token: ctx.student, ip: IP.student }), 200); });
  }
  await step('Student sees the assignment and opens the teacher\'s worksheet', async () => {
    const d = expect(await api('GET', '/api/student/assignments', { token: ctx.student, ip: IP.student }), 200);
    assert(d.some(a => a.id === ctx.asgId), 'assignment missing');
    const f = expect(await api('GET', `/api/student/assignments/${ctx.asgId}/files`, { token: ctx.student, ip: IP.student }), 200);
    assert(f.length === 1, `files ${f.length}`);
    const doc = expect(await api('GET', `/api/documents/${f[0].filename}`, { token: ctx.student, ip: IP.student }), 200);
    assert(doc.__head === '%PDF-', 'not a PDF');
  });
  await step('Grade 10 student cannot see the Grade 8 assignment or its worksheet', async () => {
    const d = expect(await api('GET', '/api/student/assignments', { token: ctx.student2, ip: IP.student2 }), 200);
    assert(!d.some(a => a.id === ctx.asgId), 'assignment leaked');
    expect(await api('GET', `/api/documents/${ctx.worksheetFile}`, { token: ctx.student2, ip: IP.student2 }), 403);
  });
  await step('Attendance shows "present"', async () => {
    const d = expect(await api('GET', '/api/student/attendance', { token: ctx.student, ip: IP.student }), 200);
    assert(d.summary?.present === 1, JSON.stringify(d).slice(0, 160));
  });
  await step('Exam result is visible', async () => {
    const d = expect(await api('GET', '/api/student/results', { token: ctx.student, ip: IP.student }), 200);
    assert(JSON.stringify(d).includes('78'), 'mark 78 not found');
  });
  await step('Student submits the assignment', async () => {
    const fd = new FormData(); fd.append('file', pdfBlob(), 'my-answers.pdf');
    const d = expect(await api('POST', `/api/assignments/${ctx.asgId}/submit`, { token: ctx.student, ip: IP.student, form: fd }), 201);
    ctx.subId = d.submissionId; ctx.subUrl = d.url;
  });
  await step('Grade 10 student cannot submit to a Grade 8 assignment', async () => {
    const fd = new FormData(); fd.append('file', pdfBlob(), 'x.pdf');
    expect(await api('POST', `/api/assignments/${ctx.asgId}/submit`, { token: ctx.student2, ip: IP.student2, form: fd }), 404);
  });
  await step("Another student cannot download this student's submission", async () => {
    expect(await api('GET', ctx.subUrl, { token: ctx.student2, ip: IP.student2 }), 403);
  });
  await step('Student views their submission', async () => {
    expect(await api('GET', `/api/student/assignments/${ctx.asgId}/submission`, { token: ctx.student, ip: IP.student }), 200);
  });
  await step('Quiz is listed and does not reveal the answers', async () => {
    const list = expect(await api('GET', '/api/student/quizzes', { token: ctx.student, ip: IP.student }), 200);
    assert(list.some(q => q.id === ctx.quizId), 'quiz not listed');
    const d = expect(await api('GET', `/api/student/quizzes/${ctx.quizId}`, { token: ctx.student, ip: IP.student }), 200);
    ctx.quizView = d; const s = JSON.stringify(d);
    assert(!/"correct"\s*:/.test(s) && !/"explanation"\s*:/.test(s), 'answers leaked to student');
  });
  await step('Grade 10 student cannot open the Grade 8 quiz', async () => {
    expect(await api('GET', `/api/student/quizzes/${ctx.quizId}`, { token: ctx.student2, ip: IP.student2 }), [403, 404]);
  });
  await step('Student submits the quiz and gets full marks', async () => {
    const answers = {}; (ctx.quizView.questions || []).forEach((q, i) => { answers[String(q.id)] = ctx.quizQs[i]?.correct || 'A'; });
    const d = expect(await api('POST', `/api/student/quizzes/${ctx.quizId}/attempt`, { token: ctx.student, ip: IP.student, body: { answers, timeTakenSeconds: 120 } }), [200, 201]);
    assert(d.score === d.total, `score ${d.score}/${d.total}`);
  });
  await step('Submitting the quiz twice is refused', async () => {
    expect(await api('POST', `/api/student/quizzes/${ctx.quizId}/attempt`, { token: ctx.student, ip: IP.student, body: { answers: {}, timeTakenSeconds: 5 } }), 409);
  });
  await step('Quiz result with explanations', async () => {
    expect(await api('GET', `/api/student/quizzes/${ctx.quizId}/result`, { token: ctx.student, ip: IP.student }), 200);
  });
  await step('Student downloads the PDF learning material', async () => {
    const d = expect(await api('GET', `/api/student/materials/${ctx.materialPdfId}/download`, { token: ctx.student, ip: IP.student }), 200);
    assert(d.__head === '%PDF-', 'not a PDF');
  });
  await step('Grade chat: post, read and react', async () => {
    expect(await api('POST', '/api/student/chat/8', { token: ctx.student, ip: IP.student, body: { message: 'Hi class! 👋' } }), [200, 201]);
    const d = expect(await api('GET', '/api/student/chat/8', { token: ctx.student, ip: IP.student }), 200);
    const msgs = Array.isArray(d) ? d : d.messages; assert(msgs?.length >= 1, 'no messages');
    expect(await api('POST', '/api/student/chat/8/react', { token: ctx.student, ip: IP.student, body: { messageId: msgs[msgs.length - 1].id, emoji: '👍' } }), [200, 201]);
  });
  await step('Grade 10 student cannot read the Grade 8 chat', async () => {
    expect(await api('GET', '/api/student/chat/8', { token: ctx.student2, ip: IP.student2 }), 403);
  });

  section('11. Teacher — mark the work');
  await step('Teacher sees and opens the submission', async () => {
    const d = expect(await api('GET', `/api/teacher/assignments/${ctx.asgId}/submissions`, { token: ctx.teacher, ip: IP.teacher }), 200);
    assert(d.length === 1, `got ${d.length}`);
    expect(await api('GET', ctx.subUrl, { token: ctx.teacher, ip: IP.teacher }), 200);
  });
  await step('Teacher grades it 42/50', async () => {
    const d = expect(await api('POST', `/api/teacher/assignments/${ctx.asgId}/submissions/${ctx.subId}/grade`, { token: ctx.teacher, ip: IP.teacher, body: { marksObtained: 42 } }), 200);
    assert(Number(d.percentage) === 84, `${d.percentage}%`);
  });
  await step('Quiz results and CSV export', async () => {
    expect(await api('GET', `/api/teacher/quizzes/${ctx.quizId}/results`, { token: ctx.teacher, ip: IP.teacher }), 200);
    const d = expect(await api('GET', `/api/teacher/assignments/${ctx.asgId}/export`, { token: ctx.teacher, ip: IP.teacher }), 200);
    assert(/csv|sheet/.test(d.__ct), d.__ct);
  });
  await step('Student sees the grade', async () => {
    const d = expect(await api('GET', '/api/student/submissions', { token: ctx.student, ip: IP.student }), 200);
    assert(JSON.stringify(d).includes('42'), 'grade not visible');
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('12. Reports');
  await step('Report card is not available before release', async () => {
    expect(await api('GET', `/api/student/report-card/${ctx.termId}/pdf`, { token: ctx.student, ip: IP.student }), 403);
  });
  for (const [label, path] of [['Class report', '/api/management/reports/classes'],
    ['Attendance report', `/api/management/reports/attendance?classId=${ctx.class8}&startDate=${addDays(-7)}&endDate=${iso(today)}`],
    ['Results report', `/api/management/reports/results?classId=${ctx.class8}&termId=${ctx.termId}`], ['Weekly attendance', '/api/management/attendance/weekly']]) {
    await step(`Admin: ${label} loads`, async () => { expect(await api('GET', path, { token: ctx.admin, ip: IP.admin }), 200); });
  }
  await step('Admin downloads a student report card PDF', async () => {
    const r = await api('GET', `/api/management/reports/student/${ctx.stu1.id}/pdf?termId=${ctx.termId}`, { token: ctx.admin, ip: IP.admin });
    const d = expect(r, 200); assert(d.__head === '%PDF-', 'not a PDF'); return `${(r.ms / 1000).toFixed(1)} s`;
  });
  await step('Admin downloads a class report PDF', async () => {
    const d = expect(await api('GET', `/api/management/reports/class/${ctx.class8}/pdf?termId=${ctx.termId}`, { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.__head === '%PDF-', 'not a PDF');
  });
  await step('Admin releases the term\'s reports; student downloads theirs', async () => {
    expect(await api('PATCH', `/api/setup/terms/${ctx.termId}/release-reports`, { token: ctx.admin, ip: IP.admin, body: { released: true } }), 200);
    const d = expect(await api('GET', `/api/student/report-card/${ctx.termId}/pdf`, { token: ctx.student, ip: IP.student }), 200);
    assert(d.__head === '%PDF-', 'not a PDF');
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('13. Parent — follow their children');
  await step('Parent signs in and changes the temporary password', async () => {
    const t = expect(await api('POST', '/api/parent-login', { ip: IP.parent, body: { username: ctx.parentUser, password: ctx.parentPass } }), 200);
    expect(await api('POST', '/api/parent/change-password', { token: t.token, ip: IP.parent, body: { currentPassword: ctx.parentPass, newPassword: 'ParentNew123' } }), 200);
    ctx.parent = expect(await api('POST', '/api/parent-login', { ip: IP.parent, body: { username: ctx.parentUser, password: 'ParentNew123' } }), 200).token;
    ctx.parentCreds = { username: ctx.parentUser, password: 'ParentNew123' };
  });
  await step('Parent sees both children', async () => {
    const d = expect(await api('GET', '/api/parent/children', { token: ctx.parent, ip: IP.parent }), 200);
    const list = Array.isArray(d) ? d : d.children; assert(list.length === 2, `got ${list.length}`);
  });
  for (const [label, path] of [['Attendance', `/api/parent/children/${ctx.stu1.id}/attendance`], ['Results', `/api/parent/children/${ctx.stu1.id}/results`],
    ['Timetable', `/api/parent/children/${ctx.stu1.id}/timetable`], ['Announcements', '/api/parent/announcements'], ['Events', '/api/parent/events'],
    ['Released reports', '/api/parent/report-terms']]) {
    await step(`Parent: ${label} loads`, async () => { expect(await api('GET', path, { token: ctx.parent, ip: IP.parent }), 200); });
  }
  await step("Parent downloads their child's report card", async () => {
    const d = expect(await api('GET', `/api/parent/children/${ctx.stu1.id}/report-card/${ctx.termId}/pdf`, { token: ctx.parent, ip: IP.parent }), 200);
    assert(d.__head === '%PDF-', 'not a PDF');
  });
  await step('Parent cannot open a teacher\'s worksheet directly', async () => {
    expect(await api('GET', `/api/documents/${ctx.worksheetFile}`, { token: ctx.parent, ip: IP.parent }), 403);
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('14. System admin — support and oversight');
  await step('Support ticket arrives; system admin replies and resolves it', async () => {
    const d = expect(await api('GET', '/api/system/support-tickets', { token: ctx.sys, ip: IP.sys }), 200);
    const list = Array.isArray(d) ? d : d.tickets; assert(list.length >= 1, 'no tickets'); ctx.ticketId ??= list[0].id;
    expect(await api('POST', `/api/system/support-tickets/${ctx.ticketId}/reply`, { token: ctx.sys, ip: IP.sys, body: { message: 'Done — 9B created.' } }), [200, 201]);
    expect(await api('PATCH', `/api/system/support-tickets/${ctx.ticketId}`, { token: ctx.sys, ip: IP.sys, body: { status: 'resolved' } }), 200);
  });
  await step('School admin sees the reply', async () => {
    const d = expect(await api('GET', `/api/management/support-tickets/${ctx.ticketId}`, { token: ctx.admin, ip: IP.admin }), 200);
    assert(JSON.stringify(d).includes('9B created'), 'reply not visible');
  });
  await step('Per-school report counts this school\'s applications', async () => {
    const d = expect(await api('GET', `/api/system/schools/${ctx.schoolId}/report`, { token: ctx.sys, ip: IP.sys }), 200);
    assert(d.applications?.total === 3, `applications.total=${d.applications?.total}`);
  });
  await step('System can manage the school\'s setup remotely', async () => {
    expect(await api('GET', `/api/system/schools/${ctx.schoolId}/setup/summary`, { token: ctx.sys, ip: IP.sys }), 200);
    expect(await api('GET', `/api/system/schools/${ctx.schoolId}/teachers`, { token: ctx.sys, ip: IP.sys }), 200);
    expect(await api('GET', `/api/system/schools/${ctx.schoolId}/timetable/${ctx.class8}`, { token: ctx.sys, ip: IP.sys }), 200);
  });
  await step('Monitoring counted the status emails', async () => {
    const d = expect(await api('GET', '/api/system/monitoring', { token: ctx.sys, ip: IP.sys }), 200);
    const n = (d.email?.sent || 0) + (d.email?.failed || 0); assert(n >= 4, JSON.stringify(d.email));
    return `email ${JSON.stringify(d.email)}`;
  });
  await step('System admin sees the email setup', async () => {
    const d = expect(await api('GET', '/api/system/email', { token: ctx.sys, ip: IP.sys }), 200);
    assert(d.configured === true && d.service === 'Gmail' && d.from === 'e2e-sender@example.com' && d.warning === null, JSON.stringify(d));
  });
  await step('A school admin cannot see or use the email tools', async () => {
    expect(await api('GET', '/api/system/email', { token: ctx.admin, ip: IP.admin }), 401);
    expect(await api('POST', '/api/system/email/test', { token: ctx.admin, ip: IP.admin, body: { to: 'delivered@resend.dev' } }), 401);
  });
  await step('Test email: a bad address is refused before anything is sent', async () => {
    expect(await api('POST', '/api/system/email/test', { token: ctx.sys, ip: IP.sys, body: { to: 'not-an-address' } }), 400);
  });
  await step('Test email: reports why it was not sent (fake Gmail credentials here)', async () => {
    const d = expect(await api('POST', '/api/system/email/test', { token: ctx.sys, ip: IP.sys, body: { to: 'nobody@example.com' } }), 200);
    assert(d.sent === false && d.error && d.from === 'e2e-sender@example.com', JSON.stringify(d));
    return `"${d.error}"`;
  });
  await step('System AI assistant answers (live Groq call)', async () => {
    const r = await api('POST', '/api/system/ai-chat', { token: ctx.sys, ip: IP.sys, body: { message: 'How many schools are on the platform?', history: [] } });
    const d = expect(r, 200); assert(d.reply, 'no reply'); return `${(r.ms / 1000).toFixed(1)} s`;
  }, { skip: process.env.GROQ_API_KEY ? null : 'no GROQ_API_KEY' });

  // ══════════════════════════════════════════════════════════════════════════
  section('15. Security — wrong tokens and roles');
  for (const [label, m, p, tok] of [
    ['No token on admin route', 'GET', '/api/applications', undefined],
    ['Student token on admin route', 'GET', '/api/management/enrolled-students', () => ctx.student],
    ['Student token on teacher route', 'GET', '/api/teacher/dashboard', () => ctx.student],
    ['Teacher token on system route', 'GET', '/api/system/schools', () => ctx.teacher],
    ['Parent token on student route', 'GET', '/api/student/me', () => ctx.parent],
    ['School admin token on system route', 'GET', '/api/system/stats', () => ctx.admin],
    ['Garbage token', 'GET', '/api/student/me', () => 'abc.def.ghi'],
  ]) {
    await step(`${label} → 401`, async () => { expect(await api(m, p, { token: tok?.(), ip: IP.other }), 401); });
  }
  await step("Parent cannot read another family's child", async () => {
    expect(await api('PATCH', `/api/applications/${ctx.app3.id}`, { token: ctx.admin, ip: IP.admin, body: { status: 'approved' } }), 200);
    expect(await api('PATCH', `/api/applications/${ctx.app3.id}/accept`, { ip: IP.applicant, body: { referenceCode: ctx.app3.referenceCode } }), 200);
    ctx.stu3 = expect(await api('POST', '/api/management/enroll', { token: ctx.admin, ip: IP.admin, body: { applicationId: ctx.app3.id } }), 201).student;
    expect(await api('GET', `/api/parent/children/${ctx.stu3.id}/results`, { token: ctx.parent, ip: IP.parent }), [403, 404]);
  });
  await step("A second teacher cannot grade the first teacher's assignment", async () => {
    expect(await api('POST', '/api/management/teachers', { token: ctx.admin, ip: IP.admin, body: { firstName: 'Other', lastName: 'Teacher', employeeNumber: 'EMP002' } }), 201);
    const list = expect(await api('GET', '/api/management/teachers', { token: ctx.admin, ip: IP.admin }), 200);
    const t2 = list.find(t => (t.employeeNumber || t.employee_number) === 'EMP002');
    expect(await api('POST', `/api/management/teachers/${t2.id}/set-credentials`, { token: ctx.admin, ip: IP.admin, body: { username: 'e2e_teacher2', password: 'Teacher2Pass1' } }), 200);
    ctx.teacher2 = expect(await api('POST', '/api/teacher-login', { ip: IP.other, body: { username: 'e2e_teacher2', password: 'Teacher2Pass1' } }), 200).token;
    expect(await api('POST', `/api/teacher/assignments/${ctx.asgId}/submissions/${ctx.subId}/grade`, { token: ctx.teacher2, ip: IP.other, body: { marksObtained: 0 } }), 403);
  });
  // teacher2 has no timetable slots, so teaches no classes.
  await step('Teachers can set assignments only for classes they teach', async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ classId: ctx.class10, subjectId: ctx.subj10, title: 'Not my class', dueDate: addDays(3) })) fd.append(k, String(v));
    expect(await api('POST', '/api/teacher/assignments', { token: ctx.teacher2, ip: IP.other, form: fd }), 403);
  });
  await step('…nor exams, term weights, class materials or class quizzes', async () => {
    const t = { token: ctx.teacher2, ip: IP.other };
    expect(await api('POST', '/api/teacher/exams', { ...t, body: { classId: ctx.class8, subjectId: ctx.subj8, title: 'Not mine', examDate: iso(today) } }), 403);
    expect(await api('PUT', '/api/teacher/term-weights', { ...t, body: { classId: ctx.class8, subjectId: ctx.subj8, termId: ctx.termId, assignmentWeight: 90, examWeight: 10 } }), 403);
    expect(await api('POST', '/api/teacher/materials', { ...t, body: { title: 'Not mine', classId: ctx.class8, textContent: 'Some notes' } }), 403);
    expect(await api('POST', '/api/teacher/quizzes', { ...t, body: { title: 'Not mine', classId: ctx.class8,
      questions: [{ question: 'Q?', options: ['a', 'b', 'c', 'd'], correct: 0 }] } }), 403);
  });
  await step('A teacher can still edit their own work without moving it', async () => {
    expect(await api('PATCH', `/api/teacher/assignments/${ctx.asgId}`, { token: ctx.teacher, ip: IP.teacher, body: {
      classId: ctx.class8, subjectId: ctx.subj8, title: 'Fractions worksheet', description: 'Complete all questions',
      dueDate: addDays(7), totalMarks: 50, termId: ctx.termId, weight: 20 } }), 200);
  });
  await step('Login lockout after repeated wrong passwords (teacher: 10 per 15 min)', async () => {
    let last;
    for (let i = 0; i < 11; i++) last = await api('POST', '/api/teacher-login', { ip: '10.66.66.66', body: { username: 'e2e_teacher', password: 'wrong' + i } });
    expect(last, 429);
  });
  await step('The real teacher can still sign in from their own network', async () => {
    expect(await api('POST', '/api/teacher-login', { ip: IP.teacher, body: ctx.teacherCreds }), 200);
  });
  await step('On a shared school network, one account\'s lockout doesn\'t lock out others', async () => {
    // Same IP as the lockout above: teacher2 can still sign in there.
    expect(await api('POST', '/api/teacher-login', { ip: '10.66.66.66', body: { username: 'e2e_teacher2', password: 'Teacher2Pass1' } }), 200);
  });
  await step('Password guessing across many accounts from one network is still capped', async () => {
    const ip = '10.88.88.88';
    let last;
    for (let i = 0; i < 101; i++) last = await api('POST', '/api/teacher-login', { ip, body: { username: `nobody${i}`, password: 'x' } });
    expect(last, 429);
  });
  await step('A student with class chat open for 15 min is not locked out of the app', async () => {
    // Chat now checks every 5 s while visible (180 per 15 min). Even at the
    // old 3 s rate (300) the student stays well inside their own budget.
    const ip = '10.77.77.77';
    for (let i = 0; i < 300; i++) await api('GET', '/api/student/chat/8', { token: ctx.student, ip });
    expect(await api('GET', '/api/student/me', { token: ctx.student, ip }), 200);
  });
  await step('Signed-in people are counted separately even on one shared IP', async () => {
    // Same IP as the chatting student above: another student is unaffected.
    expect(await api('GET', '/api/student/me', { token: ctx.student2, ip: '10.77.77.77' }), 200);
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('16. Renaming a school keeps its data (applications linked by id)');
  await step('System admin renames E2E High School', async () => {
    const d = expect(await api('PATCH', `/api/system/schools/${ctx.schoolId}`, { token: ctx.sys, ip: IP.sys, body: { name: 'E2E High School Renamed' } }), 200);
    ctx.schoolName = d.school.name;
  });
  await step('Admin still sees all applications — without signing in again', async () => {
    const d = expect(await api('GET', '/api/applications', { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.length === 3, `sees ${d.length} of 3`);
    assert(d.every(a => a.school === 'E2E High School Renamed'), `display names not updated: ${[...new Set(d.map(a => a.school))]}`);
  });
  await step('Applicant status shows the new school name', async () => {
    const d = expect(await api('GET', `/api/applicant-applications?applicationId=${ctx.app1.referenceCode}`, { ip: IP.applicant }), 200);
    assert(d[0].school === 'E2E High School Renamed', d[0].school);
  });
  await step('Admin can still open application documents after the rename', async () => {
    expect(await api('GET', `/api/documents/${ctx.docFile}`, { token: ctx.admin, ip: IP.admin }), 200);
  });
  await step('A NEW school given the old name sees none of those applicants', async () => {
    const s = expect(await api('POST', '/api/system/schools', { token: ctx.sys, ip: IP.sys, body: { name: 'E2E High School', location: 'Elsewhere' } }), 201).school;
    expect(await api('POST', '/api/system/admins', { token: ctx.sys, ip: IP.sys, body: { name: 'New Admin', username: 'e2e_admin3', password: 'TempPass789', schoolId: s.id } }), 201);
    const t = expect(await api('POST', '/api/admin-login', { ip: '10.0.0.10', body: { username: 'e2e_admin3', password: 'TempPass789' } }), 200).token;
    const apps = expect(await api('GET', '/api/applications', { token: t, ip: '10.0.0.10' }), 200);
    assert(apps.length === 0, `new school sees ${apps.length} applications`);
    expect(await api('GET', `/api/documents/${ctx.docFile}`, { token: t, ip: '10.0.0.10' }), 403);
    expect(await api('PATCH', `/api/applications/${ctx.app1.id}`, { token: t, ip: '10.0.0.10', body: { status: 'pending' } }), 404);
  });
  await step('An application submitted with the old name goes to the new school, not the renamed one', async () => {
    const fd = applicationForm({ nationalId: '1301010000085', firstName: 'Late', lastName: 'Applicant', grade: 'Grade 8',
      school: { name: 'E2E High School' }, docs: ALL8, parentPhone: '0820000005', email: 'late.e2e@example.com', namesOnly: true });
    const r = await api('POST', '/api/applications', { form: fd, ip: '10.0.0.11' });
    // The new school's window may be closed by default; either way it must not land at the renamed school.
    expect(r, [200, 400]);
    const d = expect(await api('GET', '/api/applications', { token: ctx.admin, ip: IP.admin }), 200);
    assert(d.length === 3, `renamed school now has ${d.length}`);
  });

  section('17. Clean-up actions that should still work');
  await step('Admin deletes an event', async () => {
    if (!ctx.eventId) { const l = expect(await api('GET', '/api/management/events', { token: ctx.admin, ip: IP.admin }), 200); ctx.eventId = (Array.isArray(l) ? l : l.events)[0]?.id; }
    expect(await api('DELETE', `/api/management/events/${ctx.eventId}`, { token: ctx.admin, ip: IP.admin }), 200);
  });
  await step('Teacher closes the quiz', async () => {
    expect(await api('PATCH', `/api/teacher/quizzes/${ctx.quizId}/close`, { token: ctx.teacher, ip: IP.teacher }), 200);
  });

  return { results, ctx };
}
