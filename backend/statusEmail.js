// The email an applicant gets when their application's status changes.
// Kept apart from server.js (which sends it) so it can be unit-tested
// without a mail service; see test/statusEmail.test.js.

// Text typed by applicants or admins (names, school names) is escaped before
// it goes into the email's HTML. Otherwise a "name" like
// <a href="https://evil.example">Click here</a> would show up in the email as
// a real link, sent from the school's own address.
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function buildStatusEmail({ applicantName, schoolName, status, referenceCode, portalLink }) {
  const isApproved = status === 'approved';
  const isAccepted = status === 'accepted';
  const isRejected = status === 'rejected';
  // The subject is plain text, not HTML, so it needs no escaping.
  const subject = isApproved ? `Application Approved – ${schoolName}` : isAccepted ? `Offer Accepted – ${schoolName}` : isRejected ? `Application Outcome – ${schoolName}` : `Application Status Update – ${schoolName}`;
  // Straight to this application (the reference code is what unlocks it); the
  // status-check page if there's no code.
  const statusLink = referenceCode
    ? `${portalLink}/applicant-dashboard?applicationId=${encodeURIComponent(referenceCode)}`
    : `${portalLink}/login-applicant`;
  const school = escapeHtml(schoolName);
  const button = (href, label) => `<a href="${escapeHtml(href)}" style="display:inline-block;margin:16px 0;padding:12px 24px;background:#1a73e8;color:#fff;text-decoration:none;border-radius:6px;font-weight:bold;">${label}</a>`;
  const message = isApproved
    ? `We are pleased to inform you that your application to <strong>${school}</strong> has been <strong>approved</strong>.<br><br>${button(statusLink, 'Accept Your Offer')}`
    : isAccepted
    ? `Thank you for accepting your offer to join <strong>${school}</strong>. Our admissions team will be in touch shortly.<br><br>${button(statusLink, 'View Application Status')}`
    : isRejected
    ? `Thank you for your interest in <strong>${school}</strong>. After careful consideration, we regret that your application was unsuccessful.<br><br>${button(portalLink, 'Explore Other Schools')}`
    : `Your application to <strong>${school}</strong> has been updated.<br><br>${button(statusLink, 'Check Status')}`;
  const reference = referenceCode
    ? `<p style="margin:16px 0 0;font-size:13px;color:#666;">Your reference code: <strong style="font-family:monospace;">${escapeHtml(referenceCode)}</strong></p>`
    : '';
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,sans-serif;"><table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:40px 0;"><tr><td align="center"><table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;"><tr><td style="background:#1a73e8;padding:32px 40px;text-align:center;"><h1 style="margin:0;color:#fff;font-size:22px;">School Application System</h1><p style="margin:6px 0 0;color:#d0e8ff;font-size:14px;">${school}</p></td></tr><tr><td style="padding:40px;"><p style="margin:0 0 16px;font-size:16px;color:#333;">Dear <strong>${escapeHtml(applicantName || 'Applicant')}</strong>,</p><div style="font-size:15px;color:#444;line-height:1.7;">${message}</div>${reference}<hr style="border:none;border-top:1px solid #eee;margin:32px 0;"><p style="margin:0;font-size:13px;color:#888;">This is an automated message — please do not reply.</p></td></tr></table></td></tr></table></body></html>`;
  return { subject, html };
}

module.exports = { escapeHtml, buildStatusEmail };
