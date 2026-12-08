// What an applicant used to find their applications (ID number + email),
// remembered for this browser tab only. sessionStorage is cleared when the tab
// closes, and keeping it out of the URL keeps the ID number and email out of
// browser history and server logs.
//
// The old "nationalId" key is kept too: the Navbar uses it to show
// "My Application" / "Logout" for applicants.

const KEY = 'applicantLookup';

export function saveApplicantLookup({ nationalId, email }) {
  sessionStorage.setItem(KEY, JSON.stringify({ nationalId, email }));
  sessionStorage.setItem('nationalId', nationalId);
}

export function loadApplicantLookup() {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return v?.nationalId && v?.email ? v : null;
  } catch {
    return null;
  }
}

export function clearApplicantLookup() {
  sessionStorage.removeItem(KEY);
  sessionStorage.removeItem('nationalId');
}
