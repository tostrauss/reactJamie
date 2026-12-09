import db from '../config/database.js';
import { deletePartnerLeadsOfUser } from '../utils/partnerLeads.js';
import { isSafeImageUrl } from '../utils/safeUrl.js';
// @node-rs/bcrypt, NOT bcryptjs: the pure-JS implementation hashed on the
// main thread (~310ms CPU per op at cost 12) and capped the whole instance at
// ~3 auth ops/sec — the most likely way a TV-spike takes chat/sockets down
// with it. The Rust binding runs on the libuv threadpool (see Dockerfile
// UV_THREADPOOL_SIZE), ships musl prebuilds for the alpine image, and both
// directions of hash compatibility with the existing $2a$ hashes are verified.
// Behavior delta: compare() REJECTS on a malformed stored hash instead of
// resolving false — every call site guards null and catches to false.
import bcrypt from '@node-rs/bcrypt';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { generateToken, setAuthCookie, clearAuthCookie } from '../middleware/auth.js';
import { revokeUserSessions } from '../socket.js';
import { sendPasswordResetEmail, sendVerificationEmail, sendOTPEmail } from '../utils/email.js';
import { REFERRAL_CREDITS_ENABLED } from '../config/features.js';
import { saveSignupSource } from '../utils/signupSource.js';
import { normalizeLocale } from '../utils/pushLocale.js';
import { checkTextSafety } from '../config/moderation.js';
import { checkImageQuality } from '../config/imageProcessor.js';
import { getObjectFromCloud, isCloudStorageEnabled } from '../config/storage.js';
import { readFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { POLL_SQL } from '../utils/polls.js';
import {
  GENDER_VALUES, checkAdultDob, healOnboardingFlag,
} from '../utils/profileCompleteness.js';
import {
  parseMotivations, saveMotivations, MOTIVATIONS_SELECT, MOTIVATIONS_INVALID,
} from '../utils/motivations.js';

const __authDir = path.dirname(fileURLToPath(import.meta.url));

// Same-origin uploaded image (mirrors the first branch of isSafeImageUrl).
const isSameOriginUpload = (u) => typeof u === 'string' && /^\/(?:media|uploads)\/[^/\\]/.test(u);

const streamToBuffer = (stream) => new Promise((resolve, reject) => {
  const chunks = [];
  stream.on('data', (c) => chunks.push(c));
  stream.on('end', () => resolve(Buffer.concat(chunks)));
  stream.on('error', reject);
});

// Server-side avatar quality backstop. The /upload route only runs the
// solid-colour/near-blank entropy gate when the client sends purpose:'avatar'
// (added 2026-08-27), so older shipped builds — notably iOS binaries in the
// field — skip it. Re-fetch the STORED avatar here and run the same gate when a
// user sets/changes their photo, so the rule holds regardless of app version.
// Fails OPEN on any fetch/analyse error — a storage hiccup must never block a
// profile save. Only inspects same-origin uploads (external/OAuth photos are
// real images and aren't fetched).
async function inspectStoredAvatarQuality(url) {
  try {
    const file = url.replace(/^\/(?:media|uploads)\//, '').split('?')[0];
    if (!file) return { ok: true };
    let buffer;
    if (isCloudStorageEnabled()) {
      const obj = await getObjectFromCloud(`uploads/${file}`);
      buffer = await streamToBuffer(obj.Body);
    } else {
      buffer = await readFile(path.join(__authDir, '../../uploads', file));
    }
    const mimetype = file.toLowerCase().endsWith('.gif') ? 'image/gif' : 'image/webp';
    return await checkImageQuality(buffer, mimetype);
  } catch (err) {
    console.error('inspectStoredAvatarQuality failed (allowing save):', err?.message || err);
    return { ok: true };
  }
}

// Image-URL validation lives in utils/safeUrl.js — this file carried a verbatim
// copy, and the two would have drifted the moment one gained an origin
// allowlist (audit 2026-09-15, finding 17). One definition, imported.

// Persist the app language (X-App-Locale, set by the frontend axios
// interceptor) for server-initiated push i18n. Fire-and-forget; the guarded
// UPDATE only writes on change, and a missing column (pre-migration boot)
// must never break login.
function persistLocale(req, userId) {
  const raw = req.headers?.['x-app-locale'];
  if (!raw) return;
  const locale = normalizeLocale(raw);
  db.query(
    'UPDATE users SET locale = $1 WHERE id = $2 AND locale IS DISTINCT FROM $1',
    [locale, userId]
  ).catch(() => {});
}

const parseUserJSONFields = (user) => {
  try {
    if (user.interests && typeof user.interests === 'string') user.interests = JSON.parse(user.interests);
    if (user.photos && typeof user.photos === 'string') user.photos = JSON.parse(user.photos);
    if (user.pinnwand && typeof user.pinnwand === 'string') user.pinnwand = JSON.parse(user.pinnwand);
    if (user.favorite_song && typeof user.favorite_song === 'string') user.favorite_song = JSON.parse(user.favorite_song);
    if (user.motivations && typeof user.motivations === 'string') user.motivations = JSON.parse(user.motivations);
  } catch (e) { console.error('Failed to parse user JSON fields:', e.message); }
  return user;
};

const SENSITIVE_FIELDS = [
  'password', 'spotify_access_token', 'spotify_refresh_token',
  'login_attempts', 'locked_until', 'google_id', 'apple_id',
];
const sanitizeUserForClient = (user) => {
  for (const f of SENSITIVE_FIELDS) delete user[f];
  return user;
};

// Normalize email — lowercase + trim. Stops "User@x.com" and "user@x.com"
// being treated as different accounts in DB lookups.
const normalizeEmail = (raw) => (typeof raw === 'string' ? raw.trim().toLowerCase() : '');

// RFC-loose validation — Postgres VARCHAR(255), reject obvious garbage. The
// real verification is via OTP/verification email.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const isValidEmail = (email) => typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email);

// Bcrypt only uses the first 72 bytes; longer inputs waste CPU and let an
// attacker DoS the server with megabyte-sized passwords.
const MAX_PASSWORD_LENGTH = 200;

// Accepted gender values (GENDER_VALUES) come from utils/profileCompleteness.js:
// the app lets users skip the field (NULL is OK), but a set value must be a
// known token — and the completeness rule shares the same set.

// Constant-time-ish dummy bcrypt to equalize login response time when a user
// does not exist. Without this, lookup time differs between existing and
// missing emails, enabling user enumeration via timing.
//
// IMPORTANT: must be a REAL bcrypt hash. A malformed string makes
// bcrypt.compare return immediately, defeating the timing equalization
// (this was the bug in the previous hardcoded placeholder hash).
const DUMMY_BCRYPT_HASH = bcrypt.hashSync('jamie-dummy-password-not-used-anywhere', 12);

// Columns safe to send to the client — excludes password, tokens, lockout fields.
// Used where we don't need sensitive fields (getProfile, post-register, post-Google-login).
// ── Error `code` on user-facing failures ─────────────────────────────────
// 578 of the ~582 error responses across backend/src carry a hardcoded GERMAN
// sentence, and 64 frontend sites render `data.error` verbatim — so the one
// line that matters is German for every Spanish, French, Italian and English
// user, in an app whose locale plumbing already translates every push type
// (audit 2026-09-15, finding 23).
//
// Not a mass refactor: a `code` is added only to the TERMINAL, user-facing 4xx
// errors that actually block someone on a real path, starting with the auth
// screens. The German string STAYS as the last-resort fallback, so nothing
// regresses while the migration is partial — see serverErrorMessage() in
// frontend/src/utils/apiError.js, which maps code → i18n key and falls back.
const SAFE_USER_COLS = `
  id, email, auth_provider, auth_provider_id, name, username, gender,
  date_of_birth, date_of_birth_changed, bio, location, avatar_url, photos, pinnwand, interests, favorite_song,
  pinterest_url, spotify_token_expiry, spotify_connected, onboarding_completed,
  onboarding_step, profile_completion, is_verified, is_active, last_seen,
  is_admin, created_at, updated_at, is_pioneer, is_trusted_user, trusted_count,
  push_reminders, push_friends, push_recommendations, read_receipts,
  -- Umkreis. lat/lng are the geocoded profile CITY, and this list only ever
  -- serves the user their OWN row (userController.getUserById has its own,
  -- narrower column list for viewing other people) — so nothing here exposes
  -- one user's coordinates to another. The client needs them for the feed's
  -- Umkreis filter, which runs client-side like every other feed filter.
  lat, lng, notify_radius_km,
  -- "Was trifft zu?" answers (2026-10). Read through the row's jsonb image,
  -- NOT as a plain column: the server serves before migrations finish, and a
  -- missing column here would 500 every profile load in that window (house
  -- rule, utils/attendanceTiers.js). Missing column → NULL, no error. Only
  -- valid because every caller selects FROM the unaliased users table.
  ${MOTIVATIONS_SELECT}
`;

// ==========================================
// REGISTER
// ==========================================
export const register = async (req, res) => {
  try {
    const { password, name, date_of_birth } = req.body;
    const email = normalizeEmail(req.body.email);
    // Optional: the 4-page sign-up (2026-10) asks for it next to the birth
    // date; older bundles never send it and Google/Apple accounts start
    // without one — onboarding asks whenever it is still missing. '' is "not
    // picked", not a value.
    const gender = req.body.gender === '' ? null : req.body.gender;

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Ungültige E-Mail-Adresse' });
    }
    if (!name || typeof name !== 'string' || !name.trim() || name.length > 100) {
      return res.status(400).json({ error: 'Name ist erforderlich (max. 100 Zeichen)' });
    }
    // The display name is the most-visible user content in the app (every member
    // list, chat row, friend request) and reaches minors — moderate it like we
    // already moderate group/club names. The deterministic blocklist catches
    // slurs even if the OpenAI layer is unavailable (fail-open).
    const nameCheck = await checkTextSafety(name, { isPersonName: true });
    if (!nameCheck.safe) {
      // Log the matched term: the user-facing message is deliberately generic
      // (don't teach evaders), which left support with an unresolvable ticket.
      console.warn(`[moderation] signup name rejected — term: ${nameCheck.term || 'ai'}`);
      return res.status(422).json({ error: nameCheck.reason || 'Name enthält unzulässige Inhalte' });
    }

    // Age gating: must be 18+
    {
      const bad = checkAdultDob(date_of_birth);
      if (bad) return res.status(400).json(bad);
    }

    // Same token set as the profile editor and onboarding. Checked here, with
    // the other pure validations, so a bad value can never cost the user their
    // verified OTP row (consumed below) or reach the INSERT.
    if (gender !== undefined && gender !== null && !GENDER_VALUES.has(gender)) {
      return res.status(400).json({ error: 'Ungültige Geschlechtsangabe', code: 'GENDER_INVALID' });
    }

    // Password policy validation (server-side mirror of frontend rules)
    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Mindestens 6 Zeichen erforderlich' });
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Passwort darf maximal ${MAX_PASSWORD_LENGTH} Zeichen lang sein` });
    }
    if (!/[A-Z]/.test(password)) {
      return res.status(400).json({ error: 'Mindestens 1 Großbuchstabe erforderlich' });
    }
    if (!/[a-z]/.test(password)) {
      return res.status(400).json({ error: 'Mindestens 1 Kleinbuchstabe erforderlich' });
    }
    if (!/[0-9]/.test(password)) {
      return res.status(400).json({ error: 'Mindestens 1 Zahl erforderlich' });
    }
    if (!/[^A-Za-z0-9]/.test(password)) {
      return res.status(400).json({ error: 'Mindestens 1 Sonderzeichen erforderlich' });
    }

    // Check if user exists (case-insensitive — already normalized to lowercase)
    const userExists = await db.query(
      'SELECT id FROM users WHERE LOWER(email) = $1',
      [email]
    );
    if (userExists.rows.length > 0) {
      return res.status(400).json({ error: 'Diese E-Mail-Adresse ist bereits registriert', code: 'EMAIL_TAKEN' });
    }

    // Bind the OTP step to /register. Skipped in dev because sendEmailCode auto-
    // verifies via devCode (see Register.jsx step 3) and the table may not exist
    // on a fresh local DB before the first OTP request. In production, without
    // this check, /api/auth/register can be called directly with any email,
    // enabling account-squatting against the 410 waitlisted users.
    if (process.env.NODE_ENV === 'production') {
      try {
        const otpCheck = await db.query(
          `SELECT id FROM email_verification_codes
           WHERE email = $1
             AND verified_at IS NOT NULL
             AND verified_at > NOW() - INTERVAL '30 minutes'
           ORDER BY id DESC
           LIMIT 1`,
          [email]
        );
        if (otpCheck.rows.length === 0) {
          return res.status(400).json({
            error: 'E-Mail-Bestätigung erforderlich. Bitte fordere einen neuen Code an.',
            code: 'EMAIL_NOT_VERIFIED'
          });
        }
        // Single-use: consume the verified row so the same OTP can't be replayed
        // for a second account on the same email after the previous one is deleted.
        await db.query('DELETE FROM email_verification_codes WHERE id = $1', [otpCheck.rows[0].id]);
      } catch (otpErr) {
        // Missing table on a fresh prod boot — fail closed so we never silently bypass.
        if (otpErr.code === '42P01') {
          return res.status(503).json({ error: 'Registrierung ist gerade nicht verfügbar. Bitte versuche es in einer Minute erneut.' });
        }
        throw otpErr;
      }
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 12);

    // Insert new user with RETURNING (email stored lowercase). gender is an
    // original schema.sql column, so naming it here is boot-window safe; an
    // older bundle simply inserts NULL, exactly as before.
    const insertResult = await db.query(
      'INSERT INTO users (email, password, name, date_of_birth, gender) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [email, hashedPassword, name.trim(), date_of_birth, gender ?? null]
    );

    const newUserId = insertResult.rows[0].id;

    // B08 (Tobi, 09.12.2026): Herkunft der Registrierung (erste Berührung, nur mit Zustimmung).
    await saveSignupSource(newUserId, req.body.attribution);

    // Initialize boost wallet + generate referral code
    await db.query(
      'INSERT INTO boost_credits (user_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [newUserId]
    );
    const refCode = 'JAMIE-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    await db.query(
      'INSERT INTO referral_codes (user_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [newUserId, refCode]
    );

    // Redeem referral code if provided — record in boost_transactions so the standalone
    // redeemReferral endpoint can't be used again for the same pair.
    // Gated behind REFERRAL_CREDITS_ENABLED (Tina, 2026-06-24: "keine Gratis-Boosts"):
    // when off, registering with a code grants no boost credits to either side.
    const { referral_code } = req.body;
    // B06 (Tobi, 09.12.2026): Einladungen werden auch OHNE Credits gezählt, damit
    // „X Freunde über dich dabei“ stimmt. Kein Guthaben, nur der Zähler.
    if (referral_code && !REFERRAL_CREDITS_ENABLED) {
      try {
        await db.query(
          'UPDATE referral_codes SET used_count = used_count + 1 WHERE UPPER(code) = UPPER($1) AND user_id <> $2',
          [String(referral_code).trim(), newUserId]
        );
      } catch (refErr) {
        // Zähler-Fehler dürfen die Registrierung nie blockieren
        console.error('[referral]', refErr.message);
      }
    }
    if (referral_code && REFERRAL_CREDITS_ENABLED) {
      try {
        const codeOwner = await db.query(
          'SELECT user_id FROM referral_codes WHERE UPPER(code) = UPPER($1)',
          [referral_code]
        );
        if (codeOwner.rows.length && codeOwner.rows[0].user_id !== newUserId) {
          const ownerId = codeOwner.rows[0].user_id;
          const refPaymentId = `ref_${ownerId}_to_${newUserId}`;
          // Insert transaction records first — UNIQUE constraint prevents double-dipping
          await db.query(
            `INSERT INTO boost_transactions (user_id, credits, amount_cents, payment_provider, payment_id, status)
             VALUES ($1, 1, 0, 'referral', $2, 'completed') ON CONFLICT DO NOTHING`,
            [newUserId, refPaymentId]
          );
          const inserted = await db.query(
            `INSERT INTO boost_transactions (user_id, credits, amount_cents, payment_provider, payment_id, status)
             VALUES ($1, 1, 0, 'referral', $2, 'completed') ON CONFLICT DO NOTHING RETURNING id`,
            [ownerId, `ref_${ownerId}_invited_${newUserId}`]
          );
          if (inserted.rowCount > 0) {
            // Only credit if not already credited (idempotency)
            await db.query(
              `INSERT INTO boost_credits (user_id, credits, total_earned) VALUES ($1, 1, 1)
               ON CONFLICT (user_id) DO UPDATE SET credits = boost_credits.credits + 1, total_earned = boost_credits.total_earned + 1`,
              [newUserId]
            );
            await db.query(
              `UPDATE boost_credits SET credits = credits + 1, total_earned = total_earned + 1 WHERE user_id = $1`,
              [ownerId]
            );
            await db.query(
              'UPDATE referral_codes SET used_count = used_count + 1 WHERE user_id = $1',
              [ownerId]
            );
          }
        }
      } catch (refErr) {
        // Referral errors must not block registration
        console.error('[referral]', refErr.message);
      }
    }

    // Fetch user for response (safe columns only — no password/tokens)
    const userResult = await db.query(
      `SELECT ${SAFE_USER_COLS} FROM users WHERE id = $1`,
      [newUserId]
    );
    const user = userResult.rows[0];

    const token = generateToken(user.id);
    parseUserJSONFields(user);
    setAuthCookie(res, token);
    res.status(201).json({ user, token });
  } catch (error) {
    // Unique constraint violation — concurrent registration with the same email
    if (error.code === '23505' && error.constraint?.includes('email')) {
      return res.status(400).json({ error: 'Diese E-Mail-Adresse ist bereits registriert', code: 'EMAIL_TAKEN' });
    }
    console.error('Register error:', error);
    res.status(500).json({ error: 'Registrierung fehlgeschlagen' });
  }
};

// ==========================================
// LOGIN
// ==========================================
export const login = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const { password } = req.body;

    if (!email || !password || typeof password !== 'string') {
      return res.status(400).json({ error: 'E-Mail und Passwort sind erforderlich' });
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      // Match the generic auth-failure response. Status 401 keeps the
      // enumeration surface the same as wrong-password / missing-user.
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch', code: 'BAD_CREDENTIALS' });
    }

    const result = await db.query(
      'SELECT * FROM users WHERE LOWER(email) = $1',
      [email]
    );

    // Constant-time-ish lookup: run a dummy bcrypt compare if the user is
    // missing so request timing does not leak which emails exist.
    if (result.rows.length === 0) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH).catch(() => false);
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch', code: 'BAD_CREDENTIALS' });
    }

    const user = result.rows[0];

    // Account lockout check. NOTE (audit 2026-08-10): the distinct 429 IS an
    // existence oracle — only a real account can be locked, so 5 deliberate
    // failures answer "does this email have an account?". Accepted: hiding it
    // would leave locked-out legitimate users with a misleading "wrong
    // password" and no idea they must wait (support burden > oracle value,
    // and signup already discloses existence — see sendEmailCode).
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      // Still consume time so timing is consistent
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH).catch(() => false);
      const minutesLeft = Math.ceil((new Date(user.locked_until) - Date.now()) / 60000);
      return res.status(429).json({
        locked: true,
        error: `Account gesperrt. Versuche es in ${minutesLeft} Minute${minutesLeft !== 1 ? 'n' : ''} erneut.`,
        code: 'ACCOUNT_LOCKED', minutes: minutesLeft
      });
    }

    if (!user.password) {
      // Run dummy compare to keep timing constant vs. real password path
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH).catch(() => false);
      return res.status(401).json({ error: 'Dieses Konto verwendet Google-Anmeldung. Bitte melde dich mit Google an.', code: 'USE_GOOGLE' });
    }

    const validPassword = await bcrypt.compare(password, user.password).catch(() => false);
    if (!validPassword) {
      // An expired lock is a served sentence: start the count over. Without
      // this, login_attempts never decayed — it was only ever reset by a
      // SUCCESSFUL login — so once a user crossed 5, every single subsequent
      // typo (not five, one) re-armed a fresh 30-minute lock, forever.
      const lockExpired = user.locked_until && new Date(user.locked_until) <= new Date();
      const prior = lockExpired ? 0 : (user.login_attempts || 0);
      const attempts = prior + 1;
      const lockUntil = attempts >= 5 ? new Date(Date.now() + 30 * 60 * 1000) : null;
      await db.query(
        'UPDATE users SET login_attempts = $1, locked_until = $2 WHERE id = $3',
        [attempts, lockUntil, user.id]
      );
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch', code: 'BAD_CREDENTIALS' });
    }

    // Reset lockout on successful login
    await db.query(
      'UPDATE users SET login_attempts = 0, locked_until = NULL WHERE id = $1',
      [user.id]
    );
    // Update last_seen non-fatally (column may not exist on older DBs yet)
    db.query('UPDATE users SET last_seen = NOW() WHERE id = $1', [user.id]).catch(() => {});
    persistLocale(req, user.id);

    const token = generateToken(user.id);

    await healOnboardingFlag(db, user);
    sanitizeUserForClient(user);
    parseUserJSONFields(user);

    setAuthCookie(res, token);
    res.json({ user, token });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login fehlgeschlagen' });
  }
};

// ==========================================
// GET PROFILE
// ==========================================
export const getProfile = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ${SAFE_USER_COLS} FROM users WHERE id = $1`,
      [req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    const user = result.rows[0];
    parseUserJSONFields(user);
    // A profile completed in the editor (or before 10.10.2026) unlocks on the
    // next app start — no need to redo the wizard. See utils/profileCompleteness.js.
    await healOnboardingFlag(db, user);
    res.json(user);
  } catch (error) {
    console.error('GetProfile error:', error);
    res.status(500).json({ error: 'Profil konnte nicht geladen werden' });
  }
};

// ==========================================
// UPDATE PROFILE
// ==========================================
export const updateProfile = async (req, res) => {
  try {
    const { name, location, bio, gender, interests, photos, pinnwand, avatar_url, favorite_song, date_of_birth, motivations } = req.body;

    if (name !== undefined && (!name || typeof name !== 'string' || !name.trim() || name.length > 100)) {
      return res.status(400).json({ error: 'Name darf nicht leer sein (max. 100 Zeichen)' });
    }
    if (bio !== undefined && bio !== null && (typeof bio !== 'string' || bio.length > 500)) {
      return res.status(400).json({ error: 'Bio darf maximal 500 Zeichen lang sein' });
    }
    // Moderate the visible free-text fields (name, bio) — same coverage the
    // group/club create paths already have.
    //
    // The NAME is only re-checked when it actually CHANGED (audit 2026-09-15,
    // finding 14). ProfileEdit resends the name on every save, so a user whose
    // legal name collides with the blocklist could not save anything at all —
    // not their bio, not their interests, not a new photo — forever, and
    // neither could support without a direct DB write. It also burned an
    // OpenAI moderation round trip on an unchanged name on every single save,
    // the very cost the 2.5 s-timeout comment in moderation.js exists to
    // contain. The avatar-quality backstop 30 lines below already uses exactly
    // this shape and explains the same reasoning.
    let storedName = null;
    if (typeof name === 'string' && name.trim()) {
      const cur = await db.query('SELECT name FROM users WHERE id = $1', [req.userId]);
      storedName = cur.rows[0]?.name ?? null;
    }
    const checks = [];
    if (typeof name === 'string' && name.trim() && name.trim() !== (storedName || '').trim()) {
      checks.push({ field: 'name', text: name, opts: { isPersonName: true } });
    }
    if (typeof bio === 'string' && bio.trim()) {
      checks.push({ field: 'bio', text: bio, opts: {} });
    }
    for (const c of checks) {
      const { safe, reason, term } = await checkTextSafety(c.text, c.opts);
      if (!safe) {
        console.warn(`[moderation] user ${req.userId} ${c.field} rejected — term: ${term || 'ai'}`);
        // Name WHICH field failed: the loop returned the identical message for
        // both, so the user could not tell whether to edit their name or bio.
        return res.status(422).json({
          error: reason || 'Eingabe enthält unzulässige Inhalte',
          field: c.field,
        });
      }
    }
    if (location !== undefined && location !== null && (typeof location !== 'string' || location.length > 255)) {
      return res.status(400).json({ error: 'Ort darf maximal 255 Zeichen lang sein' });
    }
    if (interests !== undefined && interests !== null) {
      if (!Array.isArray(interests) || interests.length > 30) {
        return res.status(400).json({ error: 'Maximal 30 Interessen erlaubt' });
      }
      if (interests.some(i => typeof i !== 'string' || i.length > 50)) {
        return res.status(400).json({ error: 'Ungültiges Interesse' });
      }
    }
    // "Was trifft zu?" — absent/null keeps the stored answer, [] clears it.
    const mot = parseMotivations(motivations);
    if (mot.error) return res.status(400).json(MOTIVATIONS_INVALID);
    if (photos !== undefined && photos !== null) {
      if (!Array.isArray(photos) || photos.length > 6) {
        return res.status(400).json({ error: 'Maximal 6 Fotos erlaubt' });
      }
      // Require http(s) URLs so a crafted client can't store a javascript:/data:
      // payload or an unmoderated external host that is then served to others.
      if (photos.some(p => !isSafeImageUrl(p))) {
        return res.status(400).json({ error: 'Ungültige Foto-URL' });
      }
    }
    if (avatar_url !== undefined && avatar_url !== null && avatar_url !== '' && !isSafeImageUrl(avatar_url)) {
      return res.status(400).json({ error: 'Ungültige Avatar-URL' });
    }
    // Avatar quality backstop (Tobi 2026-08-27): reject a solid-colour / blank
    // block set as the profile photo, independent of app version. Only runs when
    // the avatar is CHANGING to a same-origin upload — so an unrelated profile
    // save (bio, interests…) doesn't re-fetch the image on every request.
    if (avatar_url && isSameOriginUpload(avatar_url)) {
      const curAv = await db.query('SELECT avatar_url FROM users WHERE id = $1', [req.userId]);
      if (curAv.rows[0]?.avatar_url !== avatar_url) {
        const quality = await inspectStoredAvatarQuality(avatar_url);
        if (!quality.ok) {
          return res.status(422).json({ error: quality.reason, requiresAvatar: true });
        }
      }
    }
    if (gender !== undefined && gender !== null && !GENDER_VALUES.has(gender)) {
      return res.status(400).json({ error: 'Ungültige Geschlechtsangabe' });
    }

    // Pinnwand = separate Pinterest-style gallery (distinct from the carousel
    // `photos`). More images allowed for the "vibe check".
    if (pinnwand !== undefined && pinnwand !== null) {
      if (!Array.isArray(pinnwand) || pinnwand.length > 12) {
        return res.status(400).json({ error: 'Maximal 12 Pinnwand-Fotos erlaubt' });
      }
      if (pinnwand.some(p => !isSafeImageUrl(p))) {
        return res.status(400).json({ error: 'Ungültige Pinnwand-URL' });
      }
    }

    const interestsStr = interests ? JSON.stringify(interests) : null;
    const photosStr = photos ? JSON.stringify(photos) : null;
    const pinnwandStr = pinnwand ? JSON.stringify(pinnwand) : null;

    // favorite_song: allow explicit null to clear it
    const hasFavSong = 'favorite_song' in req.body;
    const songStr = favorite_song ? JSON.stringify(favorite_song) : (hasFavSong ? null : undefined);
    // bio/location: when the key is present (ProfileEdit always sends it, as ''
    // → null when cleared) write it directly so the user CAN clear the field;
    // COALESCE would keep the old value and the clear silently reverted.
    const hasBio = 'bio' in req.body;
    const hasLocation = 'location' in req.body;

    // ── Birthday: editable exactly once after onboarding ─────────────────────
    // The birthday is the app's age signal (18+ gate, age filters, group age
    // ranges), so we let a user correct a signup typo once and then lock it —
    // no repeated flip-flopping to dodge age filters. Setting it for the first
    // time (Google sign-ups start NULL) is the onboarding baseline and does not
    // consume that one change.
    const incomingDob = (typeof date_of_birth === 'string' && date_of_birth.trim())
      ? date_of_birth.trim().slice(0, 10)
      : null;
    let lockDob = false;
    if (incomingDob !== null) {
      const cur = await db.query(
        `SELECT to_char(date_of_birth, 'YYYY-MM-DD') AS dob, date_of_birth_changed
         FROM users WHERE id = $1`,
        [req.userId]
      );
      const currentDob = cur.rows[0]?.dob || null;
      const alreadyChanged = cur.rows[0]?.date_of_birth_changed === true;

      if (incomingDob !== currentDob) {
        // Validate the new birthday the same way registration does.
        const dob = new Date(incomingDob);
        if (isNaN(dob.getTime())) {
          return res.status(400).json({ error: 'Ungültiges Geburtsdatum' });
        }
        const ageCutoff = new Date();
        ageCutoff.setFullYear(ageCutoff.getFullYear() - 18);
        if (dob > ageCutoff) {
          return res.status(400).json({ error: 'Du musst mindestens 18 Jahre alt sein, um JAMIE zu nutzen.' });
        }
        // Changing an EXISTING birthday is the one-time action; setting a NULL
        // birthday for the first time is the onboarding baseline (no lock).
        if (currentDob !== null) {
          if (alreadyChanged) {
            return res.status(403).json({ error: 'Dein Geburtsdatum kann nur einmal geändert werden.' });
          }
          lockDob = true;
        }
      }
    }

    await db.query(
      `UPDATE users
       SET name = COALESCE($1, name),
           location = ${hasLocation ? '$2::varchar' : 'COALESCE($2::varchar, location)'},
           country = ${hasLocation
             // Column refs in SET read the OLD row, so this compares old vs new
             // location. Reset country whenever the city changes → the group
             // feed re-geocodes on next load. Without this a once-wrong country
             // (e.g. 'DE' for an Austrian town name) stuck forever, even after
             // the user corrected their profile city.
             // $2 MUST carry an explicit ::varchar cast here AND in the SET
             // above: reusing the bare untyped placeholder in two contexts made
             // Postgres deduce conflicting types (varchar vs text) and abort the
             // whole UPDATE with 42P08 → every profile save from the edit page
             // 500'd ("Profil konnte nicht gespeichert werden").
             ? 'CASE WHEN location IS DISTINCT FROM $2::varchar THEN NULL ELSE country END'
             : 'country'},
           -- lat/lng are the geocoded profile CITY and must be invalidated by
           -- exactly the same rule as country, or someone who moves from Wien
           -- to Graz keeps getting their Umkreis measured from the old city
           -- forever. Cleared here, refilled by the background resolver on the
           -- next feed load (groupController.resolveCountryInBackground).
           lat = ${hasLocation
             ? 'CASE WHEN location IS DISTINCT FROM $2::varchar THEN NULL ELSE lat END'
             : 'lat'},
           lng = ${hasLocation
             ? 'CASE WHEN location IS DISTINCT FROM $2::varchar THEN NULL ELSE lng END'
             : 'lng'},
           bio = ${hasBio ? '$3' : 'COALESCE($3, bio)'},
           gender = COALESCE($4, gender),
           interests = COALESCE($5, interests),
           photos = COALESCE($6, photos),
           avatar_url = COALESCE($7, avatar_url),
           favorite_song = ${hasFavSong ? '$8' : 'COALESCE($8, favorite_song)'},
           date_of_birth = CASE WHEN $10::text IS NOT NULL THEN $10::date ELSE date_of_birth END,
           date_of_birth_changed = CASE WHEN $12 THEN TRUE ELSE date_of_birth_changed END,
           pinnwand = COALESCE($11, pinnwand),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $9`,
      [name, location, bio, gender, interestsStr, photosStr, avatar_url, songStr || null, req.userId, incomingDob, pinnwandStr, lockDob]
    );
    // Its own statement, AFTER the main UPDATE (which stays exactly what every
    // shipped client already exercises): a missing column in the boot window
    // drops only this answer — see utils/motivations.js.
    if (mot.provided) await saveMotivations(db, req.userId, mot.value);

    // Return updated profile
    const result = await db.query(
      `SELECT ${SAFE_USER_COLS} FROM users WHERE id = $1`,
      [req.userId]
    );
    const user = result.rows[0];
    parseUserJSONFields(user);
    // Completing the profile here unlocks groups right away — the editor used
    // to leave onboarding_completed off for good (10.10.2026). ProfileEdit
    // adopts this response (setUser), so the home banner goes too.
    await healOnboardingFlag(db, user);
    res.json(user);
  } catch (error) {
    console.error('UpdateProfile error:', error);
    res.status(500).json({ error: 'Profil konnte nicht gespeichert werden' });
  }
};

// ==========================================
// COMPLETE ONBOARDING
// ==========================================
// The 18+ gate, in ONE place.
//
// It used to live only in `register`, so it applied to email signups and to
// nobody else. googleLogin creates its user with date_of_birth = NULL and the
// comment there says "onboarding collects and validates it (18+ gate)" — which
// was simply not true: completeOnboarding never accepted the field, the
// onboarding form never asked for it, and GoogleCallback routes straight to
// /home. A Google signup therefore ended up as a fully onboarded, visible
// member with NO birth date: no age on their card, and never age-checked.
// Spotted in production by Tina on 2026-09-15 ("einen gesehen, wo kein Alter
// dabei stand").
//
// Returns an error body to send, or null when the value is acceptable. Lives
// in utils/profileCompleteness.js since 10.10.2026 (the join gate needs it
// too); re-exported for existing importers.
export { checkAdultDob };

export const completeOnboarding = async (req, res) => {
  try {
    const { gender, location, interests, bio, photos, avatar_url, favorite_song, date_of_birth, motivations } = req.body;

    // Onboarding is where a social-login account gets its birth date — it is
    // created without one (googleLogin). Required here, so finishing onboarding
    // without an age is impossible; an email signup already has one from
    // `register` and simply passes the stored value through.
    // A STORED date always wins: the body only fills a missing one. This route
    // has no onboarding_completed guard, so taking the body's date over the
    // stored one let any account rewrite its age as often as it liked — past
    // the edit-once lock updateProfile enforces (date_of_birth_changed). No
    // shipped wizard sends a date when one is stored, so a differing value is
    // ignored silently rather than 400'd (a stale client must never get stuck
    // here); corrections go through updateProfile's one edit.
    // photos: read for the merge below.
    const stored = await db.query(
      `SELECT photos, to_char(date_of_birth, 'YYYY-MM-DD') AS dob FROM users WHERE id = $1`,
      [req.userId]
    );
    const storedDob = stored.rows[0]?.dob || null;
    const bodyDob = (typeof date_of_birth === 'string' && date_of_birth.trim())
      ? date_of_birth.trim().slice(0, 10)
      : null;
    const effectiveDob = storedDob ?? bodyDob;
    {
      const bad = checkAdultDob(effectiveDob);
      if (bad) return res.status(400).json(bad);
    }

    // Mirror the validation surface of updateProfile so a malicious client
    // can't bypass it by going through onboarding first.
    // The 2026-10 wizard asks for gender only while it is missing (it moved to
    // sign-up), so it omits the field — absent, null and '' all KEEP the
    // stored value (COALESCE in the UPDATE). Every older wizard always sends
    // one, so for them nothing changes.
    const genderIn = gender === '' ? null : gender;
    if (genderIn !== undefined && genderIn !== null && !GENDER_VALUES.has(genderIn)) {
      return res.status(400).json({ error: 'Ungültige Geschlechtsangabe' });
    }
    const mot = parseMotivations(motivations);
    if (mot.error) return res.status(400).json(MOTIVATIONS_INVALID);
    if (bio !== undefined && bio !== null && (typeof bio !== 'string' || bio.length > 500)) {
      return res.status(400).json({ error: 'Bio darf maximal 500 Zeichen lang sein' });
    }
    if (typeof bio === 'string' && bio.trim()) {
      const { safe, reason } = await checkTextSafety(bio);
      if (!safe) return res.status(422).json({ error: reason || 'Bio enthält unzulässige Inhalte' });
    }
    if (location !== undefined && location !== null && (typeof location !== 'string' || location.length > 255)) {
      return res.status(400).json({ error: 'Ort darf maximal 255 Zeichen lang sein' });
    }
    if (interests !== undefined && interests !== null) {
      if (!Array.isArray(interests) || interests.length > 30) {
        return res.status(400).json({ error: 'Maximal 30 Interessen erlaubt' });
      }
      if (interests.some(i => typeof i !== 'string' || i.length > 50)) {
        return res.status(400).json({ error: 'Ungültiges Interesse' });
      }
    }
    if (photos !== undefined && photos !== null) {
      if (!Array.isArray(photos) || photos.length > 6) {
        return res.status(400).json({ error: 'Maximal 6 Fotos erlaubt' });
      }
      if (photos.some(p => !isSafeImageUrl(p))) {
        return res.status(400).json({ error: 'Ungültige Foto-URL' });
      }
    }
    if (avatar_url !== undefined && avatar_url !== null && avatar_url !== '' && !isSafeImageUrl(avatar_url)) {
      return res.status(400).json({ error: 'Ungültige Avatar-URL' });
    }
    // Avatar quality backstop — same as updateProfile. Only fires for a
    // same-origin upload, so a Google/Apple provider photo (external URL) is
    // never fetched or blocked.
    if (avatar_url && isSameOriginUpload(avatar_url)) {
      const quality = await inspectStoredAvatarQuality(avatar_url);
      if (!quality.ok) {
        return res.status(422).json({ error: quality.reason, requiresAvatar: true });
      }
    }
    const interestsStr = JSON.stringify(interests || []);
    // The wizard only ever sends the photos uploaded IN it — it never shows,
    // and so never re-sends, the gallery an account already has (a returning
    // user sent back from the Home banner, or one who uploaded through Profil
    // bearbeiten first). Writing the body as-is therefore replaced that
    // gallery with the one new picture. Merge instead: this session's uploads
    // first (they survive the cap), then every stored one not re-sent. Stored
    // URLs are not re-validated — they passed isSafeImageUrl when written, and
    // a legacy one must not 400 the whole save. A replaced ring picture still
    // drops the old avatar_url, as the user chose; an empty list keeps the
    // stored one untouched (CASE in the UPDATE).
    let photosOut = Array.isArray(photos) ? photos : [];
    if (photosOut.length) {
      let storedPhotos = stored.rows[0]?.photos;
      if (typeof storedPhotos === 'string') {
        try { storedPhotos = JSON.parse(storedPhotos); } catch { storedPhotos = []; }
      }
      const keep = Array.isArray(storedPhotos) ? storedPhotos.filter(p => typeof p === 'string' && p) : [];
      photosOut = [...new Set([...photosOut, ...keep])].slice(0, 6);
    }
    const photosStr = JSON.stringify(photosOut);
    const songStr = favorite_song ? JSON.stringify(favorite_song) : null;
    // The wizard never sends a favourite song, and redoing it (the only way out
    // of the "Profil vervollständigen" banner before 10.10.2026) wiped the one
    // set in the profile editor — same for a bio left blank. Only an explicit
    // value replaces them now.
    const hasFavSong = 'favorite_song' in req.body;
    // Same data-loss class: interests are written only when the body carries
    // a list. A body without one used to store [], so any client saving
    // through here without the list wiped the user's interests. An explicit
    // [] is still written as sent.
    const hasInterests = Array.isArray(interests);

    // Preserve values the onboarding form doesn't re-send: location is captured
    // at registration, avatar_url comes from the Google/Apple profile picture.
    // An unconditional SET nuked both (empty string / NULL) — COALESCE/NULLIF
    // keeps the existing value when the field arrives empty, and photos only
    // change when a non-empty array was actually uploaded (merged, see above).
    // New parameters are APPENDED ($11): existing indexes stay put.
    await db.query(
      `UPDATE users
       SET gender = COALESCE($1, gender),
           location = COALESCE(NULLIF($2, ''), location),
           country = CASE WHEN NULLIF($2, '') IS NOT NULL
                           AND location IS DISTINCT FROM NULLIF($2, '')
                          THEN NULL ELSE country END,
           -- Same invalidation as country — see updateProfile.
           lat = CASE WHEN NULLIF($2, '') IS NOT NULL
                       AND location IS DISTINCT FROM NULLIF($2, '')
                      THEN NULL ELSE lat END,
           lng = CASE WHEN NULLIF($2, '') IS NOT NULL
                       AND location IS DISTINCT FROM NULLIF($2, '')
                      THEN NULL ELSE lng END,
           interests = CASE WHEN $11::boolean THEN $3::jsonb ELSE interests END,
           bio = COALESCE(NULLIF($4, ''), bio),
           photos = CASE WHEN $5::jsonb = '[]'::jsonb THEN photos ELSE $5::jsonb END,
           avatar_url = COALESCE($6, avatar_url),
           favorite_song = CASE WHEN $10::boolean THEN $7::jsonb ELSE favorite_song END,
           -- Writes the birth date a social-login account arrives without.
           -- effectiveDob is the STORED value whenever there is one (a sent
           -- date only fills a missing one), so an email signup's date (set at
           -- register, and editable exactly once afterwards via updateProfile)
           -- is written back unchanged, never cleared or replaced.
           -- Deliberately NOT setting date_of_birth_changed: this is the FIRST
           -- time the value is set, not the one edit the user is entitled to.
           date_of_birth = $9::date,
           onboarding_completed = TRUE,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $8`,
      [genderIn ?? null, location, interestsStr, bio, photosStr, avatar_url, songStr, req.userId, effectiveDob, hasFavSong, hasInterests]
    );
    // Separate statement, only when the client sent an answer — an older
    // bundle's onboarding runs exactly the SQL it always did. See
    // utils/motivations.js for the boot-window reasoning.
    if (mot.provided) await saveMotivations(db, req.userId, mot.value);

    // Return updated user
    const result = await db.query(
      `SELECT ${SAFE_USER_COLS} FROM users WHERE id = $1`,
      [req.userId]
    );
    const user = result.rows[0];
    parseUserJSONFields(user);
    res.json(user);
  } catch (error) {
    console.error('CompleteOnboarding error:', error);
    res.status(500).json({ error: 'Onboarding fehlgeschlagen' });
  }
};

// ==========================================
// CHANGE PASSWORD
// ==========================================
export const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'Altes und neues Passwort erforderlich' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'Mindestens 6 Zeichen erforderlich' });
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Passwort darf maximal ${MAX_PASSWORD_LENGTH} Zeichen lang sein` });
    }
    if (!/[A-Z]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Großbuchstabe erforderlich' });
    }
    if (!/[a-z]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Kleinbuchstabe erforderlich' });
    }
    if (!/[0-9]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Zahl erforderlich' });
    }
    if (!/[^A-Za-z0-9]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Sonderzeichen erforderlich' });
    }

    const result = await db.query('SELECT password FROM users WHERE id = $1', [req.userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    }

    if (!result.rows[0].password) {
      return res.status(400).json({ error: 'Dieses Konto verwendet Google-Anmeldung. Passwort kann nicht geändert werden.' });
    }

    const valid = await bcrypt.compare(currentPassword, result.rows[0].password).catch(() => false);
    if (!valid) {
      return res.status(401).json({ error: 'Aktuelles Passwort ist falsch' });
    }

    const hashed = await bcrypt.hash(newPassword, 12);
    // Bump the revocation watermark so every OTHER existing session (stolen or
    // on a shared device) is evicted. Then issue a fresh token for THIS session
    // so the user who just changed their password isn't logged out of the tab
    // they did it in.
    await db.query(
      `UPDATE users SET password = $1, sessions_valid_after = NOW(), updated_at = CURRENT_TIMESTAMP,
              -- Proving your identity clears the lockout (finding 13). The
              -- lock check in login() runs BEFORE the password is compared,
              -- so without this a user who had just completed the documented
              -- recovery path typed their brand-new, correct password and
              -- still got 429 "Account gesperrt" — with nothing they could do
              -- about it.
              login_attempts = 0, locked_until = NULL
        WHERE id = $2`,
      [hashed, req.userId]
    );
    // Evict cached session state + kill sockets carrying pre-change tokens
    // (iat < the new watermark) — the client reconnects with the fresh token
    // below (SettingsPage dispatches jamie:token-refreshed to adopt it).
    revokeUserSessions(req.userId);
    const freshToken = generateToken(req.userId);
    setAuthCookie(res, freshToken);

    res.json({ message: 'Password changed successfully', token: freshToken });
  } catch (error) {
    console.error('ChangePassword error:', error);
    res.status(500).json({ error: 'Passwort konnte nicht geändert werden' });
  }
};

// ==========================================
// DELETE ACCOUNT
// ==========================================
export const deleteAccount = async (req, res) => {
  try {
    const { password } = req.body;

    const result = await db.query('SELECT password, auth_provider FROM users WHERE id = $1', [req.userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    const user = result.rows[0];
    // Passwordless accounts (Google/Apple sign-in) have password = NULL and
    // can't supply one. Gate on the password's existence, NOT on auth_provider
    // — auth_provider is never written by googleLogin/appleLogin, so it stays
    // 'email' for every social account and the old check locked them all out
    // of deletion (Apple 5.1.1(v) + GDPR Art. 17 violation).
    const isPasswordless = !user.password;

    if (!isPasswordless) {
      if (!password) {
        return res.status(400).json({ error: 'Password required to delete account' });
      }
      const valid = await bcrypt.compare(password, user.password).catch(() => false);
      if (!valid) {
        return res.status(401).json({ error: 'Password is incorrect' });
      }
    }

    // Cancel any live Stripe subscription BEFORE deleting (the subscriptions
    // row cascade-deletes with the user, but Stripe keeps billing the saved
    // card otherwise). Best-effort — never block the GDPR deletion on Stripe.
    try {
      if (process.env.STRIPE_SECRET_KEY) {
        const subs = await db.query(
          `SELECT stripe_subscription_id FROM subscriptions
           WHERE user_id = $1 AND stripe_subscription_id IS NOT NULL
             AND (status = 'active' OR status = 'canceling')`,
          [req.userId]
        );
        if (subs.rows.length) {
          const { default: Stripe } = await import('stripe');
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' });
          for (const s of subs.rows) {
            try { await stripe.subscriptions.cancel(s.stripe_subscription_id); }
            catch (e) { console.error('Stripe cancel on delete failed:', e.message); }
          }
        }
      }
    } catch (e) { console.error('Stripe cancel block failed:', e.message); }

    // groups.owner_id is ON DELETE CASCADE, so deleting an owner would DELETE
    // their groups/clubs — destroying communities for every other member.
    // Transfer ownership of any multi-member group to its earliest other
    // member first; solo-owned groups then cascade away harmlessly.
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `WITH transfer AS (
           SELECT DISTINCT ON (gm.group_id) gm.group_id, gm.user_id AS new_owner
           FROM group_members gm
           JOIN groups g ON g.id = gm.group_id
           WHERE g.owner_id = $1 AND gm.user_id <> $1
           ORDER BY gm.group_id, gm.joined_at ASC
         ),
         upd_groups AS (
           UPDATE groups g SET owner_id = t.new_owner
           FROM transfer t WHERE g.id = t.group_id
           RETURNING g.id, t.new_owner
         )
         UPDATE group_members gm SET role = 'owner'
         FROM upd_groups u
         WHERE gm.group_id = u.id AND gm.user_id = u.new_owner`,
        [req.userId]
      );
      // Delete user — remaining (solo-owned) groups + all other rows cascade.
      // Partner requests go with the account (Tobi 18.11.2026), not only user_id -> NULL.
      await deletePartnerLeadsOfUser(client, req.userId);
      await client.query('DELETE FROM users WHERE id = $1', [req.userId]);
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    // Evict the cached session state now so any other live token for this
    // (now-deleted) account is rejected immediately rather than after the TTL,
    // and kill every open socket of the deleted account.
    revokeUserSessions(req.userId);
    clearAuthCookie(res);
    res.json({ message: 'Account deleted successfully' });
  } catch (error) {
    console.error('DeleteAccount error:', error);
    res.status(500).json({ error: 'Konto konnte nicht gelöscht werden' });
  }
};

// ==========================================
// GDPR DATA EXPORT (Art. 15 DSGVO)
// ==========================================
export const exportData = async (req, res) => {
  try {
    const [userRes, groupsRes, messagesRes, friendsRes, pollVotesRes, photosRes, hofRes, newsPrefRes, hofHiddenRes,
      ratingsRes, partnerLeadsRes] = await Promise.all([
      db.query(
        // motivations ("Was trifft zu?") are personal data like the rest of
        // the profile — via the boot-window-safe read (utils/motivations.js).
        `SELECT id, email, name, username, gender, date_of_birth, bio, location,
                avatar_url, photos, interests, favorite_song, pinterest_url,
                onboarding_completed, is_verified, created_at,
                push_reminders, push_friends, push_recommendations,
                ${MOTIVATIONS_SELECT}
         FROM users WHERE id = $1`,
        [req.userId]
      ),
      db.query(
        `SELECT g.id, g.name, g.type, g.category, g.date, g.location, gm.role, gm.joined_at
         FROM groups g JOIN group_members gm ON gm.group_id = g.id
         WHERE gm.user_id = $1 ORDER BY gm.joined_at DESC`,
        [req.userId]
      ),
      db.query(
        `SELECT content, created_at FROM messages WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500`,
        [req.userId]
      ),
      db.query(
        // GDPR data portability covers the requesting user's OWN data. A
        // friend's email is the FRIEND's personal data, not the exporter's, so
        // it must NOT be included (jus-student feedback, 2026-06-14). We keep
        // only the friendship relationship: the friend's display name + status.
        `SELECT u.name AS friend_name, f.status, f.created_at
         FROM friendships f
         JOIN users u ON u.id = CASE
           WHEN f.requester_id = $1 THEN f.addressee_id
           ELSE f.requester_id
         END
         WHERE (f.requester_id = $1 OR f.addressee_id = $1)
           AND f.status = 'accepted'`,
        [req.userId]
      ),
      // Own poll votes (B1). Its own catch: the poll tables are optional, and
      // the export must not fail while they are missing.
      db.query(POLL_SQL.export, [req.userId]).catch(() => ({ rows: [] })),
      // Hall of Fame (18.10.2026): photos the user added to events, and the
      // events kept in their history after leaving. Same own-catch rule.
      db.query(
        `SELECT ep.url, ep.created_at, g.name AS event_name, g.date AS event_date
           FROM event_photos ep JOIN groups g ON g.id = ep.group_id
          WHERE ep.user_id = $1 ORDER BY ep.created_at DESC`,
        [req.userId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT g.name AS event_name, g.date AS event_date, h.created_at AS recorded_at
           FROM hall_of_fame_entries h JOIN groups g ON g.id = h.group_id
          WHERE h.user_id = $1 ORDER BY h.created_at DESC`,
        [req.userId]
      ).catch(() => ({ rows: [] })),
      // News-push consent (18.10.2026) — outside the profile SELECT so a
      // not-yet-migrated column cannot fail the whole export.
      db.query('SELECT push_news FROM users WHERE id = $1', [req.userId]).catch(() => ({ rows: [] })),
      // Memories taken out of the own profile grid (26.10.2026). Same
      // own-catch rule: the table is optional in the boot window.
      db.query(
        `SELECT g.name AS event_name, g.date AS event_date, hh.created_at AS hidden_at
           FROM hall_of_fame_hidden hh JOIN groups g ON g.id = hh.group_id
          WHERE hh.user_id = $1 ORDER BY hh.created_at DESC`,
        [req.userId]
      ).catch(() => ({ rows: [] })),
      // „Wie war’s bei X?“ (17.11.2026): the stars and feedback the user gave
      // (rows closed with the X carry nothing). Same own-catch rule.
      db.query(
        `SELECT g.name AS event_name, g.date AS event_date, r.stars, r.feedback, r.created_at
           FROM event_ratings r JOIN groups g ON g.id = r.group_id
          WHERE r.user_id = $1 AND r.stars IS NOT NULL ORDER BY r.created_at DESC`,
        [req.userId]
      ).catch(() => ({ rows: [] })),
      // „JAMIE Anfrage“ (17.11.2026): the partner requests the user sent —
      // name, company, e-mail and phone are their personal data. Same
      // own-catch rule: the export never fails over a missing table.
      db.query(
        `SELECT l.created_at, l.source, l.name, l.company, l.email, l.phone, l.contact, g.name AS club_name
           FROM partner_leads l LEFT JOIN groups g ON g.id = l.club_id
          WHERE l.user_id = $1 ORDER BY l.created_at DESC`,
        [req.userId]
      ).catch(() => ({ rows: [] })),
    ]);

    res.json({
      // Note: all timestamps are UTC (ISO-8601 "Z"). Local time = UTC + your
      // timezone offset (e.g. Austria is UTC+2 in summer).
      exported_at: new Date().toISOString(),
      profile: userRes.rows[0]
        ? { ...userRes.rows[0], push_news: newsPrefRes.rows[0]?.push_news ?? false }
        : null,
      groups: groupsRes.rows,
      messages: messagesRes.rows,
      friends: friendsRes.rows,
      poll_votes: pollVotesRes.rows,
      event_photos: photosRes.rows,
      hall_of_fame_kept_events: hofRes.rows,
      hall_of_fame_hidden_events: hofHiddenRes.rows,
      event_ratings: ratingsRes.rows,
      partner_leads: partnerLeadsRes.rows,
    });
  } catch (error) {
    console.error('exportData error:', error);
    res.status(500).json({ error: 'Export fehlgeschlagen' });
  }
};

