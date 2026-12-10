// The signed-in admin, checked once per page and shared by everything on it.
//
//   const session = await requireAdmin();
//   session -> { uid, email, name, role, status, office, officeId, photoURL }
//
// Rules (same on every page): signed out -> login page; signed in but no admin
// record, pending or deactivated -> signed out, login page says why; a normal
// admin on a Super Admin page -> where shell.js says. If the admin record cannot
// be read (offline, Firestore unreachable) the admin is NOT signed out: the last
// confirmed session is used, or the page offers to try again.
import { auth, db, clearLocalData } from './firebase.js';
import { signOut as firebaseSignOut } from './sdk/auth.js';
import { doc, getDoc, collection, query, where, limit, getDocs } from './sdk/firestore.js';
import { clearCache } from './cache.js';

const shell = window.GaBayan;
const FRESH_MS = 10 * 60 * 1000; // a cached session this recent is used while it is re-checked

let current = null;
const listeners = new Set();

export function getSession() {
  return current;
}

// Called with the session now and whenever it changes (e.g. after the background re-check).
export function onSession(callback) {
  listeners.add(callback);
  if (current) callback(current);
  return () => listeners.delete(callback);
}

function publish(session) {
  current = session;
  shell.applySession(session);
  listeners.forEach((cb) => cb(session));
}

// Waits until Firebase Auth has restored the saved sign-in (if any), then returns the user.
async function firstAuthState() {
  await auth.authStateReady();
  return auth.currentUser;
}

// Only these mean "this account may not read its admin record"; anything else
// (network, unavailable, timeouts) is a passing problem and must not sign anyone out.
function isDenied(error) {
  return error?.code === 'permission-denied' || error?.code === 'unauthenticated';
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadSessionWithRetry(user, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await loadSession(user);
    } catch (error) {
      if (isDenied(error) || attempt >= attempts) throw error;
      await wait(700 * attempt);
    }
  }
}

// Office ID for an admin's office name (admins are linked to offices by name).
async function officeIdFor(officeName) {
  if (!officeName) return '';
  const snap = await getDocs(query(collection(db, 'offices'), where('office_name', '==', officeName), limit(1)));
  return snap.empty ? '' : snap.docs[0].id;
}

// Reads admin/{uid} and builds the session (null = not an admin).
export async function loadSession(user) {
  const snap = await getDoc(doc(db, 'admin', user.uid));
  if (!snap.exists()) return null;
  const data = snap.data() || {};
  const previous = shell.readSession();
  const office = data.admin_office || '';
  const reuseOffice = previous && previous.uid === user.uid && previous.office === office && previous.officeId;
  return {
    uid: user.uid,
    email: user.email || data.email || '',
    name: data.full_name || user.displayName || user.email || 'Admin',
    role: data.role === 'super_admin' ? 'super_admin' : 'admin',
    status: data.status || 'pending',
    office,
    officeId: reuseOffice ? previous.officeId : (data.role === 'super_admin' ? '' : await officeIdFor(office)),
    photoURL: user.photoURL || '',
    savedAt: Date.now()
  };
}

function go(url) {
  location.replace(url);
  return new Promise(() => {}); // the page is leaving; never resolve
}

// Where this admin may not stay, or null if the page is fine.
function redirectFor(session, { superAdminOnly }) {
  if (!session || session.status !== 'active') return 'login.html';
  const page = shell.currentPage();
  const target = shell.SUPER_ADMIN_PAGES[page];
  const needsSuper = superAdminOnly || target !== undefined;
  if (needsSuper && session.role !== 'super_admin') {
    return target === 'office' ? shell.officeHref(session) : (target || 'dashboard.html');
  }
  return null;
}

// Why an account may not use the admin panel (shown by the login page), or null.
function deniedReason(session) {
  if (!session) return 'not-admin';
  if (session.status === 'active') return null;
  return session.status === 'deactivated' ? 'deactivated' : 'pending';
}

async function leave(session, { superAdminOnly = false } = {}) {
  const reason = deniedReason(session);
  if (reason) {
    await signOut({ redirect: false });
    return go('login.html?denied=' + reason);
  }
  return go(redirectFor(session, { superAdminOnly }) || 'dashboard.html');
}

