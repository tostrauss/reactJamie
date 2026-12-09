import axios from 'axios';
import i18n from '../i18n';
import { isNative, isNativeIOS, isTWA, NATIVE_API_ORIGIN } from './platform';
import { clearAllOnboardingDrafts } from './onboardingDraft';
import { readAttribution } from './attribution';

// ==========================================
// AXIOS INSTANCE SETUP
// ==========================================

// Native: NEVER use a relative base — the WebView origin is served locally by
// Capacitor, so relative /api calls get index.html back (see NATIVE_API_ORIGIN
// in platform.js for the App-Review incident). Web keeps the same-origin path.
const API_URL = isNative()
  ? `${NATIVE_API_ORIGIN}/api`
  : (import.meta.env.VITE_API_URL || '/api');

const axiosInstance = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json'
  },
  timeout: 10000,
  withCredentials: true, // send httpOnly auth cookie on every request
});

// In-memory token — set by AuthContext after login/refresh (never stored in localStorage)
let _memToken = null;
export const setMemToken = (t) => { _memToken = t; };
export const clearMemToken = () => { _memToken = null; };

// Request Interceptor — adds Authorization header for Socket.IO compat + Capacitor native fallback.
// REST calls are also covered by the httpOnly auth_token cookie sent automatically.
axiosInstance.interceptors.request.use(
  (config) => {
    if (_memToken) {
      config.headers.Authorization = `Bearer ${_memToken}`;
    }
    // Mark requests coming from the installed native app. The backend exempts
    // native traffic from the DACH registration geofence: anyone who installed
    // JAMIE from the App Store / Play Store is a target user regardless of
    // country, and store reviewers sit outside Austria — a 403 on /register
    // reads as "the app is broken" (App Review 2.1). The web PWA sends no such
    // header and keeps its Austria-only signup gate.
    if (isNative()) {
      config.headers['X-Client-Platform'] = isNativeIOS() ? 'ios' : 'android';
    } else if (isTWA()) {
      // Play-TWA marker for the SERVER-side payments backstop ONLY (store
      // billing policy — no Stripe checkout inside the Play app). Deliberately
      // a SEPARATE header from X-Client-Platform: that one also grants the
      // native geofence exemption, and the TWA's signup-gate behavior must
      // not change as a side effect of the payments launch.
      config.headers['X-Client-Shell'] = 'twa';
    }
    // App language for server-initiated pushes (login/refresh persist it to
    // users.locale). The APP language, not Accept-Language — the device may be
    // set to English while the user reads JAMIE in German.
    const lang = i18n.resolvedLanguage || i18n.language;
    if (lang) config.headers['X-App-Locale'] = lang;
    return config;
  },
  (error) => Promise.reject(error)
);

// Retry logic with exponential backoff.
//
// ONE retry, not three (audit 2026-09-15, finding 9). A single retry recovers
// the mobile blip this exists for; a third and fourth attempt only adds load.
// At MAX_RETRIES=3 one logical GET became FOUR requests, and Home fires five
// parallel GETs per feed load — so 10 000 viewers arriving at once generated
// 200 000 requests instead of 50 000, precisely while the backend was already
// over capacity. The file already argues this exact hazard for 429 below; the
// guard was on the least likely spike signal, while the dominant ones under
// load (request timeouts and 5xx) got the full amplification.
const MAX_RETRIES = 1;
const RETRY_DELAY = 1000;
// Total wall-clock a single logical request may spend retrying. Without it the
// user stared at a skeleton for up to ~47 s before any error surfaced, which
// reads as a hang rather than an outage.
const RETRY_DEADLINE_MS = 15_000;

const SAFE_METHODS = new Set(['get', 'head', 'options']);

// ── Circuit breaker ────────────────────────────────────────────────────────
// The backpressure the 429 comment below argues for, applied to the branch
// that actually fires under overload. Once enough retry-eligible failures land
// in a short window, stop retrying entirely for a cool-off: every component
// surfaces its error immediately instead of each client independently
// hammering a struggling backend. The first success closes it again.
const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 10_000;
const BREAKER_COOLDOWN_MS = 30_000;
let _breakerFailures = [];
let _breakerOpenUntil = 0;

const breakerIsOpen = () => Date.now() < _breakerOpenUntil;

const breakerRecordFailure = () => {
  const now = Date.now();
  _breakerFailures = _breakerFailures.filter((t) => now - t < BREAKER_WINDOW_MS);
  _breakerFailures.push(now);
  if (_breakerFailures.length >= BREAKER_THRESHOLD) {
    _breakerOpenUntil = now + BREAKER_COOLDOWN_MS;
    _breakerFailures = [];
    console.warn('[api] too many failures — pausing retries for 30s');
  }
};

const breakerRecordSuccess = () => {
  _breakerFailures = [];
  _breakerOpenUntil = 0;
};

/** Test hook. */
export const _resetApiBreaker = () => { _breakerFailures = []; _breakerOpenUntil = 0; };