// ==========================================
// TOKEN REFRESH
// Issues a fresh 7-day JWT for an authenticated user.
// Call when token exp < 24h away to avoid silent logouts on mobile.
// ==========================================
export const refreshToken = async (req, res) => {
  try {
    const result = await db.query('SELECT id, is_active FROM users WHERE id = $1', [req.userId]);
    if (!result.rows[0] || !result.rows[0].is_active) {
      return res.status(401).json({ error: 'Account nicht gefunden oder deaktiviert' });
    }
    // Refresh runs on every session restore → existing users get their locale
    // stored without ever logging in again.
    persistLocale(req, req.userId);
    const token = generateToken(req.userId);
    setAuthCookie(res, token);
    res.json({ token });
  } catch (error) {
    console.error('refreshToken error:', error);
    res.status(500).json({ error: 'Token refresh fehlgeschlagen' });
  }
};

// ==========================================
// FORGOT PASSWORD (request reset link)
// ==========================================
export const forgotPassword = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);

    if (!email || !isValidEmail(email)) {
      // Return generic success to keep this endpoint enumeration-proof
      // even for malformed input.
      return res.json({ message: 'Falls ein Konto mit dieser E-Mail existiert, wurde ein Link zum Zurücksetzen gesendet.' });
    }

    // Always return success to prevent email enumeration
    const successMsg = { message: 'Falls ein Konto mit dieser E-Mail existiert, wurde ein Link zum Zurücksetzen gesendet.' };

    const result = await db.query('SELECT id, name FROM users WHERE LOWER(email) = $1', [email]);
    if (result.rows.length === 0) {
      return res.json(successMsg);
    }

    const user = result.rows[0];

    // ── Per-ACCOUNT throttle: 60 s cooldown + 5 mails/hour ────────────────
    // The real abuse brake, now that the per-IP cap is NAT-survivable (30/h,
    // rateLimiter.passwordResetLimiter). An IP cap never protected the victim
    // anyway — an attacker with a pool of addresses could mail-bomb one inbox
    // regardless. Same shape and reasoning as sendEmailCode's per-EMAIL
    // throttle: in-DB, so it holds across replicas and survives restarts.
    // Fails OPEN on a query error: nobody is ever locked out of recovery.
    const throttle = await db.query(
      `SELECT MAX(created_at) AS last_sent,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS hour_count
         FROM password_reset_tokens WHERE user_id = $1`,
      [user.id]
    ).catch(() => ({ rows: [{}] }));
    const { last_sent: lastSent, hour_count: hourCount } = throttle.rows[0] || {};
    const sinceLast = lastSent ? Date.now() - new Date(lastSent).getTime() : Infinity;
    if (sinceLast < 60_000 || (hourCount || 0) >= 5) {
      // Silent: the response stays the same enumeration-proof success either
      // way, so this is invisible to an attacker probing addresses.
      console.warn(`[pwreset] throttled user ${user.id} (${hourCount} this hour)`);
      return res.json(successMsg);
    }

    // Invalidate previous tokens WITHOUT deleting the rows. The old DELETE was
    // what made a per-account throttle impossible: it erased the very history a
    // rate check has to count, so any "N per hour" test could only ever see the
    // single surviving row. `used = TRUE` is exactly what resetPassword's own
    // WHERE clause tests, so one token stays live — same invariant, but the
    // request history survives for the throttle above. Rows are pruned by the
    // expiry cleanup like every other token table.
    await db.query(
      'UPDATE password_reset_tokens SET used = TRUE WHERE user_id = $1 AND used = FALSE',
      [user.id]
    );

    // Prefix ensures password-reset tokens cannot be used as email-verification tokens
    const token = 'pr_' + crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await db.query(
      'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt]
    );

    // Send email (non-blocking - don't fail if email fails)
    try {
      await sendPasswordResetEmail(email, token, user.name);
    } catch (emailErr) {
      console.error('Failed to send reset email:', emailErr);
    }

    res.json(successMsg);
  } catch (error) {
    console.error('ForgotPassword error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// RESET PASSWORD (with token)
// ==========================================
export const resetPassword = async (req, res) => {
  try {
    const { token, newPassword } = req.body;

    if (!token || !newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'Token und neues Passwort erforderlich' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'Mindestens 6 Zeichen erforderlich' });
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Passwort darf maximal ${MAX_PASSWORD_LENGTH} Zeichen lang sein` });
    }
    if (!/[A-Z]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Großbuchstabe erforderlich' });
    }
    if (!/[a-z]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Kleinbuchstabe erforderlich' });
    }
    if (!/[0-9]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Zahl erforderlich' });
    }
    if (!/[^A-Za-z0-9]/.test(newPassword)) {
      return res.status(400).json({ error: 'Mindestens 1 Sonderzeichen erforderlich' });
    }

    // Only accept password-reset tokens (pr_ prefix) — not email-verification tokens
    const result = await db.query(
      "SELECT * FROM password_reset_tokens WHERE token = $1 AND token LIKE 'pr_%' AND used = FALSE AND expires_at > NOW()",
      [token]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Ungültiger oder abgelaufener Link. Bitte fordere einen neuen an.' });
    }

    const resetToken = result.rows[0];

    // Hash new password and update. Bump the revocation watermark so a reset —
    // the classic "someone else has my account" recovery — evicts EVERY existing
    // session (the attacker's included); the user then logs in fresh.
    const hashed = await bcrypt.hash(newPassword, 12);
    await db.query(
      `UPDATE users SET password = $1, sessions_valid_after = NOW(), updated_at = CURRENT_TIMESTAMP,
              -- Proving your identity clears the lockout (finding 13). The
              -- lock check in login() runs BEFORE the password is compared,
              -- so without this a user who had just completed the documented
              -- recovery path typed their brand-new, correct password and
              -- still got 429 "Account gesperrt" — with nothing they could do
              -- about it.
              login_attempts = 0, locked_until = NULL
        WHERE id = $2`,
      [hashed, resetToken.user_id]
    );
    // A reset usually means "someone else may have my password" — evict the
    // cached session state and cut every live socket now; old tokens fail the
    // watermark check on reconnect.
    revokeUserSessions(resetToken.user_id);

    // Mark token as used
    await db.query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [resetToken.id]);

    res.json({ message: 'Passwort erfolgreich zurückgesetzt. Du kannst dich jetzt einloggen.' });
  } catch (error) {
    console.error('ResetPassword error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// SEND VERIFICATION EMAIL
// ==========================================
export const sendVerification = async (req, res) => {
  try {
    const result = await db.query('SELECT id, email, name, is_verified FROM users WHERE id = $1', [req.userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    const user = result.rows[0];
    if (user.is_verified) {
      return res.json({ message: 'E-Mail ist bereits verifiziert' });
    }

    // Delete only existing email-verification tokens, leave password-reset tokens intact
    await db.query("DELETE FROM password_reset_tokens WHERE user_id = $1 AND token LIKE 'ev_%'", [user.id]);

    // Prefix ensures email-verification tokens cannot be used as password-reset tokens
    const token = 'ev_' + crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    await db.query(
      'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt]
    );

    try {
      await sendVerificationEmail(user.email, token, user.name);
    } catch (emailErr) {
      console.error('Failed to send verification email:', emailErr);
      return res.status(500).json({ error: 'E-Mail konnte nicht gesendet werden' });
    }

    res.json({ message: 'Bestätigungs-E-Mail gesendet' });
  } catch (error) {
    console.error('SendVerification error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// SEND EMAIL OTP (pre-registration, no auth)
// ==========================================

// Cold-boot guard for the OTP table, memoized to one DDL per process (the
// server accepts traffic before runStartupMigrations finishes — see
// server.js listen callback). Reset on failure so a transient DB error
// doesn't poison every later OTP request.
let _evcTableReady = null;
const ensureEvcTable = () => {
  if (!_evcTableReady) {
    // FULL column set — must match config/migrations.js exactly. The old
    // short copy (without attempts/verified_at) could win the cold-boot race,
    // making the migration's CREATE IF NOT EXISTS a no-op and 42703-breaking
    // verify + register until the ALTERs healed it (review 2026-09-02).
    _evcTableReady = db.query(`CREATE TABLE IF NOT EXISTS email_verification_codes (
      id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL,
      code VARCHAR(6) NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      used BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW(),
      attempts INTEGER NOT NULL DEFAULT 0, verified_at TIMESTAMPTZ)`)
      .catch((err) => { _evcTableReady = null; throw err; });
  }
  return _evcTableReady;
};

export const sendEmailCode = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const { name } = req.body;
    if (!email || !isValidEmail(email)) return res.status(400).json({ error: 'Ungültige E-Mail-Adresse' });

    // Check email not already registered (case-insensitive).
    // KNOWN, ACCEPTED enumeration oracle (audit 2026-08-10): this response
    // reveals whether an email has an account. The alternative (generic
    // "check your inbox") breaks the signup UX for the common "you already
    // have an account — log in instead" case, and the per-IP budget here is
    // deliberately generous for the 2M2M carrier-NAT scenario, so we accept
    // the trade-off like most consumer apps do.
    const existing = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Diese E-Mail ist bereits registriert', code: 'EMAIL_TAKEN' });
    }

    // Ensure table exists (guards against the startup-migration race on cold
    // boot — the server accepts traffic before runStartupMigrations finishes).
    // Memoized: ONE DDL round trip per process, not one per OTP request in a
    // signup wave (audit 2026-09-02, risk #12).
    await ensureEvcTable();

    // ── Per-EMAIL throttle (2M2M TV-spike readiness, 2026-08-04) ─────────
    // The per-IP registrationLimiter was raised for carrier-NAT bursts, so
    // the anti-abuse load moved here: 60s resend cooldown + max 6 codes/h
    // per address. In-DB (not express-rate-limit) on purpose — it must hold
    // across replicas and survive restarts, and it protects the VICTIM's
    // inbox from mail-bombing regardless of how many IPs an attacker has.
    const throttle = await db.query(
      `SELECT MAX(created_at) AS last_sent,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS hour_count
       FROM email_verification_codes WHERE email = $1`,
      [email]
    );
    const { last_sent, hour_count } = throttle.rows[0] || {};
    if (last_sent && Date.now() - new Date(last_sent).getTime() < 60_000) {
      return res.status(429).json({ error: 'Code wurde gerade gesendet – bitte warte eine Minute, bevor du einen neuen anforderst.' });
    }
    if ((hour_count || 0) >= 6) {
      return res.status(429).json({ error: 'Zu viele Codes angefordert. Bitte versuche es in einer Stunde erneut.' });
    }

    // Invalidate (not delete) old codes for this email — the rows stay as the
    // send-history the throttle above counts. Opportunistic cleanup of stale
    // rows keeps the table small.
    await db.query('UPDATE email_verification_codes SET used = TRUE WHERE email = $1 AND used = FALSE', [email]);
    db.query(`DELETE FROM email_verification_codes WHERE created_at < NOW() - INTERVAL '24 hours'`).catch(() => {});

    // crypto.randomInt is a CSPRNG — Math.random() is not safe for security codes
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    const inserted = await db.query(
      'INSERT INTO email_verification_codes (email, code, expires_at) VALUES ($1, $2, $3) RETURNING id',
      [email, code, expiresAt]
    );

    if (process.env.NODE_ENV !== 'production') {
      console.log(`[DEV] OTP for ${email}: ${code}`);
      return res.json({ message: 'Code gesendet', devCode: code });
    }

    try {
      await sendOTPEmail(email, code, name || '');
    } catch (emailErr) {
      console.error('Failed to send OTP email:', emailErr.message);
      // Delete ONLY the just-inserted code (so it can't be guessed without the
      // email being delivered) — older rows are the per-email throttle history
      // and must survive.
      await db.query('DELETE FROM email_verification_codes WHERE id = $1', [inserted.rows[0].id]).catch(() => {});
      return res.status(500).json({ error: 'E-Mail konnte nicht gesendet werden. Bitte versuche es erneut oder kontaktiere den Support.' });
    }

    res.json({ message: 'Code gesendet' });
  } catch (error) {
    console.error('sendEmailCode error:', error.message, { code: error.code, detail: error.detail });
    res.status(500).json({ error: 'Registrierung fehlgeschlagen. Bitte versuche es erneut.' });
  }
};

// ==========================================
// VERIFY EMAIL OTP (pre-registration, no auth)
// ==========================================
export const verifyEmailCode = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!email || !code || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'E-Mail und 6-stelliger Code erforderlich' });
    }

    // Brute-force protection: cap failed attempts per email at 5 within the
    // code's 10-minute validity window. After 5 failures we invalidate the
    // code so the attacker has to request a new one (rate-limited by IP).
    const result = await db.query(
      'SELECT id, code, attempts FROM email_verification_codes WHERE email = $1 AND used = FALSE AND expires_at > NOW() ORDER BY id DESC LIMIT 1',
      [email]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Ungültiger oder abgelaufener Code' });
    }

    const row = result.rows[0];
    if ((row.attempts || 0) >= 5) {
      await db.query('UPDATE email_verification_codes SET used = TRUE WHERE id = $1', [row.id]);
      return res.status(429).json({ error: 'Zu viele Versuche. Fordere einen neuen Code an.' });
    }

    // Constant-time compare on the 6-digit code itself
    const stored = String(row.code);
    const a = Buffer.from(stored.padEnd(6, '0'));
    const b = Buffer.from(code.padEnd(6, '0'));
    const match = a.length === b.length && crypto.timingSafeEqual(a, b);

    if (!match) {
      await db.query('UPDATE email_verification_codes SET attempts = COALESCE(attempts, 0) + 1 WHERE id = $1', [row.id]).catch(() => {});
      return res.status(400).json({ error: 'Ungültiger oder abgelaufener Code' });
    }

    // Mark as used + stamp verified_at so /register can confirm the OTP step happened
    await db.query(
      'UPDATE email_verification_codes SET used = TRUE, verified_at = NOW() WHERE id = $1',
      [row.id]
    );

    res.json({ verified: true });
  } catch (error) {
    console.error('verifyEmailCode error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// VERIFY EMAIL (with token)
// ==========================================
export const verifyEmail = async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({ error: 'Token erforderlich' });
    }

    // Only accept email-verification tokens (ev_ prefix) — not password-reset tokens
    const result = await db.query(
      "SELECT * FROM password_reset_tokens WHERE token = $1 AND token LIKE 'ev_%' AND used = FALSE AND expires_at > NOW()",
      [token]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Ungültiger oder abgelaufener Link.' });
    }

    const resetToken = result.rows[0];

    // Mark user as verified
    await db.query('UPDATE users SET is_verified = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [resetToken.user_id]);

    // Mark token as used
    await db.query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [resetToken.id]);

    res.json({ message: 'E-Mail erfolgreich verifiziert!' });
  } catch (error) {
    console.error('VerifyEmail error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};
// ==========================================
// GOOGLE OAUTH LOGIN
// ==========================================
export const googleLogin = async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ error: 'Google credential fehlt' });

    let email, name, picture, googleId;
    const clientId = process.env.GOOGLE_CLIENT_ID;

    // Detect token type: ID tokens are 3-part JWTs; access tokens are opaque strings.
    // useGoogleLogin (implicit flow) gives an access_token; GoogleLogin component gives an id_token.
    // We support both so the frontend can use either approach.
    const isIdToken = credential.split('.').length === 3;

    if (clientId && isIdToken) {
      // Preferred path: verify ID token audience against our client ID (most secure)
      try {
        const oauthClient = new OAuth2Client(clientId);
        const ticket = await oauthClient.verifyIdToken({ idToken: credential, audience: clientId });
        const payload = ticket.getPayload();
        // Only trust a PROVEN email — finishGoogleLogin links this address onto
        // any existing local account with the same email, so an unverified
        // Google email could hijack a password account sharing that address.
        if (payload.email_verified === false) {
          return res.status(401).json({ error: 'Google-E-Mail ist nicht verifiziert' });
        }
        email    = payload.email;
        name     = payload.name;
        picture  = payload.picture;
        googleId = payload.sub;
      } catch {
        return res.status(401).json({ error: 'Google Token ungültig' });
      }
    } else {
      // Access token path (useGoogleLogin implicit flow). SECURITY: Google's
      // userinfo endpoint returns the token owner's profile for ANY valid
      // access token, regardless of which OAuth client minted it — so an access
      // token issued for a DIFFERENT app would be accepted here and let an
      // attacker sign in as that user. We MUST verify the token's audience
      // (aud/azp) matches OUR client id before trusting it.
      const expectedAud = process.env.GOOGLE_CLIENT_ID;
      if (!expectedAud) {
        return res.status(503).json({ error: 'Google-Login ist nicht konfiguriert' });
      }
      const tokenInfoRes = await fetch(
        `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(credential)}`
      );
      if (!tokenInfoRes.ok) return res.status(401).json({ error: 'Google Token ungültig' });
      const tokenInfo = await tokenInfoRes.json();
      if (tokenInfo.aud !== expectedAud && tokenInfo.azp !== expectedAud) {
        return res.status(401).json({ error: 'Google Token ungültig' });
      }

      const googleRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${credential}` },
      });
      if (!googleRes.ok) return res.status(401).json({ error: 'Google Token ungültig' });
      const data = await googleRes.json();
      if (!data.email) return res.status(401).json({ error: 'Google Token ungültig' });
      // Require a verified email (tokeninfo/userinfo return it as string/bool)
      // before linking — see the ID-token path for the account-hijack rationale.
      const gVerified = data.email_verified ?? tokenInfo.email_verified;
      if (gVerified === false || gVerified === 'false') {
        return res.status(401).json({ error: 'Google-E-Mail ist nicht verifiziert' });
      }
      // Defense in depth: tokeninfo.sub must match the userinfo subject.
      if (tokenInfo.sub && data.sub && tokenInfo.sub !== data.sub) {
        return res.status(401).json({ error: 'Google Token ungültig' });
      }
      email    = data.email;
      name     = data.name;
      picture  = data.picture;
      googleId = data.sub;
    }

    await finishGoogleLogin({ email, name, picture, googleId, attribution: req.body.attribution }, res);
  } catch (err) {
    console.error('Google login error:', err);
    res.status(500).json({ error: 'Google Login fehlgeschlagen' });
  }
};

