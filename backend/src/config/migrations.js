// Startup DB migrations — extracted from server.js so they can run in tests
// (integration smoke tests) without booting the HTTP server. Every step is
// idempotent (CREATE/ALTER ... IF NOT EXISTS) and failure-isolated via migrate().
import db from './database.js';
import { Sentry } from './sentry.js';
import { DEFAULT_NOTIFY_RADIUS_KM } from '../utils/geoRadius.js';
import { PROFILE_COMPLETE_SQL } from '../utils/profileCompleteness.js';

// Failure ledger (audit 2026-09-02, operability): steps stay log-and-continue
// (the fresh-DB bootstrap deliberately tolerates step errors — schema.sql runs
// first there), but failures are now RECORDED and surfaced via
// getMigrationHealth() + Sentry instead of vanishing into the boot log.
const _migrationFailures = []; // { label, message }
// null = healthy; a string = the post-migration schema assertion failed and
// /api/health reports this instance degraded (Railway pulls it from rotation).
let _schemaAssertionError = null;

// Helper: run a single migration step, log and continue on error
const migrate = async (label, fn) => {
  try {
    await fn();
  } catch (err) {
    console.error(`⚠️ Migration "${label}" failed: ${err.message}`);
    _migrationFailures.push({ label, message: err.message });
    Sentry.captureException?.(err, { tags: { area: 'migrations' }, extra: { label } });
  }
};

// Invariants the app cannot serve correctly without — checked AFTER the
// steps. Distinct from per-step failures: a missing optional index is noise,
// a missing revocation column is an incident. Each probe throws on a missing
// table/column (42P01/42703).
const CRITICAL_SCHEMA_PROBES = [
  ['users.sessions_valid_after (session revocation)', 'SELECT sessions_valid_after FROM users LIMIT 1'],
  ['users.date_of_birth_changed (DOB lock)', 'SELECT date_of_birth_changed FROM users LIMIT 1'],
  ['groups.parent_club_id (club events)', 'SELECT parent_club_id FROM groups LIMIT 1'],
  ['group_members (membership core)', 'SELECT user_id FROM group_members LIMIT 1'],
  ['messages.message_type (system messages)', 'SELECT message_type FROM messages LIMIT 1'],
  ['direct_messages (DM core)', 'SELECT id FROM direct_messages LIMIT 1'],
  ['email_verification_codes (signup OTP)', 'SELECT code, attempts, verified_at FROM email_verification_codes LIMIT 1'],
  ['push_subscriptions (push delivery)', 'SELECT id FROM push_subscriptions LIMIT 1'],
  // In SAFE_USER_COLS → a silently failed ALTER would 500 EVERY profile load.
  ['users.push_* (Settings toggles, read by every profile SELECT)', 'SELECT push_reminders, push_friends, push_recommendations FROM users LIMIT 1'],
  ['users.read_receipts (Lesebestaetigungen opt-out)', 'SELECT read_receipts FROM users LIMIT 1'],
  ['group_members receipt watermarks', 'SELECT last_delivered_at, receipt_read_at FROM group_members LIMIT 1'],
];

// „Sichtbar bis 17.12.“ means all of the 17th in Vienna: since 16.11.2026 a
// bare date is stored as 23:59:59 there, as UTC wall clock like every
// timestamp here (dealController visibleUntilFrom). Before, it was stored as
// midnight UTC, so every dated deal saved until the deploy goes dark at 01:00
// (02:00 in summer) on its last day — until someone saves it again. This
// moves those midnights to the end of their day in Vienna: the day after,
// 00:00 there, minus a second, which also holds on the clock-change days.
// Values saved since are 22:59:59 or 21:59:59 UTC, never midnight, so they
// stay as they are and a second run changes nothing. Data only. Run once at
// boot (the one-shot near the end of runStartupMigrations); its own function
// so the smoke test can run it against real Postgres. `q` is the pool or a
// client in a transaction. → the number of deals moved.
const moveLegacyDealEndsToViennaDayEnd = async (q = db) => {
  const { rowCount } = await q.query(
    `UPDATE deals
        SET visible_until = ((((visible_until::date + 1)::timestamp AT TIME ZONE 'Europe/Vienna')
                              - INTERVAL '1 second') AT TIME ZONE 'UTC')
      WHERE visible_until IS NOT NULL AND visible_until::time = '00:00:00'`
  );
  return rowCount;
};