const shouldRetry = (error) => {
  // A CANCELED request (aborted by the caller — e.g. the debounced Friends
  // search aborting the previous keystroke) has no response, so it used to be
  // treated as a network error and "retried" 3×, each rejecting instantly but
  // still sleeping ~1+2+4s between attempts — which delayed the superseded
  // request's settle and glitched the search spinner. Never retry a cancel.
  if (error.code === 'ERR_CANCELED' || error.name === 'CanceledError') return false;
  // Never retry non-idempotent methods — prevents double billing, double messages, etc.
  const method = error.config?.method?.toLowerCase();
  if (!SAFE_METHODS.has(method)) return false;
  if (!error.response) return true; // Network error / timeout
  const status = error.response.status;
  // 429 is deliberately NOT retried: the server explicitly asked us to back
  // off, and thousands of clients auto-retrying into a rate-limited backend
  // is a self-reinforcing load multiplier at exactly the wrong moment
  // (TV-spike scenario). The component surfaces the error instead.
  return status === 408 || status >= 500;
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Single-flight session refresh (audit 2026-09-02, risk #7): the mount
// restore and the online-flip restore can race each other — every caller
// shares ONE in-flight POST /auth/refresh so the cookie is never rotated
// twice concurrently. (A 401-interceptor "refresh-and-retry" was reviewed
// and removed: /auth/refresh authenticates with the SAME cookie as the
// failing request, so it can never succeed where the request just 401'd.)
let _refreshInFlight = null;
const refreshRequestOnce = () => {
  if (!_refreshInFlight) {
    _refreshInFlight = axiosInstance.post('/auth/refresh', {})
      .finally(() => { _refreshInFlight = null; });
  }
  return _refreshInFlight;
};

// Response Interceptor - Handle errors + retry
axiosInstance.interceptors.response.use(
  (response) => { breakerRecordSuccess(); return response; },
  async (error) => {
    const config = error.config;

    // A server-set Retry-After wins over our own exponential schedule, so
    // this is checked BEFORE the generic retry below (503 is also a 5xx and
    // would otherwise be paced by us instead of by the server that is
    // shedding load). 429 is never generically retried at all — see
    // shouldRetry. The pacing is the server's, applied once: the
    // pacing is the server's, applied once. The upload admission gate answers
    // this way when it is shedding load, and a client that ignored it would
    // retry straight back into the queue it was just turned away from.
    const retryAfterSec = Number(error.response?.headers?.['retry-after']);
    if ((error.response?.status === 429 || error.response?.status === 503) && config && !config._retried429
        && SAFE_METHODS.has((config.method || '').toLowerCase())
        && Number.isFinite(retryAfterSec) && retryAfterSec >= 0 && retryAfterSec <= 5) {
      config._retried429 = true;
      await sleep(retryAfterSec * 1000 + Math.random() * 250);
      return axiosInstance(config);
    }

    if (shouldRetry(error) && config) {
      breakerRecordFailure();
      if (!config._retryCount) config._retryCount = 0;
      // Stamp the budget on the FIRST failure, so the ceiling covers the whole
      // chain rather than each attempt separately.
      if (!config._retryDeadline) config._retryDeadline = Date.now() + RETRY_DEADLINE_MS;
    }

    if (shouldRetry(error) && config
        && config._retryCount < MAX_RETRIES
        && !breakerIsOpen()
        && Date.now() < config._retryDeadline) {
      config._retryCount += 1;
      const delay = RETRY_DELAY * Math.pow(2, config._retryCount - 1) + Math.random() * 500;
      await sleep(delay);
      return axiosInstance(config);
    }

    // 429: never exponential-hammered (audit risk #11) — but ONE respectful
    // retry, only when the server itself says how long to wait (Retry-After
    // ≤ 5s, GETs only), keeps a cold-launch parallel burst from surfacing
    // errors while still never amplifying a struggling backend: the pacing
    // is the server's, applied once.
    // 401 handling — clear in-memory token and redirect to login.
    // IMPORTANT: a 401 from an auth attempt (wrong password, etc.) is an
    // EXPECTED response, NOT an expired session. Skip the redirect/token-clear
    // for those so the page never reloads — the calling component shows the
    // error itself. Otherwise the reload wiped the "Passwort falsch" message
    // before the user could see it.
    const reqUrl = error.config?.url || '';
    const isAuthAttempt = /\/auth\/(login|register|google|refresh|apple)/.test(reqUrl);

    // Guest dead-end rescue: a guest who taps an account-only WRITE action
    // (create club, upload photo, create event, join…) gets a 401 "Guest access
    // is disabled" from the backend. Left alone the calling screen shows that
    // raw English error and the user is stuck (a club partner hit exactly this).
    // Bounce them to registration with a flag the auth screen surfaces, so the
    // dead-end becomes a clear "create a free account to continue" path. Scoped
    // to write methods so background GETs never yank a browsing guest away.
    const reqMethod = (error.config?.method || '').toLowerCase();
    const isWriteMethod = !SAFE_METHODS.has(reqMethod);
    if (!isAuthAttempt && isWriteMethod && error.response?.status === 401 && _memToken === 'guest_token') {
      try { sessionStorage.setItem('jamie_guest_blocked', '1'); } catch { /* private mode */ }
      const publicPaths = ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email'];
      if (!publicPaths.some(p => window.location.pathname === p || window.location.pathname.startsWith(p + '/'))) {
        window.location.href = '/register';
      }
      return Promise.reject(error);
    }

    if (!isAuthAttempt && error.response?.status === 401 && _memToken !== 'guest_token') {
      clearMemToken();
      // Also drop the cached user, else the next load repopulates `user` from
      // localStorage, AuthRoute bounces /login → /home, GETs fire with the dead
      // cookie, 401 again → a redirect loop that flashed Home/login repeatedly.
      try { localStorage.removeItem('jamie_user'); } catch { /* private mode */ }
      // Same as AuthContext.clearAuth: a half-finished onboarding must not
      // outlive the session (this hard redirect never reaches clearAuth).
      clearAllOnboardingDrafts();
      const publicPaths = ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email'];
      if (!publicPaths.some(p => window.location.pathname === p || window.location.pathname.startsWith(p + '/'))) {
        window.location.href = '/login';
      }
    }
    return Promise.reject(error);
  }
);

// ==========================================
// AUTH API
// ==========================================

// B08 (Tobi, 09.12.2026): Herkunft der Registrierung (erste Berührung). Leer
// ohne Analytics-Zustimmung; der Server speichert sie nur bei neuen Konten.
const withAttribution = () => {
  const attribution = readAttribution();
  return attribution ? { attribution } : {};
};

export const auth = {
  // `gender` (optional, trailing so every older caller keeps its exact body):
  // Register asks it since the 11.10.2026 rework. Sent only when chosen — an
  // older server ignores the unknown field, the new one validates it.
  register: (email, password, name, referral_code, date_of_birth, gender) =>
    axiosInstance.post('/auth/register', {
      email, password, name, date_of_birth,
      ...(referral_code ? { referral_code } : {}),
      ...(gender ? { gender } : {}),
      ...withAttribution(),
    }),
  
  login: (email, password) => 
    axiosInstance.post('/auth/login', { email, password }),
  
  getProfile: () => 
    axiosInstance.get('/auth/profile'),
  
  updateProfile: (data) => 
    axiosInstance.put('/auth/profile', data),

  // Privacy preferences (currently just read_receipts). Own route on purpose:
  // a read receipt is not a push preference.
  updatePrivacy: (data) =>
    axiosInstance.put('/auth/privacy', data),
  
  completeOnboarding: (data) =>
    axiosInstance.put('/auth/onboarding', data),

  changePassword: (currentPassword, newPassword) =>
    axiosInstance.put('/auth/password', { currentPassword, newPassword }),

  deleteAccount: (password) =>
    axiosInstance.delete('/auth/account', { data: { password } }),

  exportData: () =>
    axiosInstance.get('/auth/export'),

  forgotPassword: (email) =>
    axiosInstance.post('/auth/forgot-password', { email }),

  resetPassword: (token, newPassword) =>
    axiosInstance.post('/auth/reset-password', { token, newPassword }),

  sendVerification: () =>
    axiosInstance.post('/auth/send-verification'),

  verifyEmail: (token) =>
    axiosInstance.post('/auth/verify-email', { token }),

  sendEmailCode: (email, name) =>
    axiosInstance.post('/auth/send-email-code', { email, name }),

  verifyEmailCode: (email, code) =>
    axiosInstance.post('/auth/verify-email-code', { email, code }),

  googleLogin: (credential) =>
    axiosInstance.post('/auth/google', { credential, ...withAttribution() }),

  // Auth-code redirect flow (no popup — works in the Android TWA/installed
  // PWA where the implicit popup flow dead-ended). redirectUri must be the
  // EXACT value the authorize request was sent with.
  googleLoginCode: (code, redirectUri) =>
    axiosInstance.post('/auth/google/code', { code, redirectUri, ...withAttribution() }),

  // Apple Sign-In. `identity_token` is the JWS from Apple; `user` is
  // populated only on the very first authorization (first-name/last-name) —
  // Apple never sends it again, so we forward it once for account creation.
  appleLogin: (identity_token, user) =>
    axiosInstance.post('/auth/apple', { identity_token, user, ...withAttribution() }),

  refresh: () =>
    axiosInstance.post('/auth/refresh', {}, { _isRefresh: true }),

  logout: () =>
    axiosInstance.post('/auth/logout'),
};

/**
 * Restore session on app startup using the httpOnly auth cookie.
 * Returns a fresh token (for Socket.IO) or null if no session exists.
 */
export const restoreSession = async () => {
  try {
    // Shares the single-flight POST — a mount restore racing an online-flip
    // restore performs ONE cookie rotation, both callers get its result.
    const { data } = await refreshRequestOnce();
    return { token: data.token || null };
  } catch (err) {
    // Distinguish an EXPIRED/invalid cookie (401/403 → clear the session) from a
    // NETWORK failure (offline/flaky launch → keep the cached user; logging them
    // out on a network blip made the whole offline-caching story pointless).
    const status = err?.response?.status;
    return { token: null, unauthorized: status === 401 || status === 403 };
  }
};

// Ask the service worker to drop the runtime API caches — called on login AND
// logout so one account's cached /api responses can never be served to the
// next account on a shared device.
export const clearApiCache = () => {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_API_CACHE' });
  } catch { /* SW not controlling this page yet — nothing cached to leak */ }
};

// ==========================================
// USERS API
// ==========================================

export const users = {
  getById: (id) => 
    axiosInstance.get(`/users/${id}`),
  
  search: (query, config = {}) =>
    axiosInstance.get('/users/search', { params: { q: query }, ...config }),

  // Events someone took part in — id 'me' for the own list (Lea 18.10.2026:
  // it used to be the chat list, so leaving a chat erased the memory).
  getHallOfFame: (id) =>
    axiosInstance.get(`/users/${id}/hall-of-fame`),

  // Own profile only (Tina 22.10.2026): the stats row „Meet-ups | Friends |
  // Memories“ — { available:false } whenever the numbers can't be had.
  getProfileStats: () => axiosInstance.get('/users/me/profile-stats'),
  // „Entfernen“ in the Memories edit mode: out of the own profile grid only
  // (the Explore feeds keep the event); unhide is the undo.
  hideMemory: (groupId) => axiosInstance.post(`/users/me/hall-of-fame/${groupId}/hide`),
  unhideMemory: (groupId) => axiosInstance.delete(`/users/me/hall-of-fame/${groupId}/hide`),
  // „Sortieren“ of the profile's club bubbles (Tina 16.11.2026): the JOINED
  // clubs in bubble order — own ones and unknown ids are skipped server-side.
  // Answers with the list as clubs.getJoined returns it.
  setMyClubOrder: (clubIds) => axiosInstance.put('/users/me/clubs/order', { clubIds }),
};

// ==========================================
// GROUPS API
// ==========================================

// Öffentliche Vorschau ohne Login (B07, Tobi 09.12.2026).
export const publicPreview = {
  group: (id) => axiosInstance.get(`/public/groups/${id}`),
  club: (id) => axiosInstance.get(`/public/clubs/${id}`),
};

export const groups = {
  // Get all groups (type = 'group')
  getAll: (params = {}) => {
    const { search, category, location, upcoming, limit, offset } = params;
    return axiosInstance.get('/groups', { 
      params: { type: 'group', search, category, location, upcoming, limit, offset } 
    });
  },
  
  // Get single group
  getById: (id) => 
    axiosInstance.get(`/groups/${id}`),
  
  // Create new group/club
  create: (data) => {
    // Handle both FormData and plain object
    if (data instanceof FormData) {
      return axiosInstance.post('/groups', data, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
    }
    return axiosInstance.post('/groups', data);
  },
  
  // Update group
  update: (id, data) => 
    axiosInstance.put(`/groups/${id}`, data),
  
  // Delete group
  delete: (id) => 
    axiosInstance.delete(`/groups/${id}`),
  
  // Join group
  join: (id, message) => 
    axiosInstance.post(`/groups/${id}/join`, { message }),
  
  // Leave group
  leave: (id) => 
    axiosInstance.post(`/groups/${id}/leave`),
  
  // Toggle favorite
  toggleFavorite: (id) => 
    axiosInstance.post(`/groups/${id}/favorite`),
  
  // Get user's favorites
  // Explore's Hall of Fame — a dedicated server query. The page used to pull
  // the 50 newest groups and filter for PAST ones client-side, an intersection
  // that empties out as creation volume rises (finding 22). photosOnly: the
  // Memories feed — only cards with a picture (Tina, 22.10.2026).
  getHallOfFame: ({ limit = 30, offset = 0, photosOnly = false } = {}) =>
    axiosInstance.get('/groups/hall-of-fame', {
      params: { limit, offset, ...(photosOnly ? { photos_only: 1 } : {}) },
    }),
  // „Warst du dabei..“: own past events still waiting for the caller's photo.
  getMemoryPrompts: () => axiosInstance.get('/groups/hall-of-fame/prompts'),
  // The Friends tab: the same cards, only events a friend took part in.
  getHallOfFameFriends: ({ limit = 30, offset = 0 } = {}) =>
    axiosInstance.get('/groups/hall-of-fame/friends', { params: { limit, offset } }),

  getFavorites: () =>
    axiosInstance.get('/groups/user/favorites'),

  // Public likes (Hall-of-Fame moments) — distinct from favorites.
  toggleLike: (id) => axiosInstance.post(`/groups/${id}/like`),
  getMyLikes: () => axiosInstance.get('/groups/likes/mine'),

  // Participant photos on a Hall-of-Fame card. The file goes through
  // upload.image first; addPhoto only attaches the returned URL.
  getPhotos: (id) => axiosInstance.get(`/groups/${id}/photos`),
  addPhoto: (id, url) => axiosInstance.post(`/groups/${id}/photos`, { url }),
  deletePhoto: (id, photoId) => axiosInstance.delete(`/groups/${id}/photos/${photoId}`),

  // Get user's joined groups
  // fresh=true bypasses the backend's 15s cache — used by the nav unread
  // badge, which must reflect read markers immediately.
  getJoined: (fresh = false) =>
    axiosInstance.get('/groups/user/joined', { params: fresh ? { fresh: '1' } : {} }),

  // Members' faces for the joined chats without a picture (UI-Paket
  // 30.11.2026): { "<group id>": [{ id, avatar_url }] }. Without ids every
  // such group of the caller; with ids only those (the server checks the
  // membership itself). Read through utils/groupPreviews.js, never per row.
  getJoinedPreviews: (ids) =>
    axiosInstance.get('/groups/user/joined/previews', {
      params: Array.isArray(ids) && ids.length ? { ids: ids.join(',') } : {},
    }),

  // „Demnächst dabei“ in the own profile (Tina 16.11.2026): meetups and club
  // events the user created or was let into, next first, with is_own,
  // can_edit, is_partner and kind — never cached server-side.
  getUpcoming: () =>
    axiosInstance.get('/groups/user/upcoming'),

  // Hide/unhide a group-or-club chat from the chat list (per-user)
  archiveChat: (id, archived) =>
    axiosInstance.put(`/groups/${id}/archive`, { archived }),

  // Mute/unmute push notifications for this group (per-user) — chat-header bell
  setNotifications: (id, muted) =>
    axiosInstance.put(`/groups/${id}/notifications`, { muted }),

  // Get group members
  getMembers: (id) => 
    axiosInstance.get(`/groups/${id}/members`),
  
  // Get categories
  getCategories: () => 
    axiosInstance.get('/groups/categories'),
  
  // Join Requests (for group owners)
  getRequests: (groupId) =>
    axiosInstance.get(`/groups/${groupId}/requests`),

  // All pending requests across every group/club the caller owns or manages —
  // feeds the chat page's aggregated "Anfragen" swipe deck.
  getAllRequests: () =>
    axiosInstance.get('/groups/user/requests'),

  handleRequest: (groupId, requestId, action) =>
    axiosInstance.post(`/groups/${groupId}/requests/${requestId}`, { action }),

  // Bulk accept (Pro "Alle annehmen"). `ids` = the visible/filtered set; the
  // server leaves un-takeable requests (no avatar / group full) pending and
  // returns { acceptedIds, skippedNoAvatar, skippedFull }.
  acceptAllRequests: (groupId, ids) =>
    axiosInstance.post(`/groups/${groupId}/requests/accept-all`, { ids }),

  // Waitlist operations
  joinWaitlist: (id) =>
    axiosInstance.post(`/groups/${id}/waitlist/join`),

  leaveWaitlist: (id) =>
    axiosInstance.post(`/groups/${id}/waitlist/leave`),

  getWaitlist: (id) =>
    axiosInstance.get(`/groups/${id}/waitlist`),

  getWaitlistStatus: (id) =>
    axiosInstance.get(`/groups/${id}/waitlist/status`),

  // Kick/remove member (owner only)
  kickMember: (groupId, userId) =>
    axiosInstance.delete(`/groups/${groupId}/members/${userId}`),

  // Invite a friend directly into the group (owner only)
  invite: (groupId, friendId) =>
    axiosInstance.post(`/groups/${groupId}/invite/${friendId}`),

  // Get member avatars for card display
  getMemberAvatars: (id, limit = 4) =>
    axiosInstance.get(`/groups/${id}/members/avatars`, { params: { limit } })
};

// ==========================================
// CLUBS API
// ==========================================

export const clubs = {
  // Get all clubs
  getAll: (params = {}) => {
    // club_type ('community' | 'official') picks the Entdecken segment. Left
    // out, the server filters on neither and answers with both kinds — which
    // is what every client built before 22.10.2026 expects.
    const { search, category, location, featured, limit, offset, club_type } = params;
    return axiosInstance.get('/clubs', {
      params: { search, category, location, featured, limit, offset, club_type }
    });
  },

  // Admin-curated clubs for the onboarding clubs page, in the admin's order.
  // Bare array (card columns + per-caller is_member / join_request_status).
  // An old server answers via /clubs/:id with an error — callers treat any
  // error, non-array or empty list as "no page".
  getFeatured: () =>
    axiosInstance.get('/clubs/featured'),

  // Get single club
  getById: (id) =>
    axiosInstance.get(`/clubs/${id}`),

  // Create new club
  create: (data) => {
    if (data instanceof FormData) {
      return axiosInstance.post('/clubs', data, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
    }
    return axiosInstance.post('/clubs', data);
  },

  // Update club
  update: (id, data) =>
    axiosInstance.put(`/clubs/${id}`, data),

  // Delete club
  delete: (id) =>
    axiosInstance.delete(`/clubs/${id}`),

  // Join club
  join: (id, message) =>
    axiosInstance.post(`/clubs/${id}/join`, { message }),

  // Leave club
  leave: (id) =>
    axiosInstance.post(`/clubs/${id}/leave`),

  // Toggle favorite
  toggleFavorite: (id) =>
    axiosInstance.post(`/clubs/${id}/favorite`),

  // Get user's favorite clubs
  getFavorites: () =>
    axiosInstance.get('/clubs/user/favorites'),

  // Get user's joined clubs — newest first. Also the profile's „Clubs &
  // Communities“ bubbles (16.11.2026), with is_own, profile_position and
  // pending_request_count; the profile orders them itself.
  getJoined: () =>
    axiosInstance.get('/clubs/user/joined'),

  // Get club members
  getMembers: (id) =>
    axiosInstance.get(`/clubs/${id}/members`),

  // Get categories
  getCategories: () =>
    axiosInstance.get('/clubs/categories'),

  // Join Requests (for club owners)
  getRequests: (clubId) =>
    axiosInstance.get(`/clubs/${clubId}/requests`),

  handleRequest: (clubId, requestId, action) =>
    axiosInstance.post(`/clubs/${clubId}/requests/${requestId}`, { action }),

  // Waitlist operations
  joinWaitlist: (id) =>
    axiosInstance.post(`/clubs/${id}/waitlist/join`),

  leaveWaitlist: (id) =>
    axiosInstance.post(`/clubs/${id}/waitlist/leave`),

  getWaitlist: (id) =>
    axiosInstance.get(`/clubs/${id}/waitlist`),

  getWaitlistStatus: (id) =>
    axiosInstance.get(`/clubs/${id}/waitlist/status`),

  // Kick/remove member (owner only)
  kickMember: (clubId, userId) =>
    axiosInstance.delete(`/clubs/${clubId}/members/${userId}`),

  // Co-managers (owner only) — promote a member to / demote from shared management
  addManager: (clubId, userId) =>
    axiosInstance.post(`/clubs/${clubId}/managers`, { userId }),
  removeManager: (clubId, userId) =>
    axiosInstance.delete(`/clubs/${clubId}/managers/${userId}`),

  // Get member avatars for card display
  getMemberAvatars: (id, limit = 4) =>
    axiosInstance.get(`/clubs/${id}/members/avatars`, { params: { limit } }),

  // Club events
  getEvents: (clubId, past = false) =>
    axiosInstance.get(`/clubs/${clubId}/events`, { params: past ? { past: 'true' } : {} }),
  // Discover events from public clubs (Events feed + Events page)
  discoverEvents: () =>
    axiosInstance.get('/clubs/events/discover'),
  createEvent: (clubId, data) =>
    axiosInstance.post(`/clubs/${clubId}/events`, data),
  updateEvent: (clubId, eventId, data) =>
    axiosInstance.put(`/clubs/${clubId}/events/${eventId}`, data),
  deleteEvent: (clubId, eventId) =>
    axiosInstance.delete(`/clubs/${clubId}/events/${eventId}`),
};

// ==========================================
// MESSAGES API
// ==========================================

export const messages = {
  // "Nachrichteninfo": who has read this group message, who has merely
  // received it. Author-only; the server 403s anyone else.
  getReceipts: (messageId) =>
    axiosInstance.get(`/messages/receipts/${messageId}`),

  // Send message to group chat.
  // opts: { replyToId } to quote an earlier message in the same group;
  //       { messageType: 'voice', durationMs } for a voice note, where
  //       `content` is the URL that upload.voice() just returned.
  send: (groupId, content, opts = {}) =>
    axiosInstance.post('/messages', {
      groupId,
      content,
      ...(opts.replyToId ? { reply_to_id: opts.replyToId } : {}),
      ...(opts.messageType ? { message_type: opts.messageType } : {}),
      ...(opts.durationMs != null ? { duration_ms: opts.durationMs } : {}),
    }),

  // Stamp the chat as read (ChatPage unmount — covers messages that arrived
  // while the chat was open; opening it already stamps via GET)
  markRead: (groupId) =>
    axiosInstance.post(`/messages/${groupId}/read`),
  
  // Get messages for a group. Pass `before` (message id) to load older messages.
  get: (groupId, { limit = 50, before } = {}) =>
    axiosInstance.get(`/messages/${groupId}`, { params: { limit, ...(before ? { before } : {}) } }),
  
  // Delete message
  delete: (messageId) => 
    axiosInstance.delete(`/messages/${messageId}`),

  // Set / replace / clear the caller's emoji reaction on a group message.
  // `emoji: null` removes it. One PUT covers all three because there is only
  // ever ONE reaction per person per message (server enforces it via the
  // table's primary key). Responds with the full fresh summary, which is also
  // what goes out over the socket as `message_reaction`.
  react: (messageId, emoji) =>
    axiosInstance.put(`/messages/${messageId}/reaction`, { emoji: emoji ?? null }),

  // Chat polls (B1). POST/PUT are never auto-retried (SAFE_METHODS), so a
  // poll cannot be created twice by a retry.
  //   createPoll body: { kind: 'date'|'choice', question, multi, options }
  //   votePoll: the COMPLETE desired selection — [] withdraws the vote
  createPoll: (groupId, poll) =>
    axiosInstance.post(`/messages/${groupId}/polls`, poll),
  votePoll: (messageId, choices) =>
    axiosInstance.put(`/messages/${messageId}/poll/vote`, { choices }),
  closePoll: (messageId) =>
    axiosInstance.post(`/messages/${messageId}/poll/close`),
  // Who voted how — only for the poll's creator (Tobi 30.11.2026):
  //   { options: [{ pos, voters: [{ id, name, avatar_url, age }] }], others }
  pollVoters: (groupId, messageId) =>
    axiosInstance.get(`/messages/${groupId}/polls/${messageId}/voters`),
};

// ==========================================
// DIRECT MESSAGES API
// ==========================================

export const directMessages = {
  // Send DM. Same opts as messages.send — see there.
  send: (receiverId, content, opts = {}) =>
    axiosInstance.post('/dm', {
      receiverId,
      content,
      ...(opts.replyToId ? { reply_to_id: opts.replyToId } : {}),
      ...(opts.messageType ? { message_type: opts.messageType } : {}),
      ...(opts.durationMs != null ? { duration_ms: opts.durationMs } : {}),
    }),
  
  // Get conversation with user. Prefer { before: <oldest message id> } for
  // paging — OFFSET drifts when new messages arrive between pages (backend
  // supports both; offset kept for older bundles).
  getConversation: (userId, opts = {}) =>
    axiosInstance.get(`/dm/${userId}`, {
      params: {
        limit: opts.limit ?? 50,
        ...(opts.before ? { before: opts.before } : { offset: opts.offset ?? 0 }),
      },
    }),
  
  // Get all conversations list
  getConversations: () =>
    axiosInstance.get('/dm/conversations'),

  // Hide/unhide a DM conversation from the chat list (per-user)
  archiveConversation: (userId, archived) =>
    axiosInstance.put(`/dm/${userId}/archive`, { archived }),
  
  // Mark as read
  markRead: (userId) =>
    axiosInstance.post(`/dm/${userId}/read`),

  // Admin takedown of a single DM (platform admins only, 403 otherwise).
  // Used by the moderation queue — a 'dm' report has no other enforcement
  // path, and must never be routed through messages.delete, which addresses
  // the unrelated GROUP-chat table.
  deleteMessage: (id) =>
    axiosInstance.delete(`/dm/message/${id}`),

  // Emoji reaction on one DM — see messages.react.
  react: (messageId, emoji) =>
    axiosInstance.put(`/dm/message/${messageId}/reaction`, { emoji: emoji ?? null })
};

// ==========================================
// FRIENDS API
// ==========================================

export const friends = {
  // Get all friends
  getAll: () =>
    axiosInstance.get('/friends'),

  // People from the caller's recent events who aren't friends yet — the
  // „Von deinen letzten Events" suggestions (Tina, 07.11.2026).
  getSuggestions: () =>
    axiosInstance.get('/friends/suggestions'),

  // The new Friends page (Tina, 17.11.2026). „Wo gehen deine Freunde hin?“:
  // coming meetups friends are in, each with my_status member/requested/none.
  getGoing: () =>
    axiosInstance.get('/friends/going'),

  // „Leute, die du kennen könntest“ → { people, has_shared }.
  getPeople: () =>
    axiosInstance.get('/friends/people'),

  // Send friend request
  sendRequest: (userId) =>
    axiosInstance.post('/friends/request', { userId }),

  // Respond to friend request (accept/reject)
  respondRequest: (requestId, action) =>
    axiosInstance.post(`/friends/request/${requestId}`, { action }),

  // Get pending incoming requests
  getPending: () =>
    axiosInstance.get('/friends/requests/pending'),

  // Get sent outgoing requests
  getSent: () =>
    axiosInstance.get('/friends/requests/sent'),

  // Check friendship status with a user
  getStatus: (userId) =>
    axiosInstance.get(`/friends/status/${userId}`),

  // Remove friend
  remove: (friendId) =>
    axiosInstance.delete(`/friends/${friendId}`),

  // Block / unblock
  block: (userId) =>
    axiosInstance.post('/friends/block', { userId }),
  unblock: (userId) =>
    axiosInstance.delete(`/friends/block/${userId}`),
  getBlocked: () =>
    axiosInstance.get('/friends/blocked')
};

// ==========================================
// NOTIFICATIONS API
// ==========================================

export const notifications = {
  getAll: () =>
    axiosInstance.get('/notifications'),

  // The bell on Home → { count } (capped server-side; the badge shows "9+").
  getUnreadCount: () =>
    axiosInstance.get('/notifications/unread-count'),

  // upToId = the newest id the list showed, so a notification that arrives
  // while the list is open stays unread. Without it: everything (old servers
  // ignore the body and do exactly that anyway).
  markRead: (upToId) =>
    axiosInstance.post('/notifications/mark-read', upToId ? { upToId } : {}),

  markSingleRead: (id) => 
    axiosInstance.post(`/notifications/${id}/read`)
};

// ==========================================
// SPOTIFY API
// ==========================================

export const spotify = {
  // config (e.g. { signal }) is forwarded so the caller's AbortController can
  // actually cancel in-flight searches — previously the 2nd arg was dropped.
  search: (query, config = {}) =>
    axiosInstance.get('/spotify/search', { params: { query }, ...config }),
  // opts.native=true → backend uses the Capacitor deep-link redirect_uri
  getAuthUrl: (opts = {}) =>
    axiosInstance.get('/spotify/auth-url', { params: opts.native ? { native: 1 } : {} }),
  handleCallback: (code, state, opts = {}) =>
    axiosInstance.post('/spotify/callback', { code, state, ...(opts.native ? { native: true } : {}) }),
  getTopTracks: (timeRange = 'medium_term', limit = 10) =>
    axiosInstance.get('/spotify/top-tracks', { params: { time_range: timeRange, limit } }),
  getRecentlyPlayed: (limit = 10) =>
    axiosInstance.get('/spotify/recently-played', { params: { limit } }),
  getStatus: () =>
    axiosInstance.get('/spotify/status'),
  disconnect: () =>
    axiosInstance.post('/spotify/disconnect')
};

// ==========================================
// REPORTS API
// ==========================================

export const reports = {
  create: (reported_type, reported_id, reason, details) =>
    axiosInstance.post('/reports', { reported_type, reported_id, reason, details }),

  // Admin moderation queue. Returns { reports, total, counts } where every
  // report carries a resolved `target` (the actual reported user/group/message,
  // not just its id) — see backend utils/reportContext.js.
  list: ({ status = 'pending', limit = 50, offset = 0 } = {}) =>
    axiosInstance.get('/reports', { params: { status, limit, offset } }),

  // pending | reviewed | resolved | dismissed
  setStatus: (id, status) => axiosInstance.patch(`/reports/${id}`, { status }),
};

// ==========================================
// BOOST API
// ==========================================

export const boost = {
  getCredits: () => axiosInstance.get('/boost/credits'),
  getPackages: () => axiosInstance.get('/boost/packages'),
  // Widerruf-eligible boost purchases (Settings → Boost-Käufe).
  getPurchases: () => axiosInstance.get('/boost/purchases'),
  apply: (target_type, target_id, hours = 24) =>
    axiosInstance.post('/boost/apply', { target_type, target_id, hours }),
  createStripeIntent: (package_id) =>
    axiosInstance.post('/boost/stripe/create-intent', { package_id }),
  redeemReferral: (code) =>
    axiosInstance.post('/boost/redeem-referral', { code }),
};

// ==========================================
// FEATURE INTEREST API ("Benachrichtige mich" für Coming-Soon-Features)
// ==========================================

export const featureInterest = {
  get: () => axiosInstance.get('/feature-interest'),
  register: (feature) => axiosInstance.post('/feature-interest', { feature }),
};

// ==========================================
// IN-APP PURCHASE API (RevenueCat/StoreKit, Google Play, runtime config)
// ==========================================

export const iap = {
  // Which purchase paths are live (utils/paymentsConfig.js). Public. The iOS
  // app passes { iap_client } — the server gates the iOS purchase path on it.
  getConfig: (params) => axiosInstance.get('/iap/config', params ? { params } : undefined),
  // After an iOS purchase / restore: server re-reads the RevenueCat entitlement.
  syncRevenueCat: () => axiosInstance.post('/iap/revenuecat/sync'),
  verifyApple: (payload) => axiosInstance.post('/iap/apple/verify', payload),
  restoreApple: (payload) => axiosInstance.post('/iap/apple/restore', payload),
  // Google Play Billing (Android-TWA, utils/playBilling.js):
  // { product_id, purchase_token } / { purchases: [{ product_id, purchase_token }] }
  verifyGoogle: (payload) => axiosInstance.post('/iap/google/verify', payload),
  restoreGoogle: (payload) => axiosInstance.post('/iap/google/restore', payload),
};

// ==========================================
// PUSH API
// ==========================================

export const push = {
  getVapidKey: () => axiosInstance.get('/push/vapid-key'),
  subscribe: (subscription) => axiosInstance.post('/push/subscribe', subscription),
  unsubscribe: (endpoint) => axiosInstance.post('/push/unsubscribe', { endpoint }),
  saveApnsToken: (token) => axiosInstance.post('/push/apns-token', { token }),
  // Native iOS: report permission / registration outcome to the server so a
  // silent failure on the device shows up in Railway logs ([APNs-diag]).
  reportDiagnostics: (payload) => axiosInstance.post('/push/diagnostics', payload),
  // Per-user push preference toggles (Settings → Benachrichtigungen). Server-side
  // flags, so they apply to APNs on iOS too — not just web push.
  updatePreferences: (prefs) => axiosInstance.put('/push/preferences', prefs),
  // → { push_news: boolean | null } — the news & deals opt-in, which is not part
  // of the profile. null = the server cannot store it yet.
  getPreferences: () => axiosInstance.get('/push/preferences'),
};

// ==========================================
// ANALYTICS API
// ==========================================

export const analytics = {
  trackEvent: (event_type, screen_name, duration_ms, metadata, subject_id) =>
    axiosInstance.post('/analytics/event', { event_type, screen_name, duration_ms, metadata, subject_id }),
  suggestCategory: (suggestion) =>
    axiosInstance.post('/analytics/suggest-category', { suggestion }),
};

// ==========================================
// ADMIN API
// ==========================================

export const admin = {
  getStats: () => axiosInstance.get('/admin/stats'),
  // Searchable + paginated user list. Returns { users, total, limit, offset }.
  // pro: true → only users with a live Pro subscription.
  getUsers: ({ limit = 50, offset = 0, search = '', pro = false } = {}) =>
    axiosInstance.get('/admin/users', { params: { limit, offset, search, ...(pro ? { pro: 1 } : {}) } }),
  deleteUser: (id) => axiosInstance.delete(`/admin/users/${id}`),
  // Toggle roles. Send only the fields you want to change, e.g.
  // { is_admin: true } or { is_trusted_user: false }.
  setUserRole: (id, roles) => axiosInstance.patch(`/admin/users/${id}/role`, roles),
  getScreenTime: () => axiosInstance.get('/admin/screen-time'),
  // Per-user memberships + activity (+ registered push devices) for the manage modal.
  getUserDetail: (id) => axiosInstance.get(`/admin/users/${id}/detail`),
  // One test push to every device of the user → { results: [{ id, platform, host, ok, status?, reason?, pruned? }] }
  sendTestPush: (id) => axiosInstance.post(`/admin/users/${id}/push-test`),
  exportUsers: () => axiosInstance.get('/admin/export/users'),
  exportScreens: () => axiosInstance.get('/admin/export/screens'),
  exportSuggestions: () => axiosInstance.get('/admin/export/suggestions'),
  // Club approval queue (#14)
  getPendingClubs: () => axiosInstance.get('/admin/clubs/pending'),
  approveClub: (id) => axiosInstance.post(`/admin/clubs/${id}/approve`),
  rejectClub: (id) => axiosInstance.post(`/admin/clubs/${id}/reject`),
  // Onboarding clubs list (featured_clubs). GET → { clubs, max }; PUT replaces
  // the whole list in exactly the given order ([] clears it) and answers with
  // the same shape. A 404 means an older server — the section hides itself.
  getFeaturedClubs: () => axiosInstance.get('/admin/clubs/featured'),
  setFeaturedClubs: (clubIds) => axiosInstance.put('/admin/clubs/featured', { clubIds }),
  // Community <-> Club reclassifying + the free-text category line (22.10.2026).
  // A 404/503 means an older server — the section hides itself.
  getClubsForAdmin: (search = '') =>
    axiosInstance.get('/admin/clubs', { params: search ? { search } : {} }),
  classifyClub: (id, body) => axiosInstance.post(`/admin/clubs/${id}/classify`, body),
  // Live presence: users with an active Socket.IO connection right now.
  getOnlineUsers: () => axiosInstance.get('/admin/online-users'),
  // Per-club / per-group view rankings (analytics_events.subject_id ⨯ groups)
  // Reversible account freeze — the sanction that lets an admin act on a
  // report without reaching for the irreversible hard delete.
  setUserActive: (id, active) =>
    axiosInstance.patch(`/admin/users/${id}/active`, { active }),
  // Drops a picture that shows no real person; the user is told why.
  removeUserAvatar: (id) => axiosInstance.post(`/admin/users/${id}/remove-avatar`),

  getTopClubs: (days = 30, limit = 20) =>
    axiosInstance.get('/admin/top-clubs', { params: { days, limit } }),
  // Permanent daily growth rollup (DAU/MAU, retention cohorts, engagement).
  // B08: Registrierungen je Quelle/Kampagne (7, 30 oder 90 Tage).
  getSignupSources: (days = 30) =>
    axiosInstance.get('/admin/signup-sources', { params: { days } }),
  // B09: Aktivierungs-Trichter der letzten 8 Registrierungswochen ('*' = alle Quellen).
  getActivation: (source = '*') =>
    axiosInstance.get('/admin/activation', { params: { source } }),
  getGrowth: (days = 90) =>
    axiosInstance.get('/admin/growth', { params: { days } }),

  // Länder-/Städte-Verteilung der Nutzer (Woher kommen die User).
  getUserOrigins: () =>
    axiosInstance.get('/admin/user-origins'),
  // „To-do bis 10.000“: open points of offen.md (+ those done today) →
  // { items: [{ id, title, prio, section, done, doneOn, pr }], open, doneToday, total, url, fetchedAt }.
  getTodo: () => axiosInstance.get('/admin/todo'),
  // „Betrieb“ card (B03): yes/no + numbers about Redis, DB pool, push, moderation …
  getOpsStatus: () => axiosInstance.get('/admin/ops-status'),
  // In-app feedback list. Returns { feedback, total, limit, offset }.
  getFeedback: ({ limit = 50, offset = 0 } = {}) =>
    axiosInstance.get('/admin/feedback', { params: { limit, offset } }),

  // "News an alle" (18.10.2026). Audience → { total, pushOptIn }; list →
  // { news: [...] }; send → { id, recipients, pushRecipients, push }.
  getNewsAudience: () => axiosInstance.get('/admin/news/audience'),
  getNews: () => axiosInstance.get('/admin/news'),
  // The fan-out runs inside the request (it answers with the counts), and
  // every active account gets a row — far past the default 10 s on a large
  // audience. A client-side timeout would not stop the send anyway; the
  // server's double-send guard then refuses the retry.
  sendNews: (news) => axiosInstance.post('/admin/news', news, { timeout: 60000 }),
};

// ==========================================
// FEEDBACK API (in-app "Feedback & Wünsche")
// ==========================================

export const feedback = {
  // category: 'bug' | 'idea' | 'other'; platform: 'web' | 'ios' | 'android'
  submit: (category, message, platform) =>
    axiosInstance.post('/feedback', { category, message, platform }),
};

// ==========================================
// SUBSCRIPTION API
// ==========================================

export const subscription = {
  getStatus: () => axiosInstance.get('/subscription/status'),
  // plan: 'monthly' | 'sixmonth' | 'yearly' (server validates + falls back to monthly)
  create: (plan) => axiosInstance.post('/subscription/create', plan ? { plan } : {}),
  cancel: () => axiosInstance.post('/subscription/cancel'),
  // 14-day right of withdrawal (Widerruf) — immediate cancel + full refund.
  withdraw: () => axiosInstance.post('/subscription/withdraw'),
  // Stripe Billing Portal — returns { url } for browser redirect. Server
  // rejects with 400 + managed_by:'apple' if the user's subscription was
  // bought via Apple IAP (App Store handles that path).
  openPortal: () => axiosInstance.post('/subscription/portal'),
};

// ==========================================
// REVIEWS API
// ==========================================

export const reviews = {
  getPending: () => axiosInstance.get('/reviews/pending'),
  submit: (group_id, attendances) => axiosInstance.post('/reviews', { group_id, attendances }),
  // "Skip" — snooze the auto-popup without writing a review (re-openable later).
  dismiss: (group_id) => axiosInstance.post('/reviews/dismiss', { group_id }),
  // "Didn't take place" — close the review without marking attendance (nobody's
  // badge is affected). If the caller owns the event it stops prompting everyone.
  notHeld: (group_id) => axiosInstance.post('/reviews', { group_id, not_held: true }),
  // Manual re-open: fetch the review payload for one past event (404 if not eligible).
  getForGroup: (group_id) => axiosInstance.get(`/reviews/for-group/${group_id}`),
  // Own Abzeichen-Stufen numbers → { available, step, next_step, confirmed_events,
  // confirmers, tier, next } — step/next_step is the five-step ladder, tier/next
  // the old three-step one kept for app bundles that predate it (18.10.2026).
  // available:false = lookup failed; render nothing rather than "0".
  getMyAttendance: () => axiosInstance.get('/reviews/attendance'),
};

// ==========================================
// UPLOAD API
// ==========================================

export const upload = {
  // purpose: pass 'avatar' for profile photos so the backend runs the
  // solid-colour/near-blank quality gate. Left unset for group/club/event
  // banners, which may legitimately be a flat colour. Appended BEFORE the file
  // so it lands in req.body reliably.
  // Voice message. Its own endpoint, not a `purpose` on image: the audio path
  // runs no sharp, no WebP re-encode and no Sightengine call (that scores
  // images). The longer timeout is for a 2-minute recording on a mobile uplink
  // — the default 10 s would abort a perfectly good upload.
  voice: (blob, durationMs, mimeType) => {
    const ext = /mp4|m4a|aac/i.test(mimeType || '') ? 'm4a'
      : /ogg/i.test(mimeType || '') ? 'ogg' : 'webm';
    const formData = new FormData();
    formData.append('duration_ms', String(Math.round(durationMs || 0)));
    formData.append('audio', blob, `voice.${ext}`);
    return axiosInstance.post('/upload/voice', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60_000,
    });
  },

  image: (file, purpose) => {
    const formData = new FormData();
    if (purpose) formData.append('purpose', purpose);
    formData.append('image', file);
    return axiosInstance.post('/upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000, // uploads need more time than regular API calls
    });
  }
};

// ==========================================
// DEALS / COOPERATIONS API
// ==========================================
// Reads are available to everyone (no Pro gate as of 2026-06-09).
// Write endpoints require admin (enforced on the backend via requireAdmin).
export const deals = {
  getAll: ()        => axiosInstance.get('/deals'),
  getOne: (id)      => axiosInstance.get(`/deals/${id}`),
  // Redemption status / one-shot redeem — caller-scoped.
  getRedemptionStatus: (id) => axiosInstance.get(`/deals/${id}/redemption`),
  redeem:              (id) => axiosInstance.post(`/deals/${id}/redeem`),
  // Admin — includes inactive + expired + redemption_count per row.
  getAllForAdmin:   () => axiosInstance.get('/deals/admin/list'),
  getRedemptions: (id) => axiosInstance.get(`/deals/admin/${id}/redemptions`),
  // "Neue Runde starten": everyone may redeem a 'once' deal again; old
  // redemptions stay in the stats.
  newRound: (id, body = {}) => axiosInstance.post(`/deals/admin/${id}/new-round`, body),
  // Hang a deal on an event (club event or meetup) — dealId null takes it
  // off (P4 v1, 16.11.2026). One deal per event: a second one replaces it.
  // → { group_id, deal_id, deal }; deal null = attached, not visible now.
  setEventDeal: (groupId, dealId) => axiosInstance.put(`/deals/event/${groupId}`, { deal_id: dealId }),
  // Admin — „Im Gruppen-Feed zeigen“ (D-1, 18.11.2026): the CLUB deal on this
  // event shows in the Gruppen feed on the event's day; show=false takes it
  // back. → { group_id, deal_id, in_feed }.
  setEventDealFeed: (groupId, show) => axiosInstance.put(`/deals/event/${groupId}/feed`, { show }),
  // A club's own deals (P4 v2, 16.11.2026) — its owner and co-managers.
  // Listing and deleting are free; creating and editing need JAMIE Pro (or
  // an app admin), else 403 { code: 'PRO_REQUIRED' }. setEventDeal above
  // takes the club's own deals for its own events, too.
  getForClub:    (clubId)               => axiosInstance.get(`/deals/club/${clubId}`),
  createForClub: (clubId, data)         => axiosInstance.post(`/deals/club/${clubId}`, data),
  updateForClub: (clubId, dealId, data) => axiosInstance.put(`/deals/club/${clubId}/${dealId}`, data),
  removeForClub: (clubId, dealId)       => axiosInstance.delete(`/deals/club/${clubId}/${dealId}`),
  create: (data)    => axiosInstance.post('/deals', data),
  update: (id, data)=> axiosInstance.put(`/deals/${id}`, data),
  remove: (id)      => axiosInstance.delete(`/deals/${id}`),
};

// ==========================================
// COMBINED API OBJECT
// ==========================================

// ==========================================
// MAP API
// ==========================================

export const map = {
  getPins: (params) => axiosInstance.get('/map/pins', { params }),
  // Austria geocode verifier — fallback when Google Places shows no dropdown.
  geocode: (q) => axiosInstance.get('/map/geocode', { params: { q } }),
  // Owner-only: pending join requests as map-overlay bubbles
  getRequestBubbles: () => axiosInstance.get('/map/request-bubbles'),
};

// ==========================================
// WAITLIST API (international / geofencing)
// ==========================================
export const waitlist = {
  join:     (email, country) => axiosInstance.post('/waitlist', { email, country }),
  getVotes: ()               => axiosInstance.get('/waitlist/votes'),
};

// ==========================================
// SUGGESTIONS API — personalized groups/clubs
// ==========================================
export const suggestions = {
  get: (params = {}) => axiosInstance.get('/suggestions', { params }),
};

// ==========================================
// Tina-Update 17.11.2026 — their own named exports (not in the objects above,
// not attached to axiosInstance).
// ==========================================
// Partner clubs (Tina 17.11.2026): the free tier of clubs, the partner
// request („JAMIE Anfrage“), the ONE deal of a club event, the admin's list.
// clubs.createEvent / clubs.updateEvent and admin.classifyClub stay as they
// are — they simply carry the new fields (deal, is_paid_partner).
// A component that existing pages render calls these inside try/catch (or
// Promise.resolve().then(…).catch(…)): tests that mock this module without
// partnerApi must keep working.
export const partnerApi = {
  getEventQuota:   (clubId)                => axiosInstance.get(`/clubs/${clubId}/event-quota`),
  requestPartner:  (clubId, data)          => axiosInstance.post(`/clubs/${clubId}/partner-request`, data),
  getEventExtras:  (clubId, eventId)       => axiosInstance.get(`/clubs/${clubId}/events/${eventId}/extras`),
  saveEventDeal:   (clubId, eventId, data) => axiosInstance.put(`/clubs/${clubId}/events/${eventId}/deal`, data),
  removeEventDeal: (clubId, eventId)       => axiosInstance.delete(`/clubs/${clubId}/events/${eventId}/deal`),
  getPartnerLeads: ()                      => axiosInstance.get('/admin/partner-leads'),
};

// After the event (Tina 17.11.2026): the friends list („Connect“) and „Wie
// war’s bei X?“ (stars + feedback), plus the admin list of the ratings.
export const postEventApi = {
  getConnectPending: () => axiosInstance.get('/reviews/connect/pending'),
  dismissConnect: (group_id) => axiosInstance.post('/reviews/connect/dismiss', { group_id }),
  getRatingsPending: () => axiosInstance.get('/reviews/ratings/pending'),
  submitRating: (group_id, stars, feedback) => axiosInstance.post('/reviews/ratings', { group_id, stars, feedback }),
  dismissRating: (group_id) => axiosInstance.post('/reviews/ratings/dismiss', { group_id }),
  getRatingsAdmin: (params = {}) => axiosInstance.get('/reviews/ratings/admin', { params }),
};

// A community without its first meetup (Tina 17.11.2026): the card on the
// home screen.
export const communityNudgeApi = {
  getMine: () => axiosInstance.get('/users/me/community-nudges'),
  dismiss: (clubId) => axiosInstance.post(`/users/me/community-nudges/${clubId}/dismiss`),
};

// „Freunde einladen“ nach dem ersten besuchten Treffen (B18, 09.12.2026).
export const inviteHintApi = {
  getMine: () => axiosInstance.get('/users/me/invite-hint'),
  dismiss: () => axiosInstance.post('/users/me/invite-hint/dismiss'),
};

// Attach modules to instance for convenience
axiosInstance.auth = auth;
axiosInstance.users = users;
axiosInstance.groups = groups;
axiosInstance.clubs = clubs;
axiosInstance.messages = messages;
axiosInstance.directMessages = directMessages;
axiosInstance.friends = friends;
axiosInstance.notifications = notifications;
axiosInstance.spotify = spotify;
axiosInstance.upload = upload;
axiosInstance.reports = reports;
axiosInstance.boost = boost;
axiosInstance.push = push;
axiosInstance.map      = map;
axiosInstance.waitlist = waitlist;
axiosInstance.deals    = deals;
axiosInstance.suggestions = suggestions;

// Export the instance as 'api'
export const api = axiosInstance;

// Default export
export default api;