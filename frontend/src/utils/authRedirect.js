import { safeStorage } from './safeStorage';

// ==========================================
// Where a freshly authenticated user lands
// ==========================================
// ONE answer shared by every place that moves a user right after sign-in:
// AuthRoute's redirect (App.jsx), Register's own navigate and GoogleCallback.
//
// Why it has to be one answer (the 10.10.2026 sign-up race): react-router v7
// wraps every navigation in startTransition, while the setUser that a
// successful register()/googleLogin fires renders at default priority. That
// render reached AuthRoute while the router still said /register, AuthRoute
// redirected to /home, and Register's navigate('/onboarding') of the same tick
// lost — a brand-new account skipped onboarding (and the avatar nudge armed
// itself on /home). Timing tricks can't fix that ordering; agreeing on the
// target can: whichever navigation wins, it goes to the same place.
//
// newUserAware: only the sign-UP entry points (/register, the Google redirect
// landing) send an unfinished account into onboarding. /login keeps /home —
// a returning user with an unfinished profile gets Home's banner instead of
// being forced into the wizard.
//
// `=== false`, not falsy: a guest, a user object from an old cached session
// or an older server without the field must keep the old /home behaviour.
//
// Tobi 09.12.2026 (B04): ein geteilter Link (/group/42 …) ging nach Login/
// Registrierung verloren. Das Ziel liegt in safeStorage (überlebt Google-
// Redirect und E-Mail-Bestätigung): Bekannte landen dort, Neue gehen erst
// durchs Onboarding (dessen Ende liest das Ziel wieder aus).
export const PENDING_TARGET_KEY = 'jamie_post_auth_target';
export const PENDING_TARGET_TTL_MS = 60 * 60 * 1000; // 1 Stunde

// Nur interne Pfade: beginnt mit "/", kein "//" oder "/\\" (protokollrelativ),
// kein Schema, keine Steuerzeichen — sonst offener Redirect. Auth- und
// Startseiten sind kein sinnvolles Ziel.
export function isSafeTarget(path) {
  if (typeof path !== 'string' || path.length > 500) return false;
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return false;
  if (path.includes('\\') || [...path].some((c) => c.charCodeAt(0) < 32) || /^\/[a-z][a-z0-9+.-]*:/i.test(path)) return false;
  const base = path.split(/[?#]/)[0];
  return !['/', '/home', '/login', '/register', '/onboarding', '/onboarding/clubs', '/welcome'].includes(base)
    && !base.startsWith('/auth/');
}

export function savePendingTarget(path, now = Date.now()) {
  if (!isSafeTarget(path)) return false;
  safeStorage.setItem(PENDING_TARGET_KEY, JSON.stringify({ path, at: now }));
  return true;
}

export function peekPendingTarget(now = Date.now()) {
  const raw = safeStorage.getItem(PENDING_TARGET_KEY);
  if (!raw) return null;
  try {
    const { path, at } = JSON.parse(raw);
    if (typeof at === 'number' && now - at <= PENDING_TARGET_TTL_MS && isSafeTarget(path)) return path;
  } catch { /* kaputt → verwerfen */ }
  safeStorage.removeItem(PENDING_TARGET_KEY);
  return null;
}

export function clearPendingTarget() {
  safeStorage.removeItem(PENDING_TARGET_KEY);
}

// Liest und löscht das Ziel (Ende des Onboardings).
export function takePendingTarget() {
  const path = peekPendingTarget();
  clearPendingTarget();
  return path;
}

export function postAuthPath(user, { newUserAware = false } = {}) {
  if (newUserAware && user?.onboarding_completed === false) return '/onboarding';
  return peekPendingTarget() || '/home';
}

export default postAuthPath;
