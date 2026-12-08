// Tests for statusEmail.js — run with:  npm test   (from backend/)

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { escapeHtml, buildStatusEmail } = require('../statusEmail');

const PORTAL = 'https://school.example';

describe('escapeHtml', () => {
  test('turns the five HTML special characters into entities', () => {
    assert.equal(escapeHtml(`<a href="x">Tom & 'Jerry'</a>`), '&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;');
  });

  test('leaves ordinary names alone and handles empty values', () => {
    assert.equal(escapeHtml('Nomsa Dlamini'), 'Nomsa Dlamini');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
  });
});

describe('buildStatusEmail', () => {
  test('a name containing HTML shows as text, not as a link', () => {
    const { html } = buildStatusEmail({
      applicantName: '<a href="https://evil.example">Click here</a>',
      schoolName: 'Banqobile <b>High</b>', status: 'approved', referenceCode: 'ABC123DEF456', portalLink: PORTAL,
    });
    assert.ok(!html.includes('https://evil.example">'), 'the injected link survived');
    assert.ok(html.includes('&lt;a href=&quot;https://evil.example&quot;&gt;Click here&lt;/a&gt;'));
    assert.ok(html.includes('Banqobile &lt;b&gt;High&lt;/b&gt;'));
  });

  test('"Accept Your Offer" links straight to the application by reference code', () => {
    const { subject, html } = buildStatusEmail({ applicantName: 'Nomsa', schoolName: 'Banqobile', status: 'approved', referenceCode: 'ABC123DEF456', portalLink: PORTAL });
    assert.equal(subject, 'Application Approved – Banqobile');
    assert.ok(html.includes(`href="${PORTAL}/applicant-dashboard?applicationId=ABC123DEF456"`));
    assert.ok(html.includes('Accept Your Offer'));
    assert.ok(html.includes('ABC123DEF456</strong>'), 'reference code not shown');
  });

  test('without a reference code it links to the status check page (not the old, missing /check-status)', () => {
    const { html } = buildStatusEmail({ applicantName: 'Nomsa', schoolName: 'Banqobile', status: 'accepted', portalLink: PORTAL });
    assert.ok(html.includes(`href="${PORTAL}/login-applicant"`));
    assert.ok(!html.includes('/check-status'));
  });

  test('a rejection points to other schools', () => {
    const { subject, html } = buildStatusEmail({ applicantName: 'Nomsa', schoolName: 'Banqobile', status: 'rejected', referenceCode: 'X', portalLink: PORTAL });
    assert.equal(subject, 'Application Outcome – Banqobile');
    assert.ok(html.includes('Explore Other Schools'));
  });
});