// Shared find-or-create + token issuance for BOTH Google entry points
// (googleLogin's credential/access-token paths above, and googleLoginCode's
// auth-code exchange below) — same user record, same session shape either way.
async function finishGoogleLogin({ email, name, picture, googleId, attribution }, res) {
  if (!email) return res.status(400).json({ error: 'Kein E-Mail von Google' });
  email = normalizeEmail(email);
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Ungültige E-Mail von Google' });

  // Find or create user
  let userResult = await db.query(
    'SELECT id, google_id, avatar_url FROM users WHERE LOWER(email) = $1 OR google_id = $2',
    [email, googleId]
  );

  let userId;
  if (userResult.rows.length > 0) {
    // Existing user — link google_id if not set
    userId = userResult.rows[0].id;
    if (!userResult.rows[0].google_id) {
      await db.query('UPDATE users SET google_id = $1, updated_at = NOW() WHERE id = $2', [googleId, userId]);
    }
    if (picture && !userResult.rows[0].avatar_url) {
      await db.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [picture, userId]);
    }
  } else {
    // New user — create account (no password, Google-only).
    // date_of_birth is NULL here; completeOnboarding collects and 18+-validates
    // it before it will mark onboarding done. That was NOT true until
    // 2026-09-15 — onboarding never asked, so Google accounts stayed ageless
    // and unchecked (Tina spotted one in the wild). If you change onboarding,
    // keep that requirement or this comment becomes a lie again.
    const insert = await db.query(
      `INSERT INTO users (email, name, avatar_url, google_id, is_verified, auth_provider)
       VALUES ($1, $2, $3, $4, TRUE, 'google') RETURNING id`,
      [email, name || email.split('@')[0], picture || null, googleId]
    );
    userId = insert.rows[0].id;
    await saveSignupSource(userId, attribution); // B08 (Tobi, 09.12.2026)

    // Initialize boost wallet
    await db.query(
      'INSERT INTO boost_credits (user_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [userId]
    );
    const refCode = 'JAMIE-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    await db.query(
      'INSERT INTO referral_codes (user_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [userId, refCode]
    );
  }

  const fullUser = await db.query(`SELECT ${SAFE_USER_COLS} FROM users WHERE id = $1`, [userId]);
  const user = fullUser.rows[0];
  parseUserJSONFields(user);
  await healOnboardingFlag(db, user);   // a profile completed in the editor (utils/profileCompleteness.js)

  const token = generateToken(user.id);
  setAuthCookie(res, token);
  res.json({ user, token });
}