// Re-checks in the background (used after starting from the cached session).
function recheck(user, cached, superAdminOnly) {
  return loadSessionWithRetry(user).then((fresh) => {
    if (redirectFor(fresh, { superAdminOnly })) return leave(fresh, { superAdminOnly });
    if (JSON.stringify({ ...fresh, savedAt: 0 }) !== JSON.stringify({ ...cached, savedAt: 0 })) publish(fresh);
    else shell.saveSession({ ...cached, savedAt: Date.now() });
  }).catch((error) => {
    if (isDenied(error)) return leave(null);
    console.warn('[session] background check failed:', error);
    // Offline: check again once the connection is back.
    window.addEventListener('online', () => recheck(user, cached, superAdminOnly), { once: true });
  });
}

// The admin record could not be read and there is no confirmed session to fall back on.
// Keep the admin signed in and let them retry instead of bouncing to the login page.
function showVerifyError() {
  const root = document.documentElement;
  root.classList.remove('auth-checking');
  root.classList.add('auth-failed');
  const gate = document.createElement('div');
  gate.className = 'auth-gate';
  gate.setAttribute('role', 'alert');
  gate.innerHTML =
    '<div class="auth-gate-card">' +
      '<h1>Could not verify your account</h1>' +
      '<p>GaBayan could not reach the server to confirm your admin access. Check your internet connection and try again.</p>' +
      '<div class="auth-gate-actions">' +
        '<button type="button" class="btn btn-secondary" data-signout>Sign Out</button>' +
        '<button type="button" class="btn btn-primary" data-retry>Try Again</button>' +
      '</div>' +
    '</div>';
  gate.querySelector('[data-retry]').addEventListener('click', () => location.reload());
  gate.querySelector('[data-signout]').addEventListener('click', () => signOut());
  document.body.appendChild(gate);
  window.addEventListener('online', () => location.reload(), { once: true });
  return new Promise(() => {}); // the page does not start
}

// Waits for the signed-in admin and enforces page access. Resolves with the session.
// A recent cached session lets the page start immediately; it is re-checked in the
// background and the page is left if access was revoked meanwhile.
export async function requireAdmin({ superAdminOnly = false } = {}) {
  const user = await firstAuthState();
  if (!user) return go('login.html');

  // shell.js keeps only a small hint (no email) in sessionStorage; the email comes from Firebase Auth.
  const hint = shell.readSession();
  const cached = hint && hint.uid === user.uid ? { ...hint, email: user.email || '' } : null;
  if (cached && cached.uid === user.uid && Date.now() - (cached.savedAt || 0) < FRESH_MS && !redirectFor(cached, { superAdminOnly })) {
    publish(cached);
    recheck(user, cached, superAdminOnly);
    return cached;
  }

  let session;
  try {
    session = await loadSessionWithRetry(user);
  } catch (error) {
    if (isDenied(error)) return leave(null);
    console.error('[session] could not load the admin record:', error);
    // Not reachable right now: an older confirmed session for this same account
    // still lets the page open (Firestore rules guard the data), re-checked when online.
    if (cached && cached.uid === user.uid && !redirectFor(cached, { superAdminOnly })) {
      publish(cached);
      recheck(user, cached, superAdminOnly);
      return cached;
    }
    return showVerifyError();
  }
  const redirect = redirectFor(session, { superAdminOnly });
  if (redirect) return leave(session, { superAdminOnly });
  publish(session);
  return session;
}

// Signs out, forgets everything cached on this computer, then goes to the login page.
export async function signOut({ redirect = true } = {}) {
  shell.saveSession(null);
  clearCache();
  try {
    ['docsEase_avatar', 'docsEase_name', 'docsEase_role'].forEach((k) => localStorage.removeItem(k));
    sessionStorage.removeItem('docsease_role_hint');
  } catch { /* storage unavailable */ }
  try {
    await firebaseSignOut(auth);
  } catch (error) {
    console.error('[session] sign out failed:', error);
  }
  await clearLocalData();
  if (redirect) location.replace('login.html');
}