// The automatic join/leave lines written before messages.system_kind existed
// carry no kind (Video-Befunde 30.11.2026, Tobi: Variante B — the chat list's
// preview skips 'join' and 'leave'). They are marked once by the four German
// templates the server ever wrote: „… ist der Gruppe beigetreten 🎉“, „… hat
// die Gruppe verlassen 👋“ (utils/systemMessage.js SYSTEM_TEXTS) and the club
// variants „… ist dem Club beigetreten 🎉“ / „… hat den Club verlassen 👋“
// (removed 21.07.2026, their lines are still there). System texts are German
// server constants — there is no other language to know. Only rows with
// message_type 'system' and no kind are touched; a member's own text never.
//
// In id ranges along the primary key, each its own short transaction with a
// lock and a statement timeout, so a big messages table never holds the boot.
// A failure stops here — the rows not reached keep showing in the preview as
// before — and the next boot carries on: the marker in one_shot_migrations is
// written only once every range is through. Run near the end of
// runStartupMigrations; its own function so the smoke test can run it against
// real Postgres. → the number of rows marked.
const SYSTEM_KIND_BACKFILL = '2026-11-30_messages_system_kind';
const backfillSystemKinds = async ({ batch = 20000 } = {}) => {
  const done = await db.query('SELECT 1 FROM one_shot_migrations WHERE name = $1', [SYSTEM_KIND_BACKFILL]);
  if (done.rowCount > 0) return 0;
  const range = (await db.query('SELECT MIN(id) AS lo, MAX(id) AS hi FROM messages')).rows[0] || {};
  let marked = 0;
  if (range.lo != null) {
    for (let from = Number(range.lo); from <= Number(range.hi); from += batch) {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL lock_timeout = '5s'`);
        await client.query(`SET LOCAL statement_timeout = '30s'`);
        const r = await client.query(
          `UPDATE messages
              SET system_kind = CASE WHEN content LIKE '% beigetreten 🎉' THEN 'join' ELSE 'leave' END
            WHERE id >= $1 AND id < $2
              AND message_type = 'system'
              AND system_kind IS NULL
              AND (content LIKE '% ist der Gruppe beigetreten 🎉' OR content LIKE '% ist dem Club beigetreten 🎉'
                OR content LIKE '% hat die Gruppe verlassen 👋' OR content LIKE '% hat den Club verlassen 👋')`,
          [from, from + batch]
        );
        await client.query('COMMIT');
        marked += r.rowCount;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }
  }
  await db.query('INSERT INTO one_shot_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [SYSTEM_KIND_BACKFILL]);
  return marked;
};

const runStartupMigrations = async () => {
  // Wait up to 90s for DB to be reachable before running migrations.
  // Railway Postgres can take 60-75s to accept connections on a cold start.
  for (let attempt = 1; attempt <= 18; attempt++) {
    try {
      await db.query('SELECT 1');
      break;
    } catch {
      if (attempt === 18) {
        console.error('⚠️ DB not reachable after 90s — startup migrations skipped');
        return;
      }
      console.log(`[migrations] Waiting for DB... (${attempt}/18)`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }

  // Each block runs independently — a failing index never skips a critical table.

  // ── Critical app tables ────────────────────────────────────────────────────
  await migrate('email_verification_codes', () => db.query(`
    CREATE TABLE IF NOT EXISTS email_verification_codes (
      id         SERIAL PRIMARY KEY,
      email      VARCHAR(255) NOT NULL,
      code       VARCHAR(6)   NOT NULL,
      expires_at TIMESTAMPTZ  NOT NULL,
      used       BOOLEAN      DEFAULT FALSE,
      created_at TIMESTAMPTZ  DEFAULT NOW()
    )`));
  await migrate('idx_evc_email', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_evc_email ON email_verification_codes(email)`));
  await migrate('email_verification_codes attempts col', () =>
    db.query(`ALTER TABLE email_verification_codes ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`));
  // Binds a successful OTP verification to a subsequent /register call. Without this,
  // the OTP step lives only on the frontend and /api/auth/register can be called
  // directly with any email, enabling account-squatting against waitlisted users.
  await migrate('email_verification_codes verified_at col', () =>
    db.query(`ALTER TABLE email_verification_codes ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ`));

  // Case-insensitive email uniqueness. The base schema has UNIQUE(email)
  // which is case-sensitive — so "User@x.com" and "user@x.com" could
  // create separate accounts. This expression index enforces normalization
  // at the DB layer regardless of code path.
  await migrate('users LOWER(email) unique', () =>
    db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email))`));

  // Trigram indexes so the admin user search (name / email / location ILIKE
  // '%term%') uses an index instead of a full table scan as the user base
  // grows. One GIN index per column matches each ILIKE predicate; the planner
  // BitmapOrs them. pg_trgm is a trusted extension (installable without
  // superuser on PG13+). All wrapped in migrate() so a permissions failure on
  // a locked-down host degrades to a seq scan rather than blocking boot.
  await migrate('pg_trgm extension', () =>
    db.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`));
  await migrate('idx_users_name_trgm', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_users_name_trgm ON users USING gin (name gin_trgm_ops)`));
  await migrate('idx_users_email_trgm', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_users_email_trgm ON users USING gin (email gin_trgm_ops)`));
  await migrate('idx_users_location_trgm', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_users_location_trgm ON users USING gin (location gin_trgm_ops)`));

  // Public likes on Hall-of-Fame "moment" posts. One row per (group, user);
  // the poster (group owner) gets a push on each new like and the count shows
  // on the card. Kept separate from group_favorites (private bookmarks).
  await migrate('event_likes', () => db.query(`
    CREATE TABLE IF NOT EXISTS event_likes (
      group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (group_id, user_id)
    )`));
  await migrate('idx_event_likes_group', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_event_likes_group ON event_likes(group_id)`));

  // Pin name length at the DB layer too — the base schema declared
  // VARCHAR with no limit (unbounded), so a single user could push
  // a megabyte-long name through that bypassed app-layer validation.
  //
  // Probed first: this ALTER takes an ACCESS EXCLUSIVE lock on `users` and
  // rebuilds every index on the column (including the trgm GIN index created
  // just above), and it ran on EVERY boot — every deploy, restart, replica and
  // crash-loop iteration — while server.listen() has already started accepting
  // traffic. At 60k users, two replicas booting after a deploy would block each
  // other while every authenticated request queued behind the lock. The schema
  // itself records whether this ran, so no marker table is needed.
  // Audit 2026-09-15, finding 25.
  await migrate('users name length cap', async () => {
    const { rows } = await db.query(
      `SELECT character_maximum_length AS len FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'name'`
    );
    if (rows.length && rows[0].len === 100) return;   // already applied
    await db.query(`ALTER TABLE users ALTER COLUMN name TYPE VARCHAR(100)`).catch(() => null);
  });

  // CHECK constraint on groups.type so the enum can't be bypassed.
  await migrate('chk_groups_type', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_groups_type
        CHECK (type IN ('group','club','event'));
    EXCEPTION WHEN duplicate_object THEN NULL;
              WHEN check_violation THEN NULL;
    END $$`));

  // Multi-category: a club/group can belong to several (sub)categories. The
  // singular `category` stays the PRIMARY (= categories[0]) so all existing
  // single-category display + filter code keeps working unchanged; `categories`
  // holds the full set for OR-match discovery.
  await migrate('groups.categories', () =>
    db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS categories text[]`));

  // Lat/lng must be within valid earth bounds. Without this, app-layer
  // validation can be bypassed by any insert path that forgets to call
  // the validator, and a row with lat=999 silently breaks Haversine.
  await migrate('chk_groups_lat_lng', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_groups_lat_range
        CHECK (lat IS NULL OR (lat BETWEEN -90 AND 90));
    EXCEPTION WHEN duplicate_object THEN NULL;
              WHEN check_violation THEN NULL;
    END $$`).then(() => db.query(`
    DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_groups_lng_range
        CHECK (lng IS NULL OR (lng BETWEEN -180 AND 180));
    EXCEPTION WHEN duplicate_object THEN NULL;
              WHEN check_violation THEN NULL;
    END $$`)));

  // max_members must be sane. A group of 0 or negative members is broken;
  // 10_000 is more than any real social meetup.
  await migrate('chk_groups_max_members', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_groups_max_members
        CHECK (max_members IS NULL OR (max_members BETWEEN 1 AND 10000));
    EXCEPTION WHEN duplicate_object THEN NULL;
              WHEN check_violation THEN NULL;
    END $$`));

  // Country votes ledger so we can deduplicate per (email, country).
  // Without this, joinWaitlist double-counts on every re-submission.
  await migrate('waitlist_votes ledger', async () => {
    await db.query(`CREATE TABLE IF NOT EXISTS waitlist_votes (
      email   VARCHAR(255) NOT NULL,
      country VARCHAR(10)  NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (email, country)
    )`);
  });

  await migrate('analytics_events', () => db.query(`
    CREATE TABLE IF NOT EXISTS analytics_events (
      id          BIGSERIAL PRIMARY KEY,
      user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      event_type  VARCHAR(50)  NOT NULL,
      screen_name VARCHAR(120),
      duration_ms INTEGER,
      metadata    JSONB,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));
  await migrate('idx_analytics_*', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_analytics_user    ON analytics_events(user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_analytics_type    ON analytics_events(event_type)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_analytics_screen  ON analytics_events(screen_name)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_analytics_created ON analytics_events(created_at DESC)`);
  });
  // subject_id: nullable FK-ish reference to whatever the screen is "about"
  // (e.g. the group/club id for ClubDetail/GroupDetail). Lets the admin
  // dashboard answer "which specific club is viewed most?" instead of just
  // "how many ClubDetail views total". Plain INTEGER (no FK) so analytics
  // survive group deletion.
  await migrate('analytics_subject_id', async () => {
    await db.query(`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS subject_id INTEGER`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_analytics_subject ON analytics_events(screen_name, subject_id) WHERE subject_id IS NOT NULL`);
  });

  // Permanent daily growth rollup (investor metrics). One row per day, upserted
  // nightly + backfilled once — survives the 90-day analytics_events purge so
  // DAU/MAU curves and retention cohorts have real long-term history. See
  // jobs/analyticsRollup.js.
  await migrate('analytics_daily', () => db.query(`
    CREATE TABLE IF NOT EXISTS analytics_daily (
      day             DATE PRIMARY KEY,
      dau             INTEGER NOT NULL DEFAULT 0,
      wau             INTEGER NOT NULL DEFAULT 0,
      mau             INTEGER NOT NULL DEFAULT 0,
      new_users       INTEGER NOT NULL DEFAULT 0,
      cohort_size     INTEGER NOT NULL DEFAULT 0,
      retention_d1    REAL,
      retention_d7    REAL,
      retention_d30   REAL,
      groups_created  INTEGER NOT NULL DEFAULT 0,
      events_created  INTEGER NOT NULL DEFAULT 0,
      clubs_created   INTEGER NOT NULL DEFAULT 0,
      joins           INTEGER NOT NULL DEFAULT 0,
      messages        INTEGER NOT NULL DEFAULT 0,
      dms             INTEGER NOT NULL DEFAULT 0,
      friendships     INTEGER NOT NULL DEFAULT 0,
      photos          INTEGER NOT NULL DEFAULT 0,
      updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`));

  await migrate('category_suggestions', () => db.query(`
    CREATE TABLE IF NOT EXISTS category_suggestions (
      id          SERIAL PRIMARY KEY,
      user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      suggestion  TEXT NOT NULL,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));

  await migrate('event_reviews', () => db.query(`
    CREATE TABLE IF NOT EXISTS event_reviews (
      id               SERIAL PRIMARY KEY,
      group_id         INTEGER NOT NULL REFERENCES groups(id)  ON DELETE CASCADE,
      reviewer_id      INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
      reviewed_user_id INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
      was_present      BOOLEAN NOT NULL,
      created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(group_id, reviewer_id, reviewed_user_id)
    )`));
  await migrate('idx_event_reviews_*', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_event_reviews_group    ON event_reviews(group_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_event_reviews_reviewed ON event_reviews(reviewed_user_id)`);
  });
  // Abzeichen-Stufen (2026-10): covering index for the read-time attendance
  // aggregate in utils/attendanceTiers.js — the vote side of it (who, ✓/✗,
  // when) comes from the index instead of heap fetches; groups is joined by
  // its primary key anyway. OPTIONAL by design: until it exists (or if this
  // step fails) idx_event_reviews_reviewed serves the same results, so it is
  // NOT a CRITICAL_SCHEMA_PROBE. Plain build, not CONCURRENTLY: a failed
  // concurrent build leaves an INVALID index that IF NOT EXISTS would then
  // skip forever, and the table is small.
  await migrate('idx_event_reviews_votes (Abzeichen-Stufen)', () => db.query(`
    CREATE INDEX IF NOT EXISTS idx_event_reviews_votes
      ON event_reviews (reviewed_user_id, group_id)
      INCLUDE (reviewer_id, was_present, created_at)
      WHERE reviewer_id <> reviewed_user_id`));
  // Friends feed (Tina, 22.10.2026): the reviewer arm of
  // friendsParticipatedIdsSql looks up the reviews written by a SET of
  // friends — every other index here leads with group_id or reviewed_user_id,
  // so without this it is a sequential scan per request. Same plain build as
  // above (a failed CONCURRENTLY build leaves an INVALID index that IF NOT
  // EXISTS would skip forever). event_reviews lives only in these
  // migrations, so schema.sql stays untouched.
  await migrate('idx_event_reviews_reviewer (Friends-Feed)', () => db.query(`
    CREATE INDEX IF NOT EXISTS idx_event_reviews_reviewer
      ON event_reviews (reviewer_id)`));

  // "Skip" on the post-event attendance modal records a dismissal here instead
  // of a permanent event_reviews sentinel, so the auto-popup stops nagging but
  // the member can still re-open the review manually later.
  await migrate('event_review_dismissals', () => db.query(`
    CREATE TABLE IF NOT EXISTS event_review_dismissals (
      group_id     INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id      INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
      dismissed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (group_id, user_id)
    )`));

  await migrate('users trusted cols', async () => {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_trusted_user BOOLEAN NOT NULL DEFAULT FALSE`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS trusted_count   INTEGER NOT NULL DEFAULT 0`);
  });

  // ISO-3166-1 alpha-2 of the user's launch-market country, geocoded lazily from
  // their profile city and cached here (drives the same-country group feed
  // filter in groupController.getGroups). NULL = not resolved yet → sees all.
  await migrate('users country col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS country VARCHAR(2)`));

  // Session-revocation watermark: any JWT issued (iat) BEFORE this timestamp is
  // rejected by the auth middleware. Bumped to NOW() on password change/reset
  // and account deletion, so those actions evict every previously-issued token
  // (the 30-day stateless JWTs had no revocation path before). NULL = never
  // revoked (the common case), so existing sessions are unaffected on rollout.
  await migrate('users sessions_valid_after col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_valid_after TIMESTAMPTZ`));

  // One-shot repair 2026-08-02: countries were resolved with the UNRESTRICTED
  // Nominatim lookup, whose global top hit for ambiguous Austrian town names
  // (Haag, Neumarkt, Gmünd, …) is often the German namesake — those users got
  // country='DE' persisted and their feed collapsed to the DE box ("sieht nur
  // 1 Gruppe", Arnos Vater). NULL every stored country ONCE; getGroups lazily
  // re-resolves each user via the now market-restricted geocode on their next
  // feed load (24h in-memory cache dedupes popular cities). The marker table
  // makes this run exactly once per database, not on every boot.
  await migrate('one-shot migration marker table', () =>
    db.query(`CREATE TABLE IF NOT EXISTS one_shot_migrations (
      name       TEXT PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT NOW()
    )`));
  await migrate('users.country one-shot re-resolve (2026-08-02)', async () => {
    const claimed = await db.query(
      `INSERT INTO one_shot_migrations (name) VALUES ('2026-08-02_reset_users_country')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (claimed.rowCount > 0) {
      const r = await db.query(`UPDATE users SET country = NULL WHERE country IS NOT NULL`);
      console.log(`   [country-reset] cleared ${r.rowCount} stored countries for re-resolve`);
    }
  });
  // Per-member chat read marker — unread counts for group/club chats are
  // COUNT(non-system messages newer than COALESCE(last_read_at, joined_at)).
  // DEFAULT NOW() is load-bearing twice: (1) Postgres fills EXISTING rows with
  // the default at ALTER time, so the deploy moment counts as "all read" —
  // without it every long-standing group would flood members with their
  // entire message history as unread; (2) new members start stamped at join
  // time, matching the joined_at fallback.
  await migrate('group_members last_read_at', () =>
    db.query(`ALTER TABLE group_members ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMP DEFAULT NOW()`));
  // Per-user "hide chat" flag for group/club chats (mirrors dm_conversations.is_archived
  // for DMs). The chat list moves archived rows into the "Ausgeblendet" section.
  await migrate('group_members archived', () =>
    db.query(`ALTER TABLE group_members ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE`));
  // Per-(group,user) push-notification mute. The bell in the chat header flips
  // this; the message push fan-out skips muted members (Tina 2026-07-31: "Glocke
  // bei jeder Gruppe um Benachrichtigungen an/aus"). Default FALSE = notified.
  await migrate('group_members notifications_muted', () =>
    db.query(`ALTER TABLE group_members ADD COLUMN IF NOT EXISTS notifications_muted BOOLEAN NOT NULL DEFAULT FALSE`));
  // Persistent per-(group,user) join counter. Survives leaving (the
  // group_members row is deleted on leave) so we can cap repeated join/leave
  // churn — a user may join any given group/club at most MAX_JOINS times.
  await migrate('group_join_counts', () =>
    db.query(`
      CREATE TABLE IF NOT EXISTS group_join_counts (
        group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        user_id    INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
        join_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (group_id, user_id)
      )`));
  await migrate('users google_id col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE`));
  await migrate('users apple_id col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS apple_id TEXT UNIQUE`));
  await migrate('groups lat/lng cols', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_lat_lng ON groups(lat, lng) WHERE lat IS NOT NULL AND lng IS NOT NULL`);
  });

  // ── Geofencing & pioneer system ────────────────────────────────────────────
  await migrate('waitlist', () => db.query(`
    CREATE TABLE IF NOT EXISTS waitlist (
      id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE,
      country VARCHAR(10), ip VARCHAR(50),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`));
  await migrate('idx_waitlist_country', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_waitlist_country ON waitlist(country)`));
  await migrate('country_votes', () =>
    db.query(`CREATE TABLE IF NOT EXISTS country_votes (country VARCHAR(10) PRIMARY KEY, votes INTEGER NOT NULL DEFAULT 0)`));
  await migrate('users pioneer/admin cols', async () => {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_pioneer BOOLEAN NOT NULL DEFAULT FALSE`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin   BOOLEAN NOT NULL DEFAULT FALSE`);
  });
  await migrate('pioneer_claims', () => db.query(`
    CREATE TABLE IF NOT EXISTS pioneer_claims (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
      lat_cell NUMERIC(6,2) NOT NULL, lng_cell NUMERIC(6,2) NOT NULL,
      claimed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(lat_cell, lng_cell))`));
  await migrate('idx_pioneer_claims_cell', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_pioneer_claims_cell ON pioneer_claims(lat_cell, lng_cell)`));

  // ── Schema additions ───────────────────────────────────────────────────────
  await migrate('users.last_seen col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ`));
  // Pinnwand = separate Pinterest-style gallery, distinct from the profile
  // carousel `photos`. JSON array of image URLs.
  await migrate('users.pinnwand col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pinnwand JSONB NOT NULL DEFAULT '[]'::jsonb`));
  // Birthday is editable exactly once after onboarding — this flag records that
  // the single allowed change has been used. Existing users default to FALSE, so
  // everyone keeps their one correction; setting the birthday for the first time
  // (Google sign-ups start NULL) does NOT flip it. Enforced in updateProfile.
  await migrate('users.date_of_birth_changed col', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth_changed BOOLEAN NOT NULL DEFAULT FALSE`));
  await migrate('groups.deleted_at', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_deleted_at ON groups(deleted_at) WHERE deleted_at IS NULL`);
  });
  await migrate('groups.parent_club_id', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS parent_club_id INTEGER REFERENCES groups(id) ON DELETE CASCADE`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_parent_club ON groups(parent_club_id) WHERE parent_club_id IS NOT NULL`);
  });
  // Approval workflow for user-created clubs.
  // Default 'approved' so existing rows + Admin/seed creates stay visible.
  // createClub flips to 'pending' for non-admin owners; admins can then
  // approve/reject via /api/admin/clubs/*.
  await migrate('groups.approval_status', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'approved'`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_approval_status ON groups(approval_status) WHERE type = 'club'`);
    await db.query(`DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_groups_approval_status
        CHECK (approval_status IN ('approved','pending','rejected'));
    EXCEPTION WHEN duplicate_object THEN NULL;
              WHEN check_violation THEN NULL;
    END $$`);
  });
  // An event that never happened: the post-event review prompt asks members
  // "who was there" — for a no-show event there's no honest answer, and forcing
  // it pollutes attendance data. The owner marking the event "did not take
  // place" flips this flag; getPendingReviews then stops prompting anyone for it.
  await migrate('groups.did_not_take_place', () =>
    db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS did_not_take_place BOOLEAN NOT NULL DEFAULT FALSE`));
  await migrate('friendships.expires_at', async () => {
    await db.query(`ALTER TABLE friendships ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_friendships_expires ON friendships(expires_at) WHERE status = 'pending'`);
  });

  // ── Deals table ────────────────────────────────────────────────────────────
  await migrate('deals', () => db.query(`
    CREATE TABLE IF NOT EXISTS deals (
      id           SERIAL PRIMARY KEY,
      name         VARCHAR(255) NOT NULL,
      category     VARCHAR(100) NOT NULL DEFAULT 'Lokal',
      deal_label   VARCHAR(100) NOT NULL,
      description  TEXT,
      address      VARCHAR(255),
      lat          DOUBLE PRECISION,
      lng          DOUBLE PRECISION,
      photos       JSONB NOT NULL DEFAULT '[]',
      is_active    BOOLEAN NOT NULL DEFAULT TRUE,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));
  await migrate('deals indexes', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_deals_active ON deals(is_active) WHERE is_active = TRUE`);
    await db.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS booking_url TEXT`);
  });
  // Cooperation deals: admin sets "Sichtbar bis" so promos expire automatically.
  // NULL = no expiry. Filtered server-side; client never needs to check.
  await migrate('deals.visible_until', async () => {
    await db.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS visible_until TIMESTAMP`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_deals_visible_until ON deals(visible_until) WHERE is_active = TRUE`);
  });

  // Global redemption cap: once this many distinct users have redeemed a deal it
  // auto-goes-offline (dropped from the public feed + no further redemptions) —
  // Robert (2026-06-17): "nach 100 Leuten nehmen wir den deal offline". DEFAULT 100
  // applies the rule to all deals (incl. existing rows); admins can raise it or set
  // NULL for unlimited per deal. Per-user cap (1) is separate, see dealController.
  await migrate('deals.max_redemptions', async () => {
    await db.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS max_redemptions INTEGER DEFAULT 100`);
  });

  // Recurring deals: a perk can be redeemable once per day / week instead of
  // once-ever — e.g. SOHO's "Welcome Shot jeden Donnerstag". redeem_interval
  // ('once' | 'daily' | 'weekly') drives a period_key on each redemption; the
  // UNIQUE(deal_id, user_id, period_key) then enforces "once per period"
  // atomically (replaces the old once-ever UNIQUE(deal_id, user_id)).
  await migrate('deals.redeem_interval', () =>
    db.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS redeem_interval TEXT NOT NULL DEFAULT 'once'`));
  // Weekday-restricted deals: a bar can limit redemption to specific weekdays
  // (e.g. "nur donnerstags"). redeem_days holds ISO weekday numbers (1=Mon …
  // 7=Sun); NULL/empty = any day. Redemption is gated server-side; the client
  // disables the button + labels it on other days.
  await migrate('deals.redeem_days', () =>
    db.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS redeem_days INTEGER[]`));
  // "Neue Runde starten" (Tina 24.09.2026, Liberi-Deal): an admin can reopen a
  // 'once' deal so everyone may redeem it again — without deleting the old
  // redemptions (stats keep counting). The round is part of the period_key
  // ('once' for round 0 = every existing row, 'once:N' afterwards), so the
  // UNIQUE(deal_id, user_id, period_key) index does the per-round enforcement
  // and the global cap counts the CURRENT round only.
  await migrate('deals.redeem_round', () =>
    db.query(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS redeem_round INTEGER NOT NULL DEFAULT 0`));

  // ── Subscriptions table (Stripe Pro) ─────────────────────────────────────────
  await migrate('subscriptions', () => db.query(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id                     SERIAL PRIMARY KEY,
      user_id                INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      stripe_customer_id     TEXT,
      stripe_subscription_id TEXT UNIQUE,
      status                 TEXT NOT NULL DEFAULT 'pending',
      current_period_end     TIMESTAMPTZ,
      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`));
  await migrate('idx_subscriptions_user', () =>
    db.query(`CREATE INDEX IF NOT EXISTS subscriptions_user_id_idx ON subscriptions(user_id)`));
  // At most ONE active-ish subscription per user, enforced by the DB as a
  // backstop to the advisory lock in createSubscription. If a race ever slips
  // two rows toward active/trialing, the webhook flipping the second one fails
  // here and it stays 'pending' (safe) rather than double-billing the user.
  await migrate('subscriptions one-active-per-user', () =>
    db.query(`CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_one_active_per_user
              ON subscriptions (user_id)
              WHERE status IN ('active','trialing','canceling')`));

  // ── Boost & Referral system ────────────────────────────────────────────────
  // Folded from boost_migration.sql so fresh Railway deploys self-bootstrap
  // these tables. Without this, register() crashes on INSERT INTO boost_credits.
  await migrate('referral_codes', () => db.query(`
    CREATE TABLE IF NOT EXISTS referral_codes (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code       VARCHAR(20) NOT NULL UNIQUE,
      used_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));
  await migrate('idx_referral_codes', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_referral_codes_user ON referral_codes(user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_referral_codes_code ON referral_codes(code)`);
    // Each user owns exactly one referral code — a UNIQUE index so an
    // ON CONFLICT DO NOTHING path can't silently split a user's count across
    // rows. MUST run after the table above exists: it was previously ordered
    // ~330 lines earlier (before the CREATE TABLE) so it never applied on a
    // fresh DB. Idempotent, so it's a no-op on the live DB where it already holds.
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_codes_user_unique ON referral_codes(user_id)`);
  });
  await migrate('boost_credits', () => db.query(`
    CREATE TABLE IF NOT EXISTS boost_credits (
      user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      credits       INTEGER NOT NULL DEFAULT 0,
      total_earned  INTEGER NOT NULL DEFAULT 0
    )`));
  await migrate('boosts', () => db.query(`
    CREATE TABLE IF NOT EXISTS boosts (
      id            SERIAL PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_type   VARCHAR(10) NOT NULL CHECK (target_type IN ('group', 'club')),
      target_id     INTEGER NOT NULL,
      credits_spent INTEGER NOT NULL DEFAULT 1,
      boosted_until TIMESTAMP NOT NULL,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));
  await migrate('idx_boosts_target', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_boosts_target ON boosts(target_type, target_id)`));
  await migrate('boost_transactions', () => db.query(`
    CREATE TABLE IF NOT EXISTS boost_transactions (
      id               SERIAL PRIMARY KEY,
      user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credits          INTEGER NOT NULL,
      amount_cents     INTEGER NOT NULL,
      currency         VARCHAR(3) NOT NULL DEFAULT 'EUR',
      payment_provider VARCHAR(20),
      payment_id       TEXT,
      status           VARCHAR(20) NOT NULL DEFAULT 'pending',
      created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));
  await migrate('idx_boost_txn_payment_id', () =>
    db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_boost_txn_payment_id ON boost_transactions(payment_id) WHERE payment_id IS NOT NULL`));

  // ── Push subscriptions (web-push VAPID + APNs) ────────────────────────────
  // Folded from push_subscriptions_migration.sql.
  await migrate('push_subscriptions', () => db.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id           SERIAL PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform     VARCHAR(10) NOT NULL DEFAULT 'web' CHECK (platform IN ('web', 'apns')),
      endpoint     TEXT,
      p256dh       TEXT,
      auth_key     TEXT,
      device_token TEXT,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, endpoint),
      UNIQUE(user_id, device_token)
    )`));
  await migrate('idx_push_subscriptions_user', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)`));

  // ── Reports / Content Moderation ──────────────────────────────────────────
  // Folded from reports_migration.sql.
  await migrate('reports', () => db.query(`
    CREATE TABLE IF NOT EXISTS reports (
      id              SERIAL PRIMARY KEY,
      reporter_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reported_type   VARCHAR(20) NOT NULL CHECK (reported_type IN ('user', 'group', 'message', 'dm')),
      reported_id     INTEGER NOT NULL,
      reason          VARCHAR(50) NOT NULL CHECK (reason IN ('spam', 'inappropriate', 'harassment', 'fake', 'other')),
      details         TEXT,
      status          VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'resolved', 'dismissed')),
      reviewed_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at     TIMESTAMP,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(reporter_id, reported_type, reported_id)
    )`));
  // Dedupe only OPEN reports (audit 2026-09-15, finding 12). The table-level
  // UNIQUE was status-INDEPENDENT, so once a report had been resolved or
  // dismissed the same reporter could never report that target again: no row,
  // no admin mail, no admin push, nothing in the queue — while the app still
  // showed them "Meldung erfolgreich gesendet. Danke!". The resolve/dismiss
  // buttons added the same day turn that from rare into routine.
  //
  // The constraint must be DROPPED, not merely supplemented: a partial unique
  // index does not override a table-level UNIQUE. Postgres names it
  // <table>_<cols>_key; IF EXISTS covers databases created from schema.sql
  // where it may not exist under that name.
  await migrate('reports open-only dedupe (2026-09-15)', async () => {
    await db.query(`ALTER TABLE reports
      DROP CONSTRAINT IF EXISTS reports_reporter_id_reported_type_reported_id_key`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_open_unique
      ON reports (reporter_id, reported_type, reported_id)
      WHERE status = 'pending'`);
  });
  // 'dm' as a reportable type (2026-09-15). The app-level VALID_TYPES list and
  // this CHECK have to move together: reporting a direct message otherwise
  // passes validation and then dies on
  // "reports_reported_type_check" as a 500 the reporter sees as
  // "Meldung konnte nicht gespeichert werden" -- i.e. harassment reports from
  // DMs would silently never be filed. Caught by the real-Postgres smoke suite;
  // a mocked db.query cannot see a CHECK constraint at all (same lesson as the
  // 42P08 and 42P10 incidents).
  //
  // Constraint names differ between a schema.sql-seeded database and one built
  // by this file, so drop by the generated name AND re-add unconditionally.
  await migrate('reports allow dm type (2026-09-15)', async () => {
    await db.query(`ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_reported_type_check`);
    await db.query(`ALTER TABLE reports ADD CONSTRAINT reports_reported_type_check
      CHECK (reported_type IN ('user', 'group', 'message', 'dm'))`);
  });
  await migrate('idx_reports', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_reports_status   ON reports(status, created_at DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports(reported_type, reported_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_id)`);
  });

  // ── Password reset tokens table ───────────────────────────────────────────
  await migrate('password_reset_tokens', () => db.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token      VARCHAR(255) UNIQUE NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      used       BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`));

  // ── Performance indexes ────────────────────────────────────────────────────
  await migrate('performance indexes', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_is_active     ON groups(is_active) WHERE is_active = TRUE`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_notifications_user   ON notifications(user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_group_members_user   ON group_members(user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_group_members_group  ON group_members(group_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_messages_group       ON messages(group_id, created_at DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_prt_token            ON password_reset_tokens(token)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_prt_expires          ON password_reset_tokens(expires_at) WHERE used = FALSE`);
  });
  // ── Index hygiene + preview-ordering index ─────────────────────────────────
  // schema.sql (the production bootstrap) and the 'performance indexes' block
  // above both create overlapping indexes on the hottest WRITE tables, so every
  // INSERT maintained 3 indexes where 1 suffices. Drop the duplicates/redundant
  // prefixes and add idx_gm_group_joined so the member-preview subqueries
  // (ORDER BY joined_at LIMIT 3/4) stop early instead of scan+sort.
  await migrate('index dedup 2026-06', async () => {
    // messages: keep idx_msg_group_created(group_id, created_at DESC); the other
    // two are an exact dup and a redundant (group_id) prefix.
    await db.query(`DROP INDEX IF EXISTS idx_messages_group`);
    await db.query(`DROP INDEX IF EXISTS idx_msg_group`);
    // group_members: PK is (group_id, user_id) and the new joined index covers
    // group_id-prefix lookups; keep idx_gm_user for the user_id direction only.
    await db.query(`DROP INDEX IF EXISTS idx_group_members_user`);
    await db.query(`DROP INDEX IF EXISTS idx_group_members_group`);
    await db.query(`DROP INDEX IF EXISTS idx_gm_group`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_gm_group_joined ON group_members(group_id, joined_at)`);
    // groups: idx_groups_is_active (partial) + idx_groups_type_active cover
    // these; the bare (is_active) and (type) indexes are redundant.
    await db.query(`DROP INDEX IF EXISTS idx_groups_active`);
    await db.query(`DROP INDEX IF EXISTS idx_groups_type`);
  });
  // ── Hot-path join/favorites/waitlist indexes ──────────────────────────────
  // Every group detail page fires 3+ lookups against these tables. Without
  // composite indexes they are sequential scans even on small tables.
  await migrate('idx_hot_path_tables', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_gjr_group_user   ON group_join_requests(group_id, user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_gjr_pending       ON group_join_requests(group_id, status) WHERE status = 'pending'`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_gfav_group_user  ON group_favorites(group_id, user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_gwl_group_user   ON group_waitlist(group_id, user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_gwl_waiting       ON group_waitlist(group_id, position) WHERE status = 'waiting'`);
  });
  // ── Friendship query indexes ───────────────────────────────────────────────
  // OR-condition friend lookups (requester OR addressee) use these independently.
  await migrate('idx_friendships_directional', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_fs_requester_status  ON friendships(requester_id, status)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_fs_addressee_status  ON friendships(addressee_id, status)`);
  });
  // The only uniqueness was directional UNIQUE(requester_id, addressee_id), so a
  // symmetric race (A→B and B→A at once) could create two rows for one pair.
  // Dedupe any existing unordered-pair duplicates (keep the earliest id), then
  // add a normalized unique index so the reverse direction collides at the DB.
  // The DELETE is a full expression self-join over `friendships` and ran on
  // every boot. Its purpose is permanently satisfied the moment the unique
  // index below exists — the index IS the proof, so probe for it rather than
  // re-deduping a table that can no longer contain duplicates (finding 25).
  await migrate('uniq_friend_pair', async () => {
    const { rows } = await db.query(`SELECT to_regclass('uniq_friend_pair') AS idx`);
    if (!rows[0]?.idx) {
      await db.query(`
        DELETE FROM friendships f
        USING friendships f2
        WHERE f.id > f2.id
          AND LEAST(f.requester_id, f.addressee_id)    = LEAST(f2.requester_id, f2.addressee_id)
          AND GREATEST(f.requester_id, f.addressee_id) = GREATEST(f2.requester_id, f2.addressee_id)`);
    }
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_friend_pair
      ON friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id))`);
  });
  await migrate('groups.chat_only_owner', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS chat_only_owner BOOLEAN DEFAULT FALSE`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_chat_only_owner ON groups(chat_only_owner) WHERE chat_only_owner = TRUE`);
  });
  await migrate('groups.events_owner_only', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS events_owner_only BOOLEAN DEFAULT FALSE`);
  });
  // Tina's call (2026-06-09): default Clubs to "only founder creates events"
  // — most clubs in DACH are operator-led, so the default should match the
  // common case. Existing rows are NOT migrated: that's an explicit choice by
  // each existing owner. Only the column default + new INSERTs change.
  await migrate('groups.events_owner_only default true', async () => {
    await db.query(`ALTER TABLE groups ALTER COLUMN events_owner_only SET DEFAULT TRUE`);
  });
  // Target audience age range. NULL on both sides means "no restriction"
  // (group is visible to everyone), which matches the existing default.
  // "JAMIE Moment" photo: a post-event picture uploaded by the owner from the
  // Hall of Fame page. Decoupled from `image_url` (the pre-event cover) so we
  // can show the planned image until the owner replaces it with the real
  // moment afterwards. Hall of Fame renders moment_photo_url ?? image_url.
  await migrate('groups.moment_photo_url', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS moment_photo_url TEXT`);
  });
  // Timestamp the moment-prompt push so the cron only fires once per event.
  // Stays NULL until the cron sends, then gates re-sends forever (even if the
  // owner later uploads + deletes their moment photo).
  await migrate('groups.moment_prompt_sent_at', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS moment_prompt_sent_at TIMESTAMPTZ`);
  });

  // Weekly recurring events for groups (type='group'). NULL/FALSE = one-off.
  // The `date` column stays as the *first* occurrence; the frontend computes
  // the next occurrence (date + N*7 days) when displaying / exporting to
  // calendar. We deliberately do NOT pre-generate child rows: one weekly
  // event for 5 years would be 260 rows per series, and any change to the
  // start time would fan out to every child. A flag + helper keeps it cheap.
  await migrate('groups.is_recurring_weekly', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS is_recurring_weekly BOOLEAN NOT NULL DEFAULT FALSE`);
  });

  // Paid events (Tina/Tobi 2026-09-03): a Pro-only toggle turns an event from
  // "Kostenfreies Event" into "Kostenpflichtiges Event" with an external ticket
  // link. JAMIE never handles the money — we only link out to the organiser's
  // own ticket shop, so no Stripe Connect / payout obligations here.
  await migrate('groups.ticket_url', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS ticket_url TEXT`);
  });

  await migrate('groups.target_age_min_max', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS target_age_min INTEGER`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS target_age_max INTEGER`);
    // Postgres has no IF NOT EXISTS for table constraints, so wrap each ADD
    // CONSTRAINT in a DO block that swallows duplicate_object errors.
    await db.query(`DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_target_age_range
        CHECK (target_age_min IS NULL OR target_age_min BETWEEN 14 AND 99);
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$`);
    await db.query(`DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_target_age_min_max
        CHECK (target_age_min IS NULL OR target_age_max IS NULL OR target_age_min <= target_age_max);
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$`);
  });
  // Direct messaging tables were only defined in seed schema.sql, so any DB
  // bootstrapped without that seed (e.g. fresh Railway plugin instance) blew up
  // with "relation does not exist" on every DM read/write. These idempotent
  // CREATEs make sure the tables show up on first server start.
  await migrate('direct_messages table', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS direct_messages (
        id                  SERIAL PRIMARY KEY,
        sender_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        receiver_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content             TEXT NOT NULL,
        message_type        VARCHAR(20) DEFAULT 'text',
        is_read             BOOLEAN DEFAULT FALSE,
        is_deleted_sender   BOOLEAN DEFAULT FALSE,
        is_deleted_receiver BOOLEAN DEFAULT FALSE,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_sender ON direct_messages(sender_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_receiver ON direct_messages(receiver_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_conversation ON direct_messages(LEAST(sender_id, receiver_id), GREATEST(sender_id, receiver_id), created_at DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_unread ON direct_messages(receiver_id, is_read) WHERE is_read = FALSE`);
  });
  await migrate('dm_conversations table', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS dm_conversations (
        id              SERIAL PRIMARY KEY,
        user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        other_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_message_id INTEGER REFERENCES direct_messages(id) ON DELETE SET NULL,
        last_message_at TIMESTAMP,
        unread_count    INTEGER DEFAULT 0,
        is_archived     BOOLEAN DEFAULT FALSE,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, other_user_id)
      )
    `);
    // schema.sql-bootstrapped DBs have this table WITHOUT is_archived (the
    // CREATE above no-ops on an existing table) — the first archive tap then
    // 42703'd and was silently dropped. Explicit ALTER covers both paths.
    await db.query(`ALTER TABLE dm_conversations ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE`);
    // getConversations does WHERE user_id = $1 ORDER BY updated_at DESC. The
    // intended composite was historically created as `idx_dmc_user`, which
    // collides with schema.sql's idx_dmc_user(user_id) — IF NOT EXISTS then
    // silently skipped it, so the ORDER BY fell back to a sort. Recreate under
    // a distinct name (table is guaranteed to exist at this point).
    await db.query(`DROP INDEX IF EXISTS idx_dmc_user`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dmc_user_updated ON dm_conversations(user_id, updated_at DESC)`);
  });
  await migrate('idx_groups_category_lower', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_groups_category_lower ON groups(LOWER(category))`));
  await migrate('idx_groups_feed + map', async () => {
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_feed ON groups(type, created_at DESC) WHERE is_active = TRUE AND deleted_at IS NULL`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_map  ON groups(type, category, created_at DESC) WHERE is_active = TRUE AND deleted_at IS NULL AND lat IS NOT NULL AND lng IS NOT NULL`);
  });
  // Discover-events feed: lets Postgres walk upcoming events in date order and
  // stop at LIMIT 60 without sorting the whole events set (clubController.getDiscoverEvents).
  await migrate('idx_groups_event_date', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_groups_event_date ON groups(date) WHERE type = 'event' AND is_active = TRUE AND deleted_at IS NULL`));

  // ── Full-text search (requires pg_trgm extension) ─────────────────────────
  await migrate('pg_trgm + gin indexes', async () => {
    await db.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_name_gin     ON groups USING gin(name gin_trgm_ops)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_desc_gin     ON groups USING gin(description gin_trgm_ops)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_groups_location_gin ON groups USING gin(location gin_trgm_ops)`);
  });

  // ── DB-level CHECK constraints ─────────────────────────────────────────────
  await migrate('chk_friendship_status', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE friendships ADD CONSTRAINT chk_friendship_status
        CHECK (status IN ('pending','accepted','blocked'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`));
  // Fix: original constraint was missing 'rejected' and 'expired', breaking respondFriendRequest and the nightly cron
  await migrate('chk_friendship_status_v2', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE friendships DROP CONSTRAINT IF EXISTS chk_friendship_status;
      ALTER TABLE friendships ADD CONSTRAINT chk_friendship_status
        CHECK (status IN ('pending','accepted','blocked','rejected','expired'));
    END $$`));
  await migrate('chk_gm_role', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE group_members ADD CONSTRAINT chk_gm_role
        CHECK (role IN ('owner','admin','member'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`));

  // ── IAP receipt ledger ────────────────────────────────────────────────────
  // Folded from iap_migration.sql so fresh Railway deploys self-bootstrap
  // without an extra manual step.
  await migrate('iap_receipts', () => db.query(`
    CREATE TABLE IF NOT EXISTS iap_receipts (
      id                BIGSERIAL PRIMARY KEY,
      user_id           BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform          TEXT   NOT NULL CHECK (platform IN ('apple', 'google')),
      product_id        TEXT   NOT NULL,
      product_type      TEXT   NOT NULL CHECK (product_type IN ('boost', 'subscription')),
      transaction_id    TEXT   NOT NULL,
      original_transaction_id TEXT,
      environment       TEXT,
      raw_receipt       TEXT NOT NULL,
      payload           JSONB NOT NULL,
      credited_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at        TIMESTAMPTZ
    )`));
  await migrate('idx_iap_receipts', async () => {
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS iap_receipts_platform_txid_idx ON iap_receipts (platform, transaction_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS iap_receipts_user_idx           ON iap_receipts (user_id, product_type, credited_at DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS iap_receipts_origtx_idx         ON iap_receipts (original_transaction_id) WHERE original_transaction_id IS NOT NULL`);
  });

  // ── Deal redemption ledger ───────────────────────────────────────────────
  // Folded from deal_redemptions_migration.sql so fresh Railway deploys
  // self-bootstrap. UNIQUE (deal_id, user_id) enforces the "once per user"
  // cap at the DB level — even a parallel double-tap can't sneak two rows in.
  await migrate('deal_redemptions', () => db.query(`
    CREATE TABLE IF NOT EXISTS deal_redemptions (
      id          BIGSERIAL PRIMARY KEY,
      deal_id     BIGINT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
      user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (deal_id, user_id)
    )`));
  await migrate('idx_deal_redemptions', () => db.query(
    `CREATE INDEX IF NOT EXISTS deal_redemptions_user_idx ON deal_redemptions (user_id, redeemed_at DESC)`
  ));
  // Per-period redemption uniqueness. MUST run after the deal_redemptions table
  // above exists: it was previously ordered ~370 lines earlier (before the
  // CREATE TABLE), so on a freshly-provisioned DB the period_key column was
  // never added and redeemDeal's INSERT ... (deal_id,user_id,period_key) 500'd.
  // Idempotent, so it's a no-op on the live DB where the column already exists.
  await migrate('deal_redemptions.period_key', async () => {
    await db.query(`ALTER TABLE deal_redemptions ADD COLUMN IF NOT EXISTS period_key TEXT NOT NULL DEFAULT 'once'`);
    // Drop the once-ever uniqueness (auto-named by Postgres) and replace it with
    // a per-period one. Existing rows all carry period_key='once', so they map
    // 1:1 onto the new index without conflict.
    await db.query(`ALTER TABLE deal_redemptions DROP CONSTRAINT IF EXISTS deal_redemptions_deal_id_user_id_key`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS deal_redemptions_period_uq
                    ON deal_redemptions (deal_id, user_id, period_key)`);
  });

  // ── Coming-soon interest signals ──────────────────────────────────────────
  // "Benachrichtige mich" on not-yet-launched features (Pro / buyable Boosts).
  // One row per (user, feature); UNIQUE makes repeat taps idempotent. Lets us
  // notify + optionally discount exactly the interested users at launch.
  await migrate('feature_interest', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS feature_interest (
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        feature    VARCHAR(30) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, feature)
      )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_feature_interest_feature ON feature_interest(feature, created_at DESC)`);
  });

  // ── Profile-completion trigger: drop the unfillable pinterest_url field ────
  // The original trigger counted 10 fields incl. pinterest_url, which has no UI
  // to set it — so a fully completed profile maxed out at 90%. Redefine the
  // function over the 9 reachable fields, then fire a no-op UPDATE so existing
  // rows recompute immediately (BEFORE UPDATE triggers run on every UPDATE).
  await migrate('profile_completion drops pinterest_url', async () => {
    await db.query(`
      CREATE OR REPLACE FUNCTION calculate_profile_completion()
      RETURNS TRIGGER AS $$
      DECLARE
          total_fields INTEGER := 9;
          filled INTEGER := 0;
      BEGIN
          IF NEW.name IS NOT NULL AND NEW.name <> '' THEN filled := filled + 1; END IF;
          IF NEW.gender IS NOT NULL THEN filled := filled + 1; END IF;
          IF NEW.date_of_birth IS NOT NULL THEN filled := filled + 1; END IF;
          IF NEW.bio IS NOT NULL AND NEW.bio <> '' THEN filled := filled + 1; END IF;
          IF NEW.location IS NOT NULL AND NEW.location <> '' THEN filled := filled + 1; END IF;
          IF NEW.avatar_url IS NOT NULL AND NEW.avatar_url <> '' THEN filled := filled + 1; END IF;
          IF NEW.photos IS NOT NULL AND jsonb_array_length(NEW.photos) > 0 THEN filled := filled + 1; END IF;
          IF NEW.interests IS NOT NULL AND jsonb_array_length(NEW.interests) > 0 THEN filled := filled + 1; END IF;
          IF NEW.favorite_song IS NOT NULL THEN filled := filled + 1; END IF;
          NEW.profile_completion := (filled * 100) / total_fields;
          RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`);
    // Recompute every existing row under the new formula (fires the trigger).
    //
    // This has no schema fingerprint to probe, so it uses the marker table the
    // users.country repair above already established. Unguarded it rewrote the
    // large majority of `users` on EVERY boot — two triggers, a new row version
    // and a dead tuple each — while the instance was already serving traffic,
    // with both replicas serialising on the same row locks after a deploy
    // (finding 25). CREATE OR REPLACE FUNCTION above stays unconditional: it is
    // catalog-only and must track schema.sql.
    const claimed = await db.query(
      `INSERT INTO one_shot_migrations (name) VALUES ('2026-08_profile_completion_recompute')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (claimed.rowCount > 0) {
      const r = await db.query(`UPDATE users SET updated_at = NOW() WHERE profile_completion <> 100`);
      console.log(`   [profile-completion] recomputed ${r.rowCount} rows`);
    }
  });

  // ── Website contact form (jamie-app.com footer) ──────────────────────────
  // Source of truth for contact submissions; each row is also forwarded via
  // email (best-effort) to CONTACT_EMAIL / office@jamie-app.com.
  await migrate('contact_messages', () => db.query(`
    CREATE TABLE IF NOT EXISTS contact_messages (
      id         SERIAL PRIMARY KEY,
      first_name VARCHAR(100) NOT NULL,
      last_name  VARCHAR(100) NOT NULL,
      email      VARCHAR(254) NOT NULL,
      message    TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`));

  // ── In-app feedback (FeedbackModal → admin dashboard) ────────────────────
  // Source of truth for feedback submissions; each row is also forwarded via
  // email (best-effort) to FEEDBACK_EMAIL / CONTACT_EMAIL. user_id is SET NULL
  // on account deletion so the feedback text survives anonymized (parity with
  // how contact_messages keeps no account link at all).
  await migrate('app_feedback', () => db.query(`
    CREATE TABLE IF NOT EXISTS app_feedback (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      category   VARCHAR(20) NOT NULL,
      platform   VARCHAR(20) NOT NULL DEFAULT 'web',
      message    TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`));
  await migrate('idx_app_feedback_created', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_app_feedback_created ON app_feedback(created_at DESC)`));

  // ── Reply-to + voice messages (2026-09-15) ───────────────────────────────
  // Quote-reply, like WhatsApp: a message may point at an earlier one in the
  // same conversation. ON DELETE SET NULL, not CASCADE — deleting the quoted
  // message must never take the replies with it; the quote just loses its
  // source and the UI says so. Group chat soft-deletes now (moderation), but a
  // DM hard-deletes, so the SET NULL matters on both.
  //
  // duration_ms is the recorded length. Stored rather than probed on read: the
  // player needs it to size its progress bar BEFORE the audio is fetched, and
  // asking the server to decode every voice file on every chat open would be
  // absurd. Written from the client's own MediaRecorder timing and clamped
  // server-side — it is display metadata, never a security boundary.
  await migrate('messages reply + voice', async () => {
    await db.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL`);
    await db.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS duration_ms INTEGER`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to_id) WHERE reply_to_id IS NOT NULL`);
  });
  await migrate('direct_messages reply + voice', async () => {
    await db.query(`ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS reply_to_id INTEGER REFERENCES direct_messages(id) ON DELETE SET NULL`);
    await db.query(`ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS duration_ms INTEGER`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_reply_to ON direct_messages(reply_to_id) WHERE reply_to_id IS NOT NULL`);
  });

  // media_url separates the machine payload from the human-readable text.
  //
  // Voice and photo messages originally put the storage URL straight into
  // `content` and relied on the client switching on `message_type`. That is
  // fine for clients that ship WITH the feature and broken for every client
  // that predates it — and the iOS app bundles the web build inside the binary
  // (capacitor.config.json has webDir "dist" and no server.url), so every
  // iPhone stays on the App Store build's renderer until a new binary ships.
  // 1.4.1 renders `<div className="message-content">{msg.content}</div>`
  // unconditionally, so a voice note sent from web or Android showed up on
  // roughly 70% of the user base as a raw
  // "https://app.jamie-app.com/media/uploads/….webm" text bubble — in the
  // thread AND in the chat-list preview.
  //
  // So: `content` is ALWAYS something a human can read, `media_url` carries the
  // payload. Old clients degrade to "🎤 Sprachnachricht"; new clients ignore
  // `content` for media types and render the localised label themselves. The
  // stored German string is therefore only ever seen by stale clients.
  await migrate('messages + dm media_url', async () => {
    await db.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_url TEXT`);
    await db.query(`ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS media_url TEXT`);
    // Backfill the rows written during the few hours the URL-in-content shape
    // was live. Idempotent (guarded on media_url IS NULL) and safe to re-run.
    for (const table of ['messages', 'direct_messages']) {
      await db.query(
        `UPDATE ${table}
            SET media_url = content
          WHERE message_type IN ('voice', 'image')
            AND media_url IS NULL
            AND content IS NOT NULL`
      );
      await db.query(
        `UPDATE ${table}
            SET content = CASE WHEN message_type = 'voice'
                               THEN '🎤 Sprachnachricht'
                               ELSE '📷 Foto' END
          WHERE message_type IN ('voice', 'image')
            AND media_url IS NOT NULL
            AND content = media_url`
      );
    }
  });

  // group_join_requests.reviewed_by had no ON DELETE clause — so NO ACTION.
  //
  // Harmless for as long as nothing ever wrote the column, which is exactly
  // what happened: it has existed since the original schema.sql and every
  // handler ignored it. The attempt budget starts writing it (so "who rejected
  // me" is answerable once attempts can run out), which arms the constraint —
  // and then a user who has ever accepted or rejected a request cannot be
  // deleted. Both deletion paths transfer a multi-member group to another
  // member and only then DELETE FROM users, so the group and its request rows
  // survive and the FK blocks the delete inside the transaction: the whole
  // thing rolls back and "Konto löschen" 500s. That is a GDPR path.
  //
  // reports.reviewed_by (migrations.js, above) already had ON DELETE SET NULL;
  // this one was simply never brought in line because it was dead weight.
  await migrate('group_join_requests reviewed_by ON DELETE SET NULL', async () => {
    await db.query(`ALTER TABLE group_join_requests
      DROP CONSTRAINT IF EXISTS group_join_requests_reviewed_by_fkey`);
    await db.query(`ALTER TABLE group_join_requests
      ADD CONSTRAINT group_join_requests_reviewed_by_fkey
      FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL`);
  });

  // ── Lesebestätigungen (Tobi 2026-09-15) ──────────────────────────────────
  //
  // Two watermarks per membership plus one per DM. NO receipt table: a row per
  // (message × member) would be ~30 rows per message in a club chat, and the
  // per-member watermark the unread badge already uses answers the same
  // question for free — "read by X" is just `X.receipt_read_at >= msg.created_at`.
  //
  // receipt_read_at is SEPARATE from last_read_at on purpose. last_read_at
  // drives the unread badge, the app's most-complained-about number, and it is
  // stamped in places that must NOT count as "the human read this" (paging back
  // through history with ?before=). Reusing it would have forced the badge to
  // change behaviour to keep the tick honest. Two columns, 8 bytes each, and
  // both stay exactly as truthful as they need to be.
  //
  // last_delivered_at gets DEFAULT NOW() at ALTER time: every existing member
  // has demonstrably received everything written so far, so backfilling "now"
  // is the truthful answer and it stops old history from rendering as
  // undelivered. receipt_read_at deliberately gets NO default — claiming
  // someone READ something is a claim we must never fabricate.
  await migrate('read receipts (Lesebestaetigungen)', async () => {
    await db.query(`ALTER TABLE users
      ADD COLUMN IF NOT EXISTS read_receipts BOOLEAN NOT NULL DEFAULT TRUE`);
    await db.query(`ALTER TABLE group_members
      ADD COLUMN IF NOT EXISTS last_delivered_at TIMESTAMP DEFAULT NOW()`);
    await db.query(`ALTER TABLE group_members
      ADD COLUMN IF NOT EXISTS receipt_read_at TIMESTAMP`);
    await db.query(`ALTER TABLE direct_messages
      ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP`);
    // Anything already read was obviously delivered first. Without this the
    // whole DM history would render as a single tick after the deploy.
    await db.query(`UPDATE direct_messages
                       SET delivered_at = created_at
                     WHERE delivered_at IS NULL AND is_read = TRUE`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_undelivered
      ON direct_messages(receiver_id, created_at)
      WHERE delivered_at IS NULL`);
  });

  // Join-request attempt budget (Arno 2026-09-15: "Es gibt Leute die fragen das
  // 4. mal schon an, obwohl ich sie abgelehnt habe").
  //
  // group_join_requests holds ONE row per (group_id, user_id) and the join
  // paths upserted it back to 'pending' on every re-request — so a rejection
  // cost the applicant nothing and the owner got a fresh push, cache bust and
  // socket emit each time. The row's own status cannot express "how often",
  // hence a counter.
  //
  // Counts REJECTIONS, not requests: a request the owner simply never answers
  // stays 'pending' and is already refused by the pending check, so counting
  // rejections is the same budget in practice and the more forgiving reading.
  // Tobi's rule (2026-09-15): two attempts, then no more.
  await migrate('group_join_requests rejected_count', async () => {
    await db.query(`ALTER TABLE group_join_requests
      ADD COLUMN IF NOT EXISTS rejected_count INTEGER NOT NULL DEFAULT 0`);
    // Backfill: every row already rejected has been rejected at LEAST once, but
    // the old schema kept no count, so someone who asked four times looks
    // identical to someone rejected once. Seed 1, never 2 — nobody gets locked
    // out retroactively on evidence we do not have. They get one more attempt,
    // and the counter is honest from here on.
    await db.query(`UPDATE group_join_requests
                       SET rejected_count = 1
                     WHERE status = 'rejected' AND rejected_count = 0`);
  });

  // ── One-shot 2026-09-15: retire events orphaned by a dead parent club ────
  // Until today no query gated a club EVENT on its parent club's approval or
  // liveness (utils/clubGate.js now does). The gates hide such rows from every
  // feed going forward, but the rows themselves are still is_active=TRUE, so a
  // direct /group/:id link keeps them openable, joinable and reminder-pushing.
  // Retire the ones whose club is rejected, deleted or cancelled. Marker-guarded
  // — it must not fight an admin who deliberately reactivates something later.
  await migrate('retire orphaned club events (2026-09-15)', async () => {
    const claimed = await db.query(
      `INSERT INTO one_shot_migrations (name) VALUES ('2026-09-15_retire_orphaned_club_events')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (claimed.rowCount === 0) return;
    const r = await db.query(`
      UPDATE groups e SET is_active = FALSE, updated_at = NOW()
       WHERE e.type = 'event'
         AND e.is_active = TRUE
         AND e.parent_club_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM groups c
            WHERE c.id = e.parent_club_id
              -- 'rejected', NOT "<> approved". A PENDING club is the normal
              -- transient state of every non-admin club and the exact state
              -- the moderation queue exists to serve — and its owner may
              -- already have scheduled events (createClubEvent never checks
              -- approval). Retiring those would have been permanent: nothing
              -- reactivates a child event, approveClub touches only the club
              -- row, and the one_shot marker means this never re-evaluates.
              -- Tina approving a club would have found its events silently
              -- gone. utils/clubGate.js already hides a pending club's events
              -- from every feed; they reappear on their own once it is
              -- approved and the caches are busted.
              AND (c.approval_status = 'rejected' OR c.is_active = FALSE OR c.deleted_at IS NOT NULL)
         )`);
    console.log(`   [club-events] retired ${r.rowCount} event(s) of dead clubs`);
  });

  // Until 10.10.2026 only the onboarding wizard set onboarding_completed, so
  // everyone who filled in their profile in the editor instead was blocked
  // from joining (403 PROFILE_INCOMPLETE) and kept seeing the home banner.
  // The rule lives in utils/profileCompleteness.js now and heals the flag on
  // save, app start, login and at the join gate; this unlocks the people who
  // are stuck today in one go. One-way and marker-guarded.
  await migrate('onboarding_completed backfill (2026-10-10)', async () => {
    const claimed = await db.query(
      `INSERT INTO one_shot_migrations (name) VALUES ('2026-10-10_onboarding_completed_backfill')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (claimed.rowCount === 0) return;
    const r = await db.query(`
      UPDATE users SET onboarding_completed = TRUE
       WHERE onboarding_completed IS NOT TRUE
         AND ${PROFILE_COMPLETE_SQL}`);
    console.log(`   [onboarding] unlocked ${r.rowCount} complete profile(s)`);
  });

  // ── One-time storage-domain rewrite (pub-*.r2.dev → custom domain) ──────
  // 2026-07-29: production images were served from Cloudflare's pub-*.r2.dev
  // dev domain — rate-limited, documented as not-for-production, AND on common
  // content-blocker filter lists. The Android app is a TWA that runs in the
  // device's default browser: on Samsungs that's Samsung Internet with its
  // blocker ecosystem → Samsung users saw NO uploaded images at all (real-user
  // report, S24, via Tina). Fix = custom domain on the R2 bucket.
  //
  // New uploads pick up STORAGE_PUBLIC_URL automatically (storage.js). This
  // block rewrites the STORED absolute URLs. To activate: set BOTH
  //   STORAGE_PUBLIC_URL     = https://<custom-domain>        (new)
  //   OLD_STORAGE_PUBLIC_URL = https://pub-….r2.dev           (previous value)
  // on Railway and redeploy. Idempotent — after the first pass no row matches
  // the old prefix — so the OLD_ var can stay set or be deleted later.
  // JSONB arrays are rewritten via text-cast replace: the URL prefix contains
  // no JSON metacharacters, so this cannot corrupt the array structure.
  const oldStorage = (process.env.OLD_STORAGE_PUBLIC_URL || '').replace(/\/+$/, '');
  const newStorage = (process.env.STORAGE_PUBLIC_URL || '').replace(/\/+$/, '');
  if (oldStorage && newStorage && oldStorage !== newStorage) {
    await migrate('storage URL rewrite (old → new public domain)', async () => {
      // $3 = LIKE guard: plain prefix for TEXT columns, %-wrapped for the
      // JSONB text-cast (URL sits mid-string there).
      const likeText = `${oldStorage}/%`;
      const likeJson = `%${oldStorage}/%`;
      const steps = [
        ['users.avatar_url', likeText,
          `UPDATE users SET avatar_url = replace(avatar_url, $1, $2) WHERE avatar_url LIKE $3`],
        ['users.photos', likeJson,
          `UPDATE users SET photos = replace(photos::text, $1, $2)::jsonb WHERE photos::text LIKE $3`],
        ['groups.image_url', likeText,
          `UPDATE groups SET image_url = replace(image_url, $1, $2) WHERE image_url LIKE $3`],
        ['groups.moment_photo_url', likeText,
          `UPDATE groups SET moment_photo_url = replace(moment_photo_url, $1, $2) WHERE moment_photo_url LIKE $3`],
        ['groups.photos', likeJson,
          `UPDATE groups SET photos = replace(photos::text, $1, $2)::jsonb WHERE photos::text LIKE $3`],
        ['user_pinnwand.image_url', likeText,
          `UPDATE user_pinnwand SET image_url = replace(image_url, $1, $2) WHERE image_url LIKE $3`],
        ['deals.photos', likeJson,
          `UPDATE deals SET photos = replace(photos::text, $1, $2)::jsonb WHERE photos::text LIKE $3`],
      ];
      for (const [label, like, sql] of steps) {
        const r = await db.query(sql, [oldStorage, newStorage, like]);
        if (r.rowCount > 0) console.log(`   [storage-rewrite] ${label}: ${r.rowCount} rows`);
      }
    });
  }

  // ── Push i18n: per-user locale (de/it/en) ─────────────────────────────────
  // Captured from the frontend's X-App-Locale header on login/refresh so
  // server-initiated pushes (new-group match, join requests, digests) can be
  // sent in the user's app language instead of hardcoded German.
  await migrate('users.locale', () =>
    db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS locale VARCHAR(5)`));

  // ── Category-push digest state ────────────────────────────────────────────
  // At most ONE immediate "Neue Gruppe — bist du dabei?" push per user per 24h;
  // further matches only bump pending_count, and the daily digest cron flushes
  // it as a single bundled push ("N neue Gruppen für dich").
  await migrate('category_push_state', () =>
    db.query(`
      CREATE TABLE IF NOT EXISTS category_push_state (
        user_id           INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        last_immediate_at TIMESTAMP,
        pending_count     INTEGER NOT NULL DEFAULT 0,
        updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `));

  // Monthly budget for category pushes (Tina, 07.11.2026: „2× im Monat, eh wie
  // wir's haben, aber nicht so oft"). month_key = first day of the Vienna
  // calendar month the count belongs to; a stale key means a fresh month.
  // Immediate pushes AND the 18:00 digest both draw from it — see
  // utils/categoryPushBudget.js.
  // Friend-request daily limit (Tina, 07.11.2026: 5 per Vienna day, free).
  // A log of its own — see utils/dailyLimits.js for why friendships can't
  // be counted directly.
  await migrate('friend_request_log', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS friend_request_log (
        id         SERIAL PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_friend_request_log_user_time
                      ON friend_request_log (user_id, created_at)`);
  });

  // Tina's notification concept (03.11.2026) — one marker table per nudge so
  // every push / chat line goes out at most once. All claimed atomically by
  // INSERT … ON CONFLICT DO NOTHING RETURNING (jobs/engagementNudges.js).
  await migrate('engagement_nudge_tables', async () => {
    // „Sag kurz Hallo 👋" — a member who joined and never wrote, once per membership.
    await db.query(`
      CREATE TABLE IF NOT EXISTS chat_hello_nudges (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sent_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (group_id, user_id)
      )
    `);
    // The funny JAMIE lines in a chat nobody has written in yet (stage 1, 2).
    await db.query(`
      CREATE TABLE IF NOT EXISTS chat_silence_nudges (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        stage    SMALLINT NOT NULL,
        sent_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (group_id, stage)
      )
    `);
    // Cover-photo reminder for communities without a picture (two messages).
    await db.query(`
      CREATE TABLE IF NOT EXISTS community_cover_nags (
        group_id       INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
        first_sent_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        second_sent_at TIMESTAMPTZ
      )
    `);
  });

  await migrate('category_push_state.month_budget', () =>
    db.query(`
      ALTER TABLE category_push_state
        ADD COLUMN IF NOT EXISTS month_key  DATE,
        ADD COLUMN IF NOT EXISTS month_sent INTEGER NOT NULL DEFAULT 0
    `));

  // Offsite-backup audit trail (BACKUP-KONZEPT.md): one row per backup run,
  // written by jobs/backup.js + jobs/mediaBackupSync.js. Doubles as (1) the
  // cross-replica "already ran today" marker and (2) the insurer-facing
  // evidence that the nightly vault backup actually executes (Konzept §7).
  await migrate('backup_runs', () => db.query(`
    CREATE TABLE IF NOT EXISTS backup_runs (
      id          BIGSERIAL PRIMARY KEY,
      kind        TEXT NOT NULL,                    -- 'db' | 'media'
      started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      status      TEXT NOT NULL DEFAULT 'running',  -- running | success | failed
      object_key  TEXT,
      bytes       BIGINT,
      detail      TEXT
    )
  `));
  await migrate('backup_runs index', () => db.query(`
    CREATE INDEX IF NOT EXISTS idx_backup_runs_kind_started ON backup_runs (kind, started_at DESC)
  `));

  // ── Per-user push preferences (Settings → Benachrichtigungen, 2026-09-06) ─
  // Transactional kinds default ON; "recommendations" (digest, re-engagement)
  // is marketing under App Store 4.5.4 → opt-IN, default OFF, no UI yet.
  // Enforced in the senders' recipient SELECTs (jobs/eventReminders.js,
  // utils/friendActivity.js), not centrally — sendPushToUser has no "kind".
  await migrate('users push preferences', async () => {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS push_reminders BOOLEAN NOT NULL DEFAULT TRUE`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS push_friends BOOLEAN NOT NULL DEFAULT TRUE`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS push_recommendations BOOLEAN NOT NULL DEFAULT FALSE`);
  });

  // ── Event reminder / owner nudge markers ──────────────────────────────────
  // TIMESTAMP (naive) on purpose — each holds a COPY of groups.date as of the
  // send, so `marker <> date` after an edit re-arms the push for the new date
  // without touching the edit endpoints. Not a sent-at (unlike
  // moment_prompt_sent_at). See jobs/eventReminders.js.
  await migrate('groups reminder markers', async () => {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS reminder_day_sent_for TIMESTAMP`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS reminder_hour_sent_for TIMESTAMP`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS owner_nudge_sent_for TIMESTAMP`);
    // Batch 3: post-event review nudge (fires once the day after an event).
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS review_nudge_sent_for TIMESTAMP`);
  });

  // ── Friend-activity daily cap ─────────────────────────────────────────────
  // "Lisa ist X beigetreten" is capped per recipient per LOCAL day; the row is
  // claimed atomically before sending (utils/friendActivity.js).
  await migrate('friend_push_state', () => db.query(`
    CREATE TABLE IF NOT EXISTS friend_push_state (
      user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      day         DATE NOT NULL,
      sent_count  INTEGER NOT NULL DEFAULT 0,
      updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `));

  // ── Emoji-Reaktionen auf Nachrichten (Gruppen-Chat + DMs) ────────────────
  // Two tables rather than one polymorphic one: messages.id and
  // direct_messages.id are separate sequences, so a shared table could not
  // carry a real foreign key to either — it would need a nullable pair plus a
  // discriminator, and the referential integrity that makes the CASCADEs below
  // correct would be gone. The whole codebase already keeps the two chat worlds
  // apart (separate controllers, separate socket rooms, separate delete paths);
  // this follows that seam instead of cutting across it.
  //
  // PRIMARY KEY (message_id, user_id) is the product rule, not just an index:
  // ONE reaction per person per message, WhatsApp-style. Picking a second emoji
  // replaces the first (ON CONFLICT DO UPDATE in utils/reactions.js).
  //
  // Both FKs are ON DELETE CASCADE. The user_id one is not optional: a FK to
  // users(id) WITHOUT it is exactly what broke account deletion once already
  // (reports.reviewed_by) — a column nothing ever wrote, holding the delete
  // hostage. A reaction has no evidentiary value the way a reported message
  // does, so it can simply go with its author.
  await migrate('message reactions', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS message_reactions (
        message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id     INTEGER NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
        emoji       VARCHAR(16) NOT NULL,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (message_id, user_id)
      )
    `);
    // The PK already covers (message_id, user_id); this one serves the
    // aggregate-by-message read that every chat page load runs.
    await db.query(`CREATE INDEX IF NOT EXISTS idx_message_reactions_msg ON message_reactions(message_id)`);

    await db.query(`
      CREATE TABLE IF NOT EXISTS dm_reactions (
        message_id  INTEGER NOT NULL REFERENCES direct_messages(id) ON DELETE CASCADE,
        user_id     INTEGER NOT NULL REFERENCES users(id)           ON DELETE CASCADE,
        emoji       VARCHAR(16) NOT NULL,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (message_id, user_id)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_dm_reactions_msg ON dm_reactions(message_id)`);
  });

  // ── Abstimmungen im Chat (B1, 2026-10) ──────────────────────────────────
  // Tester 06.10.2026: „Abstimmungsfunktion für Terminfindung oder
  // Aktivitätsplanung". A poll is an ordinary messages row (message_type
  // 'poll'; the column is VARCHAR(20) without a CHECK, so no DDL on the
  // hottest table) plus these three side tables — see utils/polls.js.
  //
  // Optional by design: only migrations.js, never schema.sql, no
  // CRITICAL_SCHEMA_PROBE, no backfill. Until the tables exist the chat still
  // loads (polls render their content line) and the poll endpoints answer 503.
  // One client transaction with lock_timeout: the FKs take SHARE ROW EXCLUSIVE
  // on messages + users while the server is already serving (listen →
  // migrate), so fail fast instead of queueing chat INSERTs behind the lock —
  // all or nothing, the next boot retries.
  //
  // Delete rules: a hard-deleted message takes poll, options and votes with it
  // (CASCADE); a soft delete keeps everything as report evidence; a deleted
  // voter takes their ballot; a deleted closer leaves closed_by NULL.
  await migrate('chat polls (2026-10)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS message_polls (
          message_id  INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          kind        VARCHAR(10) NOT NULL,
          question    TEXT        NOT NULL,
          multi       BOOLEAN     NOT NULL DEFAULT FALSE,
          closed_at   TIMESTAMP,
          closed_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
          -- The "Ergebnis" system pill posted on close. It repeats user-typed
          -- text, so taking the poll down (deleteMessage) takes it down too.
          result_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
          version     INTEGER     NOT NULL DEFAULT 0,
          created_at  TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
          -- moves with POLL_KINDS (backend + frontend utils/polls.js)
          CONSTRAINT message_polls_kind_check       CHECK (kind IN ('choice', 'date')),
          CONSTRAINT message_polls_date_multi_check CHECK (kind <> 'date' OR multi)
        )`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS message_poll_options (
          message_id  INTEGER  NOT NULL REFERENCES message_polls(message_id) ON DELETE CASCADE,
          position    SMALLINT NOT NULL,
          -- choice: the typed text; date: a server-built label in the creator's
          -- language (content line, result pill, export)
          label       TEXT     NOT NULL,
          opt_date    DATE,    -- 'YYYY-MM-DD' strings end to end (OID 1082 parser pinned)
          opt_time    TIME,    -- NULL = all day
          PRIMARY KEY (message_id, position),
          CONSTRAINT message_poll_options_position_check  CHECK (position BETWEEN 0 AND 9),
          CONSTRAINT message_poll_options_time_needs_date CHECK (opt_time IS NULL OR opt_date IS NOT NULL)
        )`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS message_poll_votes (
          message_id  INTEGER    NOT NULL REFERENCES message_polls(message_id) ON DELETE CASCADE,
          user_id     INTEGER    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          choices     SMALLINT[] NOT NULL,
          created_at  TIMESTAMP  NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at  TIMESTAMP  NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (message_id, user_id),
          CONSTRAINT message_poll_votes_choices_check CHECK (
            cardinality(choices) BETWEEN 1 AND 10 AND 0 <= ALL (choices) AND 9 >= ALL (choices))
        )`);
      // Account deletion and the GDPR export look ballots up by user.
      await client.query(`CREATE INDEX IF NOT EXISTS idx_message_poll_votes_user ON message_poll_votes(user_id)`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_message_polls_closed_by ON message_polls(closed_by) WHERE closed_by IS NOT NULL`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // migrate() records it; reads degrade to content, writes 503 until the next boot
    } finally {
      client.release();
    }
  });

  // ── Abstimmungen: der Ersteller sieht, wer wie abgestimmt hat ───────────
  // Tobi 30.11.2026. Only polls created while POLL_VOTERS_VISIBLE is on get
  // TRUE (pollController.createPoll); the DEFAULT keeps every existing poll
  // FALSE — anonymous for good, nobody who voted anonymously is ever named.
  // A constant default is a catalog-only change (no rewrite). Same shape as
  // the step above: own transaction, lock_timeout, idempotent; nothing reads
  // the column in a way that breaks before it exists (utils/polls.js).
  await migrate('poll voters visible (2026-11)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE message_polls ADD COLUMN IF NOT EXISTS voters_visible BOOLEAN NOT NULL DEFAULT FALSE`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // migrate() records it; new polls stay anonymous until the next boot
    } finally {
      client.release();
    }
  });

  // ── Umkreis: eigene Koordinaten + Benachrichtigungs-Radius ──────────────
  // Play review „Suzkapu" 02.09.2026: „Filter für Benachrichtigungen etc.
  // bezüglich Umkreis wären wichtig."
  //
  // users.lat/lng are the profile CITY's coordinates, not a device position —
  // nothing here tracks anyone. They come from the same Nominatim lookup that
  // already resolves users.country in the background (groupController's
  // resolveCountryInBackground threw the coordinates away), so this adds no
  // geocoding traffic.
  //
  // notify_radius_km: NULL means unlimited, which is exactly today's behaviour,
  // so no existing user's notifications change under them. New rows default to
  // 50 km — see utils/geoRadius.js for the one statement that switches
  // everyone over if that turns out to be the better default.
  await migrate('user coordinates + notify radius', async () => {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION`);
    // Two steps, and the order is the whole point. `ADD COLUMN … DEFAULT 50`
    // makes EXISTING rows read as 50 as well — which would have silently put
    // every one of today's users on a 50 km leash, the exact opposite of
    // "nothing changes under existing users". Add it empty, THEN declare the
    // default, which from that moment applies only to rows inserted later.
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_radius_km INTEGER`);
    await db.query(`ALTER TABLE users ALTER COLUMN notify_radius_km SET DEFAULT ${Number(DEFAULT_NOTIFY_RADIUS_KM)}`);
    // Partial index: the push fan-out only ever looks at users who HAVE
    // coordinates, and on a fresh market most rows won't for a while.
    await db.query(
      `CREATE INDEX IF NOT EXISTS idx_users_lat_lng ON users(lat, lng)
         WHERE lat IS NOT NULL AND lng IS NOT NULL`
    );
  });

  // ── Onboarding-Umbau (Tina's checklist, 2026-10) ────────────────────────
  // Both pieces are optional by design, like the chat polls: only here, never
  // schema.sql (so the smoke suite runs exactly this production path), no
  // CRITICAL_SCHEMA_PROBE, no backfill. Until they exist every read degrades
  // (motivations read as NULL via to_jsonb, the featured list is empty) and
  // only the writes that need them are lost or answer 503.

  // "Was trifft zu?" answers: a JSONB array of utils/motivations.js keys.
  // No DEFAULT — NULL means "never asked", which is every existing user.
  //
  // Probed first: even ADD COLUMN IF NOT EXISTS on an existing column waits
  // for ACCESS EXCLUSIVE on users (verified), and the server is already
  // serving while this runs — same reasoning as 'users name length cap'. The
  // one real ALTER runs in a transaction with a short lock_timeout, so a long
  // reader makes it fail fast (logged, retried next boot) instead of queueing
  // every authenticated request behind it.
  await migrate('users.motivations (2026-10)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'motivations'`
    );
    if (rows.length) return;   // already applied — no per-boot lock on users
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS motivations JSONB`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // migrate() records it; answers are dropped (logged) until the next boot
    } finally {
      client.release();
    }
  });

  // Clubs shown right after sign-up (/onboarding/clubs), in the order the
  // admins curate in the dashboard. A side table rather than a groups column:
  // no DDL on the hottest table at boot, PK + UNIQUE(position) is the whole
  // rule (a save is DELETE + INSERT in one transaction), a hard delete
  // cascades, a soft delete or rejection is filtered at read time
  // (clubAliveSql), no updated_at churn from trg_groups_updated, and nothing
  // new leaks into every `SELECT g.*`. groups.is_featured is NOT reused: a
  // boolean "Im Trend" flag with no order, and not in migrations.
  //
  // No created_by FK on purpose — an FK without ON DELETE once broke account
  // deletion (group_join_requests.reviewed_by); the acting admin is logged.
  // Same transaction + lock_timeout shape as the polls: the FK takes SHARE ROW
  // EXCLUSIVE on groups on the first boot. On every later boot CREATE TABLE IF
  // NOT EXISTS returns at once without touching groups (verified).
  await migrate('featured_clubs (2026-10)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS featured_clubs (
          club_id    INTEGER   PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
          position   SMALLINT  NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT featured_clubs_position_key   UNIQUE (position),
          CONSTRAINT featured_clubs_position_check CHECK (position BETWEEN 1 AND 100)
        )`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // reads answer [] / 503 until the next boot retries
    } finally {
      client.release();
    }
  });

  // Weekly group-join limit for free accounts (Tina 12.10.2026,
  // utils/dailyLimits.js). Its own log because leaving deletes the
  // membership row. Same tx + lock_timeout shape as featured_clubs: the FKs
  // briefly lock users/groups on first creation; on an existing table this is
  // a no-op. Missing table → the limit fails open until the next boot retries.
  await migrate('group_join_log (2026-10)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS group_join_log (
          id         BIGSERIAL   PRIMARY KEY,
          user_id    INTEGER     NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
          group_id   INTEGER     NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          kind       VARCHAR(10) NOT NULL CHECK (kind IN ('join', 'request')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
      await client.query(
        'CREATE INDEX IF NOT EXISTS idx_group_join_log_user_time ON group_join_log (user_id, created_at DESC)');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  // ── Stream A — Hall of Fame (Lea, 18.10.2026, utils/hallOfFame.js) ──────
  //   - hall_of_fame_entries: events a member LEFT after the meetup. The
  //     profile list read the chat list, so leaving (or the owner tidying up)
  //     erased the memory; leaveGroup records the row before deleting.
  //   - event_photos: photos participants add to a past event's card (before:
  //     one owner-only moment photo per event).
  // Same tx + lock_timeout shape as featured_clubs: the FKs briefly lock
  // users/groups on first creation only. Missing tables → reads fall back to
  // the old behaviour, photo writes answer 503 until the next boot retries.
  await migrate('hall_of_fame_entries + event_photos (2026-10)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS hall_of_fame_entries (
          user_id    INTEGER     NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
          group_id   INTEGER     NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, group_id)
        )`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS event_photos (
          id         SERIAL      PRIMARY KEY,
          group_id   INTEGER     NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          user_id    INTEGER     NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
          url        TEXT        NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
      await client.query(
        'CREATE INDEX IF NOT EXISTS idx_event_photos_group ON event_photos (group_id, created_at DESC)');
      await client.query(
        'CREATE INDEX IF NOT EXISTS idx_event_photos_user ON event_photos (user_id)');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  // ── Stream C: tote Web-Push-Endpoints (Lea, 18.10.2026) ─────────────────
  // „Bei vielen Android-Nutzern funktionieren die Push-Benachrichtigungen gar
  // nicht." A web subscription the push service answered 404/410 for was
  // pruned — and the browser re-posted the SAME dead endpoint on the next app
  // start, so it was stored, pruned on the next push, re-posted … forever
  // (user 62: three prunes in one day). The prune now remembers the endpoint
  // here (sha256 only — the URL itself is a credential) and POST
  // /push/subscribe answers 409 { resubscribe: true } for it, so the client
  // drops it and subscribes fresh (pushController.subscribe).
  //
  // Optional like the polls: only here, no schema probe, no FK (nothing to
  // lock on users). Missing table → prune and subscribe behave as before.
  // A dead endpoint never comes back to life; the 180-day sweep only keeps
  // the table bounded. It runs on each boot — a deploy every few days is
  // plenty for a limit measured in months.
  await migrate('push_dead_endpoints (2026-10)', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS push_dead_endpoints (
        endpoint_hash TEXT        PRIMARY KEY,
        pruned_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await db.query(`DELETE FROM push_dead_endpoints WHERE pruned_at < NOW() - INTERVAL '180 days'`);
  });

  // ── Stream B: Glocke + „News an alle" (Lea / Robert, 18.10.2026) ────────
  // Lea: neue Features und Deals gehen unter — ein Kanal von JAMIE in der App
  // fehlt. Robert: Benachrichtigungen oben rechts auf Home. Three optional
  // pieces, like the onboarding ones above: only here (never schema.sql), no
  // CRITICAL_SCHEMA_PROBE, no backfill. Until they exist every read degrades
  // (no link on a row, news push opt-in reads as off, the admin news list is
  // empty) and only the writes that need them answer 503.
  //
  // notifications.link — an optional internal app path ("/deal/12") a row
  // opens on tap. Probed first and ALTERed under a short lock_timeout, same
  // reasoning as users.motivations: notifications is written by every
  // fan-out, and even ADD COLUMN IF NOT EXISTS on an existing column queues
  // for ACCESS EXCLUSIVE.
  await migrate('notifications.link (2026-10)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'notifications' AND column_name = 'link'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS link VARCHAR(500)`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // news rows go out without a link until the next boot (newsController retries without it)
    } finally {
      client.release();
    }
  });

  // users.push_news — the explicit opt-in for promotional pushes. App Store
  // Review Guideline 4.5.4 requires one inside the app, so it defaults to
  // OFF for everyone: a missing column must read as "no" (fail closed), never
  // as consent. NOT NULL with a constant default is metadata-only on PG 11+.
  await migrate('users.push_news (2026-10)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'push_news'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS push_news BOOLEAN NOT NULL DEFAULT FALSE`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // the toggle stays hidden and news pushes reach nobody until the next boot
    } finally {
      client.release();
    }
  });

  // One row per "News an alle" send: the double-send guard (same title within
  // 10 minutes is refused), the admin's "Zuletzt gesendet" list and the audit
  // trail of who sent what to how many. A side table rather than a scan of
  // notifications, which grows by one row per user and send. No created_by FK
  // on purpose — an FK without ON DELETE once broke account deletion
  // (group_join_requests.reviewed_by); a deleted admin's name just goes blank.
  await migrate('news_posts (2026-10)', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS news_posts (
        id              SERIAL       PRIMARY KEY,
        title           VARCHAR(255) NOT NULL,
        message         TEXT         NOT NULL,
        link            VARCHAR(500),
        with_push       BOOLEAN      NOT NULL DEFAULT FALSE,
        created_by      INTEGER,
        status          VARCHAR(12)  NOT NULL DEFAULT 'sending',
        recipients      INTEGER      NOT NULL DEFAULT 0,
        push_recipients INTEGER      NOT NULL DEFAULT 0,
        created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT news_posts_status_check CHECK (status IN ('sending', 'sent', 'failed'))
      )`);
    await db.query('CREATE INDEX IF NOT EXISTS idx_news_posts_created ON news_posts (created_at DESC)');
  });

  // ── Community / Club split (Tina, 22.10.2026) ───────────────────────────
  // The product splits what was one "Club" into two: a COMMUNITY (user-founded,
  // permanent, goes live immediately) and an official CLUB (clubs, companies,
  // promoters — the only kind that still needs approval). Both stay
  // groups.type='club'; club_type is the discriminator.
  //
  // NULLABLE, no NOT NULL DEFAULT: a default would stamp every type='group'
  // and type='event' row with a meaningless club_type too. Every read is
  // COALESCE(club_type, 'community') instead, which also makes the column
  // fail-open during the boot window and before the backfill — a club without
  // a value reads as a community, which is what all 'clubs' created so far are.
  //
  // Probed first, then ALTERed under a short lock_timeout: groups is read by
  // every feed, and even ADD COLUMN IF NOT EXISTS on an existing column queues
  // for ACCESS EXCLUSIVE (same reasoning as users.push_news above).
  await migrate('groups.club_type (2026-10)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'groups' AND column_name = 'club_type'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS club_type VARCHAR(12)`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // every club reads as a community until the next boot
    } finally {
      client.release();
    }
  });
  // The free-text category line an official club shows in the Clubs list
  // ("Sport · Laufclub"). Maintained by the club owner, overridable by an
  // admin — deliberately NOT the fixed CATEGORY_HIERARCHY, which is what
  // `category`/`categories` already carry.
  await migrate('groups.category_label (2026-10)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'groups' AND column_name = 'category_label'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS category_label VARCHAR(60)`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // the Clubs list falls back to `category` until the next boot
    } finally {
      client.release();
    }
  });
  await migrate('chk_groups_club_type', () => db.query(`
    DO $$ BEGIN
      ALTER TABLE groups ADD CONSTRAINT chk_groups_club_type
        CHECK (club_type IS NULL OR club_type IN ('community', 'official'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`));
  // Partial: only clubs carry the column, and 'official' is the selective side
  // of the filter — the community segment is most of the table and gets a
  // bitmap/seq scan either way.
  await migrate('idx_groups_club_type', () =>
    db.query(`CREATE INDEX IF NOT EXISTS idx_groups_club_type ON groups(club_type) WHERE type = 'club'`));
  // Backfill (Tobi 22.10.2026): EVERY existing club becomes a community —
  // nobody loses visibility (they are all approved already) and an admin
  // upgrades the real clubs one by one in the dashboard. Marker table, so it
  // can never re-stamp a club an admin has since reclassified.
  await migrate('club_type backfill (2026-10-22)', async () => {
    const claimed = await db.query(
      `INSERT INTO one_shot_migrations (name) VALUES ('2026-10-22_backfill_club_type')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (claimed.rowCount === 0) return;
    const r = await db.query(
      `UPDATE groups SET club_type = 'community' WHERE type = 'club' AND club_type IS NULL`
    );
    console.log(`   [club-type] backfilled ${r.rowCount} existing clubs as 'community'`);
  });

  // ── Memories ausblenden (Tina, 22.10.2026; built 26.10.) ─────────────────
  //   hall_of_fame_hidden: events a person took out of their PROFILE's
  //   Memories grid („Entfernen“ in the edit mode). Only the profile list and
  //   its count read it — the Explore feeds keep the event (Tobi 26.10.).
  //   Starts empty, no backfill. Migrations-only like its sister tables
  //   (hall_of_fame_entries / event_photos), never schema.sql (Tobi 26.10.).
  //   CASCADE on both FKs: account deletion and a group's hard delete must
  //   never trip over it (the reviewed_by lesson). The user-leading PK serves
  //   the anti-join. Missing table → the profile list and stats fall back to
  //   showing everything, hide/unhide answer 503 until the next boot.
  await migrate('hall_of_fame_hidden (2026-10)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS hall_of_fame_hidden (
          user_id    INTEGER     NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
          group_id   INTEGER     NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, group_id)
        )`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  // ── Welle 1 (Tina 16.11.2026): ONE backend release, ONE restore drill ────
  // Four pieces bundled on purpose so the insurance-mandated restore drill
  // runs once (it also covers the 07./08.11. migrations still waiting for it).
  // All optional like the onboarding ones: only here (never schema.sql), no
  // CRITICAL_SCHEMA_PROBE, no backfill. Until they exist every read degrades
  // and only the writes that need them answer 503 — or, for the push marker,
  // the one job that reads it logs and the next tick retries.
  //
  // S2 — the photo push WHILE an event runs (jobs/engagementNudges.js
  // runLivePhotoPrompts). TIMESTAMP (naive) like the reminder markers above:
  // it holds a COPY of groups.date as of the send, so moving the event re-arms
  // the push for the new date. Probed first, then ALTERed under a short
  // lock_timeout: groups is read by every feed (reasoning of groups.club_type).
  await migrate('groups.live_prompt_sent_for (2026-11)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'groups' AND column_name = 'live_prompt_sent_for'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS live_prompt_sent_for TIMESTAMP`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // no push during events until the next boot
    } finally {
      client.release();
    }
  });

  // PR3 — the profile's „Clubs & Communities“: the order a person gave the
  // clubs they JOINED (PUT /api/users/me/clubs/order). Their own clubs always
  // lead and are never sorted. NULL = never sorted. A column rather than a side
  // table: the position leaves with the membership (leaving deletes the row),
  // no extra JOIN, no ON CONFLICT, and the UPDATE never fires trg_member_count
  // (INSERT/DELETE only). SMALLINT, no default — a metadata-only change.
  // Probed + lock_timeout: group_members is read on every chat open.
  await migrate('group_members.profile_position (2026-11)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'group_members' AND column_name = 'profile_position'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE group_members ADD COLUMN IF NOT EXISTS profile_position SMALLINT`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // the profile keeps the newest-first order, saving answers 503 until the next boot
    } finally {
      client.release();
    }
  });

  // P4 v2 (Tobi 16.11.2026): a club's OWN deals, created by its managers
  // with Pro (dealController, CLUB DEALS — built the same day). The columns
  // ride in this release so v2 needs no second restore drill.
  //   club_id    CASCADE: a club that is really deleted takes its deals along
  //              (SET NULL would silently turn them into global admin deals).
  //   created_by SET NULL: an FK without ON DELETE once broke account
  //              deletion (group_join_requests.reviewed_by).
  // Probed, and under lock_timeout: the two FKs lock groups and users briefly
  // (SHARE ROW EXCLUSIVE) while they are added.
  await migrate('deals.club_id + created_by (2026-11)', async () => {
    const { rows } = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'deals'
          AND column_name IN ('club_id', 'created_by')`
    );
    if (rows.length === 2) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE deals
        ADD COLUMN IF NOT EXISTS club_id    INTEGER REFERENCES groups(id) ON DELETE CASCADE,
        ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)  ON DELETE SET NULL`);
      await client.query('CREATE INDEX IF NOT EXISTS idx_deals_club ON deals (club_id) WHERE club_id IS NOT NULL');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // the readers skip the club condition (42703), club deals answer 503 until the next boot
    } finally {
      client.release();
    }
  });

  // P4 v1 — a deal on an event (Tina 16.11.2026): an admin hangs ONE deal on
  // an event or meetup (PK group_id), one deal may hang on many events (index
  // on deal_id for the admin list). A side table, not groups.deal_id: no DDL on
  // the hottest table, nothing new in every `SELECT g.*`, and the reads catch
  // 42P01 as „no deal“. Placed after the deals block (deals is not in
  // schema.sql, so this FK only exists on the migrations path). CASCADE on both
  // ends: a group's or a deal's hard delete never trips over it; attached_by
  // SET NULL for account deletion (the reviewed_by lesson). Same tx +
  // lock_timeout shape as featured_clubs — the FKs lock on first creation only.
  await migrate('event_deals (2026-11)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS event_deals (
          group_id    INTEGER     PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
          deal_id     INTEGER     NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
          attached_by INTEGER     REFERENCES users(id) ON DELETE SET NULL,
          created_at  TIMESTAMPTZ DEFAULT NOW()
        )`);
      await client.query('CREATE INDEX IF NOT EXISTS idx_event_deals_deal ON event_deals (deal_id)');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // events show no deal and attaching answers 503 until the next boot
    } finally {
      client.release();
    }
  });

  // One-shot 2026-11-16: the „Sichtbar bis“ dates saved before the deploy
  // move to the end of their Vienna day (moveLegacyDealEndsToViennaDayEnd).
  // After deals.visible_until (the deals block above). Claim and UPDATE in one
  // transaction: a failed UPDATE releases the marker, the next boot tries
  // again; a second replica waits on the claim and then skips.
  await migrate('deals.visible_until to the end of the Vienna day (2026-11-16)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      const claimed = await client.query(
        `INSERT INTO one_shot_migrations (name) VALUES ('2026-11-16_deals_visible_until_vienna_eod')
         ON CONFLICT (name) DO NOTHING RETURNING name`
      );
      if (claimed.rowCount === 0) {
        await client.query('ROLLBACK');
        return;
      }
      const moved = await moveLegacyDealEndsToViennaDayEnd(client);
      await client.query('COMMIT');
      console.log(`   [deals] moved ${moved} „Sichtbar bis“ date(s) to the end of their Vienna day`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // those deals keep ending at 01:00 (02:00 in summer) until the next boot
    } finally {
      client.release();
    }
  });

  // ── Partner model (Tina 17.11.2026): the ✓, the free tier's exemption and
  // deals beyond the first two events are for PAYING partners. ☆ Partner and
  // the yellow frame are NOT — every official club's own events carry them
  // (Tina's clarification of 17.11.2026, 10:26; partnerSql does not read
  // this column). ────────────────────────────────────────────────────────
  // Deliberately shipped one deploy AHEAD of its readers: the Clubs list and
  // the club free tier read this column on hot paths, and the server takes
  // traffic before its migrations finish — with the column already live, no
  // request can ever meet the new code without it.
  //
  // BOOLEAN NOT NULL DEFAULT FALSE, unlike the nullable club_type: FALSE is a
  // true statement for every row (groups and events included), and a constant
  // default is metadata-only since PostgreSQL 11 — no table rewrite. Only an
  // app admin sets it, and only on an official club.
  //
  // Probed first, then ALTERed under a short lock_timeout: groups is read by
  // every feed (reasoning of groups.club_type).
  await migrate('groups.is_paid_partner (2026-11)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'groups' AND column_name = 'is_paid_partner'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS is_paid_partner BOOLEAN NOT NULL DEFAULT FALSE`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // nothing reads it yet; the next boot tries again
    } finally {
      client.release();
    }
  });

  // ── Clubs: free tier, partner requests, automated messages (Tina 17.11.2026)
  // Three additive steps, optional like „Welle 1“: only here (never
  // schema.sql), no CRITICAL_SCHEMA_PROBE, no backfill. Until they exist every
  // read degrades (the quota reads „not limited“, an event shows no automated
  // messages) and only the writes that need them answer 503; the job logs and
  // the next tick retries.
  //
  // 1. The day the free tier starts counting (Tobi 17.11.2026: „gezählt wird
  // ab dem Deploy, nur neu angelegte Events“). applied_at of this row IS that
  // day — the first boot of this code. ON CONFLICT DO NOTHING: no later boot
  // moves it, so a restart never hands a club its free events back.
  // utils/clubEventQuota.js reads it; without the row nothing is limited.
  await migrate('club free tier start (2026-11-17)', () => db.query(
    `INSERT INTO one_shot_migrations (name) VALUES ('2026-11-17_club_free_tier_start')
     ON CONFLICT (name) DO NOTHING`));

  // 2. „Ja, meldet euch!“ → „JAMIE Anfrage“: what a club's manager sends from
  // the partner sheet, listed in the admin dashboard. Both FKs SET NULL, never
  // CASCADE and never bare: an FK without ON DELETE once broke account
  // deletion (group_join_requests.reviewed_by), and the request stays for the
  // people who answer it when the account or the club is gone. `source` is
  // which sheet it came from, `contact` how they want to be reached. Column
  // names and types are frozen (the GDPR export reads them). Same tx +
  // lock_timeout shape as event_deals — the FKs lock groups and users on first
  // creation only.
  await migrate('partner_leads (2026-11)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS partner_leads (
          id                  SERIAL PRIMARY KEY,
          club_id             INTEGER REFERENCES groups(id) ON DELETE SET NULL,
          user_id             INTEGER REFERENCES users(id)  ON DELETE SET NULL,
          source              VARCHAR(12) NOT NULL,
          name                VARCHAR(100) NOT NULL,
          company             VARCHAR(150),
          email               VARCHAR(254),
          phone               VARCHAR(40),
          contact             VARCHAR(4)  NOT NULL,
          privacy_accepted_at TIMESTAMPTZ NOT NULL,
          created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT chk_partner_leads_source  CHECK (source  IN ('concurrent','third','ticket','deal')),
          CONSTRAINT chk_partner_leads_contact CHECK (contact IN ('mail','call'))
        )`);
      await client.query('CREATE INDEX IF NOT EXISTS idx_partner_leads_created ON partner_leads (created_at DESC)');
      await client.query('CREATE INDEX IF NOT EXISTS idx_partner_leads_club_user ON partner_leads (club_id, user_id, created_at DESC)');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // sending a request answers 503 and the admin list is empty until the next boot
    } finally {
      client.release();
    }
  });

  // 3. „Automatisierte Nachrichten“ of a club event: the switch and what has
  // gone out. A side table, not columns on groups: no DDL on the hottest
  // table, nothing new in every `SELECT g.*` (reasoning of event_deals).
  // CASCADE on the event, SET NULL on who switched it on. welcome_sent_at is a
  // sent-at that never re-arms; the three *_sent_for hold a COPY of groups.date
  // as of the send (naive TIMESTAMP like the reminder markers), so moving the
  // event re-arms them for the new date.
  await migrate('club_event_auto_messages (2026-11)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS club_event_auto_messages (
          group_id        INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
          enabled         BOOLEAN NOT NULL DEFAULT TRUE,
          enabled_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          welcome_sent_at TIMESTAMPTZ,
          eve_sent_for    TIMESTAMP,
          soon_sent_for   TIMESTAMP,
          thanks_sent_for TIMESTAMP
        )`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // no event sends automated messages until the next boot
    } finally {
      client.release();
    }
  });

  // After the event and the community nudge (Tina 17.11.2026) — three side
  // tables, nothing on a hot path: every reader catches 42P01 and simply
  // switches its feature off (the new GETs answer 200 with nothing in them).
  // CASCADE on every FK: a group's or an account's hard delete never trips
  // over them (the reviewed_by lesson). One transaction under a short
  // lock_timeout like event_deals — the FKs lock groups/users on first
  // creation only; on every later boot IF NOT EXISTS skips the statement.
  await migrate('post_event_tables (2026-11-17)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      // „Aus Fremden können Freundschaften werden!“ closed (X or „Fertig“) —
      // per person and event (controllers/connectController.js).
      await client.query(`
        CREATE TABLE IF NOT EXISTS event_connect_dismissals (
          group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          user_id    INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (group_id, user_id)
        )`);
      // „Wie war’s bei X?“ — stars NULL = closed with the X (never asked again).
      await client.query(`
        CREATE TABLE IF NOT EXISTS event_ratings (
          group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          user_id    INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
          stars      SMALLINT CHECK (stars BETWEEN 1 AND 5),
          feedback   TEXT CHECK (feedback IS NULL OR char_length(feedback) <= 1000),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (group_id, user_id)
        )`);
      await client.query(
        'CREATE INDEX IF NOT EXISTS idx_event_ratings_created ON event_ratings (created_at DESC) WHERE stars IS NOT NULL'
      );
      // A community without a meetup about a week after it was founded: due
      // once (the job's claim), closed once (the card's X).
      await client.query(`
        CREATE TABLE IF NOT EXISTS community_event_nudges (
          club_id      INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
          due_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          dismissed_at TIMESTAMPTZ
        )`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // connect list, ratings and the community nudge stay off until the next boot
    } finally {
      client.release();
    }
  });

  // The Connect push the day after an event (jobs/connectNudges.js).
  // TIMESTAMP (naive) like the other *_sent_for markers: a COPY of groups.date
  // as of the send, so a moved event gets the push again for its new date.
  // Probed first, then ALTERed under a short lock_timeout: groups is read by
  // every feed (reasoning of groups.club_type). Only that one job reads it.
  await migrate('groups.connect_nudge_sent_for (2026-11-17)', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'groups' AND column_name = 'connect_nudge_sent_for'`
    );
    if (rows.length) return;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS connect_nudge_sent_for TIMESTAMP`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // no Connect push until the next boot
    } finally {
      client.release();
    }
  });

  // D-1 — a club's deal in the Gruppen feed (Tina 17.11.2026: „Das können
  // nur wir als Admins einstellen!“): an app admin releases ONE pair of
  // event and deal (PK group_id, like event_deals — one deal per event). A
  // side table, so event_deals and its writers stay as they are: the feed
  // joins both on event AND deal, a swapped or removed deal is out by itself.
  // After event_deals and deals (FK targets). CASCADE on event and deal;
  // enabled_by SET NULL for account deletion (the reviewed_by lesson). The
  // readers take a missing table (42P01) as „no release“. Same tx +
  // lock_timeout shape as event_deals — the FKs lock on first creation only.
  await migrate('feed_event_deals (2026-11-18)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS feed_event_deals (
          group_id   INTEGER     PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
          deal_id    INTEGER     NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
          enabled_by INTEGER     REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // no club deal in the feed and the switch answers 503 until the next boot
    } finally {
      client.release();
    }
  });

  // ── The chat list without join/leave lines (Video-Befunde 30.11.2026) ──
  // messages.system_kind marks the automatic „… ist der Gruppe beigetreten
  // 🎉“ / „… hat die Gruppe verlassen 👋“ lines ('join' | 'leave', written by
  // utils/systemMessage.js since this deploy); every other message has NULL.
  // The chat list's preview (getUserGroups) skips the two kinds; in the chat
  // itself nothing changes. Nullable without a default: a catalog-only change
  // on a big table. Until it exists, getUserGroups runs its old preview and
  // postSystemMessage writes unmarked lines (both fall back on 42703).
  await migrate('messages.system_kind (2026-11-30)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS system_kind VARCHAR(10)`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // the preview keeps showing join/leave lines until the next boot
    } finally {
      client.release();
    }
  });
  // B08 (Tobi, 09.12.2026): Herkunft der Registrierung. Nullable ohne Default —
  // Altkonten bleiben „unbekannt“ statt falsch gestempelt. Nur Kanalnamen und
  // eine Referrer-DOMAIN, keine IP, keine Geräte-ID.
  await migrate('users.signup_source (2026-12-09)', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`ALTER TABLE users
        ADD COLUMN IF NOT EXISTS signup_source VARCHAR(40),
        ADD COLUMN IF NOT EXISTS signup_medium VARCHAR(40),
        ADD COLUMN IF NOT EXISTS signup_campaign VARCHAR(60),
        ADD COLUMN IF NOT EXISTS signup_referrer VARCHAR(80)`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err; // Registrierungen speichern dann keine Herkunft, bis zum nächsten Boot
    } finally {
      client.release();
    }
  });
  // B09 (Tobi, 09.12.2026): Aktivierungs-Trichter je Registrierungswoche und
  // Quelle (source '*' = alle). Nur Zählungen und Median-Stunden, nie
  // personenbezogen. Der Nacht-Rollup (jobs/activationRollup.js) schreibt sie.
  await migrate('activation_cohorts (2026-12-09)', () => db.query(`
    CREATE TABLE IF NOT EXISTS activation_cohorts (
      cohort_week   DATE        NOT NULL,
      source        VARCHAR(40) NOT NULL,
      signups       INTEGER     NOT NULL DEFAULT 0,
      onboarded     INTEGER     NOT NULL DEFAULT 0,
      photo         INTEGER     NOT NULL DEFAULT 0,
      joined        INTEGER     NOT NULL DEFAULT 0,
      messaged      INTEGER     NOT NULL DEFAULT 0,
      attended      INTEGER     NOT NULL DEFAULT 0,
      d7_eligible   INTEGER     NOT NULL DEFAULT 0,
      d7            INTEGER     NOT NULL DEFAULT 0,
      median_h_joined   NUMERIC(10,1),
      median_h_messaged NUMERIC(10,1),
      median_h_attended NUMERIC(10,1),
      updated_at    TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (cohort_week, source)
    )`));
  // The old lines, once — in id ranges, never holding the boot (see
  // backfillSystemKinds above). A failure leaves the rest as they were.
  await migrate('messages.system_kind backfill (2026-11-30)', async () => {
    const marked = await backfillSystemKinds();
    if (marked > 0) console.log(`   [system-kind] marked ${marked} old join/leave lines`);
  });

  // „Freunde einladen“-Hinweis (B18, Tobi 09.12.2026): wer ihn geschlossen hat,
  // bekommt ihn nie wieder (controllers/inviteHintController.js).
  await migrate('invite_hint_dismissals (2026-12-09)', () => db.query(`
    CREATE TABLE IF NOT EXISTS invite_hint_dismissals (
      user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`));

  // ── Post-migration schema assertion ────────────────────────────────────
  // The server accepts traffic BEFORE migrations finish (listen → migrate),
  // so health stays green during the boot window; only a PROVEN-broken
  // schema flips this instance to degraded.
  _schemaAssertionError = null;
  for (const [what, sql] of CRITICAL_SCHEMA_PROBES) {
    try {
      await db.query(sql);
    } catch (err) {
      // Latch degraded ONLY on definitive schema errors (42P01 undefined
      // table / 42703 undefined column). A transient connection error here
      // must NOT permanently 503 a healthy instance — on a Railway cold
      // start that would fail the deploy's healthcheck and roll back a good
      // release; live connectivity is the health endpoint's own db check.
      if (err.code === '42P01' || err.code === '42703') {
        _schemaAssertionError = `${what}: ${err.message}`;
        console.error(`🛑 Schema assertion FAILED (${what}) — /api/health will report degraded:`, err.message);
        Sentry.captureException?.(err, { tags: { area: 'migrations', kind: 'schema-assertion' }, extra: { what } });
      } else {
        console.warn(`[migrations] schema probe transient error (${what}) — not latching degraded:`, err.message);
      }
      break; // either way, don't hammer a struggling DB with more probes
    }
  }

  if (_migrationFailures.length) {
    console.warn(`⚠️ Startup migrations done with ${_migrationFailures.length} failed step(s): ${_migrationFailures.map(f => f.label).join(', ')}`);
  } else {
    console.log('✅ Startup migrations done');
  }
};

// Consumed by /api/health: schemaAssertionError degrades the instance;
// stepFailures are informational (surfaced in the non-prod health body).
const getMigrationHealth = () => ({
  stepFailures: [..._migrationFailures],
  schemaAssertionError: _schemaAssertionError,
});

export { runStartupMigrations, getMigrationHealth, moveLegacyDealEndsToViennaDayEnd, backfillSystemKinds, SYSTEM_KIND_BACKFILL };