// ==========================================
// GOOGLE OAUTH LOGIN — auth-code redirect flow
// ==========================================
// The popup-based implicit flow (googleLogin above) can't complete inside the
// Android Play-Store TWA / an installed PWA: the popup can't post the token
// back to the WebView, so the button silently dead-ended (Tina's uncle + Karl
// on Samsung, 2026-07-20). This is a full-page redirect flow instead — no
// popup, works everywhere a WebView can navigate. Frontend sends Google's the
// one-time `code` + the exact `redirectUri` it was issued for (OAuth2 requires
// the token-exchange redirect_uri to match the authorize-request one byte for
// byte); we exchange it server-side (needs GOOGLE_CLIENT_SECRET — a "Web
// application" OAuth client has one, unlike the client id alone used above)
// and reuse the same verified-ID-token → find-or-create-user path.
export const googleLoginCode = async (req, res) => {
  try {
    const { code, redirectUri } = req.body;
    if (!code || !redirectUri) {
      return res.status(400).json({ error: 'Google-Code fehlt' });
    }
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return res.status(503).json({ error: 'Google-Login ist nicht konfiguriert' });
    }

    const oauthClient = new OAuth2Client(clientId, clientSecret, redirectUri);
    let tokens;
    try {
      ({ tokens } = await oauthClient.getToken(code));
    } catch {
      // Expired/already-used code, redirect_uri mismatch, revoked consent, etc.
      return res.status(401).json({ error: 'Google-Anmeldung fehlgeschlagen oder abgelaufen' });
    }
    if (!tokens?.id_token) return res.status(401).json({ error: 'Google Token ungültig' });

    let payload;
    try {
      const ticket = await oauthClient.verifyIdToken({ idToken: tokens.id_token, audience: clientId });
      payload = ticket.getPayload();
    } catch {
      return res.status(401).json({ error: 'Google Token ungültig' });
    }
    // Only link a proven email (see the finishGoogleLogin account-hijack note).
    if (payload.email_verified === false) {
      return res.status(401).json({ error: 'Google-E-Mail ist nicht verifiziert' });
    }

    await finishGoogleLogin(
      { email: payload.email, name: payload.name, picture: payload.picture, googleId: payload.sub, attribution: req.body.attribution },
      res
    );
  } catch (err) {
    console.error('Google code login error:', err);
    res.status(500).json({ error: 'Google Login fehlgeschlagen' });
  }
};

// ==========================================
// APPLE SIGN-IN
// ==========================================
// Apple Review 4.8 mandates "Sign in with Apple" whenever any third-party
// social login is offered. The iOS Capacitor build sends the native
// authorization payload (identityToken + givenName/familyName); the web
// fallback path can use the same JWT-based verification.
//
// The identityToken is a JWS signed by Apple. We verify the signature
// against Apple's published JWKS, then trust the contained claims.
//
// Apple intentionally hides the user's real e-mail behind a relay address
// for "Hide my email" users. We accept those as-is — they're valid SMTP.
let _appleJwksClient = null;
async function getAppleJwks() {
  if (_appleJwksClient) return _appleJwksClient;
  const jwksLib = await import('jwks-rsa');
  _appleJwksClient = jwksLib.default({
    jwksUri: 'https://appleid.apple.com/auth/keys',
    cache: true, cacheMaxAge: 24 * 60 * 60 * 1000,    // 24h — Apple rotates rarely
    rateLimit: true, jwksRequestsPerMinute: 10,
  });
  return _appleJwksClient;
}

export const appleLogin = async (req, res) => {
  try {
    const { identity_token, user: appleUser } = req.body || {};
    if (!identity_token) return res.status(400).json({ error: 'Apple identity_token fehlt' });

    // Decode + verify with Apple's JWKS.
    const jwt = (await import('jsonwebtoken')).default;
    const decodedHeader = jwt.decode(identity_token, { complete: true });
    if (!decodedHeader?.header?.kid) return res.status(401).json({ error: 'Apple Token ungültig' });

    const jwks = await getAppleJwks();
    const key = await new Promise((resolve, reject) => {
      jwks.getSigningKey(decodedHeader.header.kid, (err, k) => err ? reject(err) : resolve(k));
    });

    const expectedAud = process.env.APPLE_IAP_BUNDLE_ID || 'com.jamie-app.app';
    let payload;
    try {
      payload = jwt.verify(identity_token, key.getPublicKey(), {
        algorithms: ['RS256'],
        issuer: 'https://appleid.apple.com',
        audience: expectedAud,
      });
    } catch {
      return res.status(401).json({ error: 'Apple Token ungültig' });
    }

    let email = payload.email;
    const appleId = payload.sub;
    if (!appleId) return res.status(400).json({ error: 'Kein Apple-Subject' });
    // Apple emails are normally verified, but guard defensively before linking
    // this address onto any existing local account (email_verified is a string).
    if (email && (payload.email_verified === false || payload.email_verified === 'false')) {
      return res.status(401).json({ error: 'Apple-E-Mail ist nicht verifiziert' });
    }

    // On a first sign-in Apple returns the user's name in the request body
    // (NOT the token). After that, the name is gone forever — we have to
    // persist it the first time we see it.
    const fullName = appleUser?.givenName || appleUser?.familyName
      ? [appleUser?.givenName, appleUser?.familyName].filter(Boolean).join(' ')
      : null;

    if (email) {
      email = normalizeEmail(email);
      if (!isValidEmail(email)) email = null;   // fall back to apple_id lookup
    }

    // Find by apple_id first (stable), then by email if linked.
    let userResult = await db.query(
      `SELECT id, apple_id, email, name, avatar_url
         FROM users
        WHERE apple_id = $1
           OR ($2::text IS NOT NULL AND LOWER(email) = $2)`,
      [appleId, email],
    );

    let userId;
    if (userResult.rows.length > 0) {
      userId = userResult.rows[0].id;
      if (!userResult.rows[0].apple_id) {
        await db.query('UPDATE users SET apple_id = $1, updated_at = NOW() WHERE id = $2', [appleId, userId]);
      }
    } else {
      // New account. Apple-only users have no password; their identity is
      // proved by Apple's signed token on every login. Email may be a
      // private relay address ("@privaterelay.appleid.com") — that's fine.
      if (!email) {
        // Truly anonymous Apple users (rejected sharing email) — synthesize
        // a placeholder so DB email-NOT-NULL holds. The user can update it
        // during onboarding.
        email = `apple_${appleId.replace(/[^a-zA-Z0-9]/g, '')}@apple.local`;
      }
      const displayName = fullName || (email.split('@')[0]);
      const insert = await db.query(
        `INSERT INTO users (email, name, apple_id, is_verified, auth_provider)
         VALUES ($1, $2, $3, TRUE, 'apple') RETURNING id`,
        [email, displayName, appleId],
      );
      userId = insert.rows[0].id;
      await saveSignupSource(userId, req.body?.attribution); // B08 (Tobi, 09.12.2026)

      await db.query('INSERT INTO boost_credits (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
      const refCode = 'JAMIE-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      await db.query(
        'INSERT INTO referral_codes (user_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [userId, refCode],
      );
    }

    const fullUser = await db.query(`SELECT ${SAFE_USER_COLS} FROM users WHERE id = $1`, [userId]);
    const user = fullUser.rows[0];
    parseUserJSONFields(user);
    await healOnboardingFlag(db, user);   // a profile completed in the editor (utils/profileCompleteness.js)

    const token = generateToken(user.id);
    setAuthCookie(res, token);
    res.json({ user, token });
  } catch (err) {
    console.error('Apple login error:', err);
    res.status(500).json({ error: 'Apple Login fehlgeschlagen' });
  }
};

// ==========================================
// LOGOUT — clears the httpOnly auth cookie
// ==========================================
export const logout = (_req, res) => {
  clearAuthCookie(res);
  res.json({ message: 'Logged out successfully' });
};


// ==========================================
// PRIVACY PREFERENCES (Settings → Privatsphäre)
// ==========================================
// Its own route rather than a fourth key on /api/push/preferences: a read
// receipt is not a push preference, and a route whose name lies is how the
// next reader ends up "fixing" one of them into the other.
//
// Same shape as updatePushPreferences deliberately — column names come from
// this allowlist, never from the body, and only REAL booleans are written so a
// one-key PUT cannot reset anything else.
const PRIVACY_PREF_KEYS = ['read_receipts'];
export const updatePrivacyPreferences = async (req, res) => {
  if (req.isGuest || !req.userId) {
    return res.status(403).json({ error: 'Gäste haben keine Einstellungen' });
  }
  const keys = PRIVACY_PREF_KEYS.filter(k => typeof req.body?.[k] === 'boolean');
  if (!keys.length) {
    return res.status(400).json({ error: 'Keine gültige Einstellung übergeben' });
  }
  try {
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    const { rows } = await db.query(
      `UPDATE users SET ${sets}, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
    RETURNING read_receipts`,
      [req.userId, ...keys.map(k => req.body[k])]
    );
    if (!rows.length) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Error updating privacy preferences:', err);
    res.status(500).json({ error: 'Einstellung konnte nicht gespeichert werden' });
  }
};
