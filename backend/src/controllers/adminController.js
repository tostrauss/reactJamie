import db from '../config/database.js';
import { deletePartnerLeadsOfUser } from '../utils/partnerLeads.js';
import { revokeUserSessions } from '../socket.js';
import { sendPushToUser, listPushDevices, PUSH_TEST } from './pushController.js';
import { attachAttendanceTiers } from '../utils/attendanceTiers.js';
import { pushTexts } from '../utils/pushLocale.js';
import { getClientIp } from '../utils/clientIp.js';
import geoip from 'geoip-lite';
import { checkSubscriptionCountry, getSubscriptionCountries } from '../utils/paymentRegion.js';
import { isBackupConfigured, missingBackupEnv, listBackupObjects, DB_BACKUP_PREFIX } from '../jobs/backup.js';
import { MOTIVATION_KEYS } from '../utils/motivations.js';

// ==========================================
// OVERVIEW STATS
// ==========================================
export const getStats = async (_req, res) => {
  try {
    const [users, groups, events, suggestions, topScreens, churn, dealRedemptions, motivations, pro] = await Promise.all([
      // User counts. Aliases match what AdminDashboard renders (`u.this_week`,
      // `u.this_month`) — earlier the SQL was using `week`/`month` and the
      // dashboard fell back to undefined → blank "-" cells.
      db.query(`
        SELECT
          COUNT(*)                                                            AS total,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day')    AS today,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')   AS this_week,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')  AS this_month,
          COUNT(*) FILTER (WHERE is_trusted_user = TRUE)                     AS trusted
        FROM users
      `),
      // Group/club counts. Frontend reads `g.total_groups` / `g.total_clubs`.
      // Excludes soft-deleted rows (deleted_at IS NOT NULL) — otherwise owner
      // deletions would keep inflating the dashboard KPI forever.
      db.query(`
        SELECT
          COUNT(*)                                          AS total,
          COUNT(*) FILTER (WHERE type = 'group')            AS total_groups,
          COUNT(*) FILTER (WHERE type = 'club')             AS total_clubs,
          COUNT(*) FILTER (WHERE is_active = TRUE)          AS active,
          COUNT(*) FILTER (WHERE is_active = FALSE)         AS cancelled
        FROM groups
        WHERE deleted_at IS NULL
      `),
      // Event counts (groups with a date). Same soft-delete filter; also
      // excludes cancelled events (is_active = FALSE) from upcoming/past
      // because they're no longer real on the timeline.
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE date > NOW())              AS upcoming,
          COUNT(*) FILTER (WHERE date <= NOW())             AS past
        FROM groups
        WHERE type = 'group' AND date IS NOT NULL
          AND deleted_at IS NULL AND is_active = TRUE
      `),
      // Category suggestions
      db.query(`SELECT suggestion, COUNT(*) AS votes FROM category_suggestions GROUP BY suggestion ORDER BY votes DESC LIMIT 20`),
      // Top screens by view count (last 30 days)
      db.query(`
        SELECT screen_name,
               COUNT(*)                    AS views,
               AVG(duration_ms)::INT       AS avg_duration_ms
        FROM analytics_events
        WHERE event_type = 'screen_view'
          AND screen_name IS NOT NULL
          AND created_at >= NOW() - INTERVAL '30 days'
        GROUP BY screen_name
        ORDER BY views DESC
        LIMIT 20
      `),
      // Churn: last screen before account delete events
      db.query(`
        SELECT ae.screen_name, COUNT(*) AS count
        FROM analytics_events ae
        WHERE ae.event_type = 'account_delete'
          AND ae.screen_name IS NOT NULL
        GROUP BY ae.screen_name
        ORDER BY count DESC
        LIMIT 10
      `),
      // Deal redemption KPIs. distinct_deals_redeemed tells us how many
      // separate Kooperationen got at least one user — a 50-redemption total
      // spread over 1 deal vs. 25 deals is a very different story for sales.
      // ::int casts matter: pg returns bare COUNT() as a STRING (int8), and
      // i18next skips plural resolution for string counts — the KPI subtitle
      // then renders the raw key (admin.kpis.redemptionsTotalSub, tester bug).
      db.query(`
        SELECT
          COUNT(*)::int                                                          AS total,
          COUNT(*) FILTER (WHERE redeemed_at >= NOW() - INTERVAL '1 day')::int   AS today,
          COUNT(*) FILTER (WHERE redeemed_at >= NOW() - INTERVAL '7 days')::int  AS this_week,
          COUNT(*) FILTER (WHERE redeemed_at >= NOW() - INTERVAL '30 days')::int AS this_month,
          COUNT(DISTINCT deal_id)::int                                           AS distinct_deals_redeemed
        FROM deal_redemptions
      `),
      // "Was trifft zu?" (onboarding 2026-10): how many people answered, and
      // how often each key was picked (multi-select, so the counts add up to
      // more than `answered`). Every key is present, 0 included, in the
      // allowlist order. The CASE guards are required — AND does not fix the
      // evaluation order, and jsonb_array_length throws on a non-array (same
      // reason as PROFILE_COMPLETE_SQL). Its OWN catch: one failing query
      // 500s this whole Promise.all, and the column does not exist in the
      // boot window of the deploy that adds it → `motivations: null`.
      db.query(`
        SELECT
          (SELECT COUNT(*)::int FROM users
            WHERE (CASE WHEN jsonb_typeof(motivations) = 'array'
                        THEN jsonb_array_length(motivations) ELSE 0 END) > 0) AS answered,
          (SELECT COALESCE(json_object_agg(k.key, (
                    SELECT COUNT(*)::int FROM users u
                     WHERE (CASE WHEN jsonb_typeof(u.motivations) = 'array'
                                 THEN u.motivations ? k.key ELSE FALSE END)
                  ) ORDER BY k.ord), '{}'::json)
             FROM unnest($1::text[]) WITH ORDINALITY AS k(key, ord)) AS counts
      `, [MOTIVATION_KEYS]).catch((err) => {
        // 42703 = column not there yet: expected in the boot window, silent.
        if (err?.code !== '42703') console.error('[admin-stats] motivations query failed:', err.message);
        return { rows: [] };
      }),
      // JAMIE Pro, the block at the very top of the dashboard (Tobi,
      // 16.11.2026: „wie viele Leute eine Pro-Mitgliedschaft abgeschlossen
      // haben (ganz oben)“). Rows come from several channels (Stripe on the
      // web, Apple/Google via RevenueCat or the direct store paths), so every
      // figure counts DISTINCT users.
      //   pro_now: isUserPro's rule (subscriptionController).
      //   was_pro: the row granted Pro at some point. trialEligible's states
      //     PLUS the store end states expired/revoked/paused, or every lapsed
      //     Apple sub would drop out of „jemals“ again. Never 'pending',
      //     'inactive' (abandoned checkouts) or 'duplicate' (paid twice,
      //     counted via the other row). A Stripe checkout abandoned and then
      //     deleted also ends as 'canceled'; the table cannot tell, and with
      //     web sales off since 26.10. that offset no longer grows.
      // Team accounts (is_admin) and store test purchases (TestFlight, App
      // Review, Play test cards) stay out of the headline and come back as
      // their own counts. Every store path logs its transactions in
      // iap_receipts with the store's environment; the NEWEST receipt of a
      // row's chain says what the row is now. Stripe rows have none: never
      // sandbox. Own catch like motivations: no table (42P01) → `pro: null`.
      db.query(`
        WITH subs AS (
          SELECT s.user_id, s.status, s.created_at,
                 s.status IN ('active','trialing','canceling') AND s.current_period_end > NOW() AS pro_now,
                 s.status IN ('active','trialing','canceling','canceled','past_due',
                              'expired','revoked','paused')                                      AS was_pro,
                 CASE WHEN s.stripe_customer_id LIKE 'apple:%'  THEN 'apple'
                      WHEN s.stripe_customer_id LIKE 'google:%' THEN 'google'
                      ELSE 'web' END                                                             AS store,
                 u.is_admin                                                                      AS team,
                 COALESCE(rx.environment <> 'Production', FALSE)                                 AS sandbox
            FROM subscriptions s
            JOIN users u ON u.id = s.user_id
            LEFT JOIN LATERAL (
              SELECT r.environment
                FROM iap_receipts r
               WHERE (s.stripe_customer_id LIKE 'apple:%' OR s.stripe_customer_id LIKE 'google:%')
                 -- chain key: RevenueCat logs the row's own id ('revenuecat:<userId>'),
                 -- the direct Apple/Google paths the id without its 'apple:'/'google:'
                 AND r.original_transaction_id = CASE
                       WHEN s.stripe_subscription_id LIKE 'revenuecat:%' THEN s.stripe_subscription_id
                       ELSE substr(s.stripe_subscription_id, strpos(s.stripe_subscription_id, ':') + 1)
                     END
               ORDER BY r.id DESC
               LIMIT 1
            ) rx ON TRUE
        ),
        counted AS (SELECT * FROM subs WHERE NOT team AND NOT sandbox),
        firsts  AS (SELECT MIN(created_at) AS first_at FROM counted WHERE was_pro GROUP BY user_id)
        SELECT
          COUNT(DISTINCT user_id) FILTER (WHERE pro_now)::int                             AS active,
          COUNT(DISTINCT user_id) FILTER (WHERE pro_now AND status = 'trialing')::int     AS trialing,
          COUNT(DISTINCT user_id) FILTER (WHERE pro_now AND status = 'canceling')::int    AS canceling,
          COUNT(DISTINCT user_id) FILTER (WHERE pro_now AND store = 'apple')::int         AS apple,
          COUNT(DISTINCT user_id) FILTER (WHERE pro_now AND store = 'google')::int        AS google,
          COUNT(DISTINCT user_id) FILTER (WHERE pro_now AND store = 'web')::int           AS web,
          (SELECT COUNT(*) FROM firsts)::int                                              AS ever,
          -- new = the user's FIRST row that granted Pro is that recent
          (SELECT COUNT(*) FROM firsts WHERE first_at >= NOW() - INTERVAL '7 days')::int  AS new_7d,
          (SELECT COUNT(*) FROM firsts WHERE first_at >= NOW() - INTERVAL '30 days')::int AS new_30d,
          (SELECT COUNT(DISTINCT user_id) FROM subs WHERE pro_now AND team)::int          AS team_active,
          (SELECT COUNT(DISTINCT user_id) FROM subs WHERE pro_now AND sandbox AND NOT team)::int AS sandbox_active
        FROM counted
      `).catch((err) => {
        if (err?.code !== '42P01') console.error('[admin-stats] pro query failed:', err.message);
        return { rows: [] };
      }),
    ]);

    // The flat SQL row → the nested shape AdminDashboard reads.
    const p = pro.rows[0];
    res.json({
      users: users.rows[0],
      groups: groups.rows[0],
      events: events.rows[0],
      top_screens: topScreens.rows,
      churn_screens: churn.rows,
      category_suggestions: suggestions.rows,
      deal_redemptions: dealRedemptions.rows[0],
      motivations: motivations.rows[0] || null,
      pro: p ? {
        active: p.active,
        trialing: p.trialing,
        canceling: p.canceling,
        by_store: { apple: p.apple, google: p.google, web: p.web },
        ever: p.ever,
        new_7d: p.new_7d,
        new_30d: p.new_30d,
        team_active: p.team_active,
        sandbox_active: p.sandbox_active,
      } : null,
    });
  } catch (err) {
    console.error('Admin stats error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// USERS LIST (searchable + paginated)
// ==========================================
// Powers the admin "Alle Nutzer" panel. Returns a page of users plus the total
// row count so the frontend can render "X von Y" and a "Mehr laden" button.
// `search` matches name / email / location (ILIKE) and an exact id when the
// term is purely numeric. Response shape is { users, total, limit, offset } —
// not a bare array — so callers must read `.users` (the dashboard does).
export const getRecentUsers = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const search = (req.query.search || '').trim();
    // „nur Pro“ toggle (Tobi, 29.11.2026): show only users with a live sub.
    const onlyPro = /^(1|true|yes)$/i.test(String(req.query.pro || ''));

    // Build a shared WHERE clause + params for both the count and page queries
    // so totals always agree with the rows returned.
    const filters = [];
    const params = [];
    if (search) {
      params.push(`%${search}%`);
      const like = `$${params.length}`;
      let clause = `(name ILIKE ${like} OR email ILIKE ${like} OR location ILIKE ${like}`;
      if (/^\d+$/.test(search)) {
        params.push(parseInt(search, 10));
        clause += ` OR id = $${params.length}`;
      }
      clause += ')';
      filters.push(clause);
    }
    // The Pro filter — same pro_now rule as the per-row flag below. Added to
    // BOTH the count and the page query (whereFull) so „X von Y“ stays honest.
    // whereSearch (search only) drives the no-subscriptions-table fallback.
    const proExists = `EXISTS (SELECT 1 FROM subscriptions sp
             WHERE sp.user_id = users.id
               AND sp.status IN ('active','trialing','canceling')
               AND sp.current_period_end > NOW())`;
    const whereSearch = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const proFilters = onlyPro ? [...filters, proExists] : filters;
    const whereFull = proFilters.length ? `WHERE ${proFilters.join(' AND ')}` : '';

    const pageParams = [...params, limit, offset];
    const limitPh = `$${pageParams.length - 1}`;
    const offsetPh = `$${pageParams.length}`;

    // Columns every variant returns. Unqualified names stay unambiguous: only
    // the users table exposes them — the Pro lateral below exposes pro_* only.
    const cols = `id, name, email, location, avatar_url, created_at, last_seen,
             is_trusted_user, trusted_count, onboarding_completed, is_admin, is_active,
             EXTRACT(YEAR FROM AGE(date_of_birth))::int AS age`;

    // JAMIE Pro flag per row (Tobi, 29.11.2026: „wer in der Liste Pro hat“).
    // The user's one active-ish, unexpired subscription → its status, store and
    // end date. Same pro_now rule as the dashboard headline and isUserPro
    // (subscriptionController). A user pays through at most one channel at a
    // time (subscriptions_one_active_per_user), so the latest-ending row is
    // unambiguous. is_admin / sandbox are deliberately NOT filtered out here:
    // this list identifies people, and a team member or TestFlight tester who
    // really holds the entitlement is Pro — the row's own ADMIN tag and the
    // store label (apple/google/web) say which is which.
    const withPro = `
      SELECT ${cols}, pro.pro_status, pro.pro_store, pro.pro_until
      FROM users
      LEFT JOIN LATERAL (
        SELECT s.status AS pro_status,
               CASE WHEN s.stripe_customer_id LIKE 'apple:%'  THEN 'apple'
                    WHEN s.stripe_customer_id LIKE 'google:%' THEN 'google'
                    ELSE 'web' END                            AS pro_store,
               s.current_period_end                           AS pro_until
          FROM subscriptions s
         WHERE s.user_id = users.id
           AND s.status IN ('active','trialing','canceling')
           AND s.current_period_end > NOW()
         ORDER BY s.current_period_end DESC
         LIMIT 1
      ) pro ON TRUE
      ${whereFull}
      ORDER BY created_at DESC
      LIMIT ${limitPh} OFFSET ${offsetPh}`;

    // Fallback for a database without the subscriptions table yet (fresh DB /
    // boot window, 42P01): the list must still render, just without the flag.
    // Only used when the Pro FILTER is off — with it on there are no Pro users
    // yet, so that case short-circuits to empty below.
    const withoutPro = `
      SELECT ${cols}
      FROM users
      ${whereSearch}
      ORDER BY created_at DESC
      LIMIT ${limitPh} OFFSET ${offsetPh}`;

    const countOf = async (clause) =>
      (await db.query(`SELECT COUNT(*)::int AS total FROM users ${clause}`, params)).rows[0].total;

    // Page first: if the Pro lateral trips on a missing table, we skip straight
    // to the fallback and never run a count that would fail the same way.
    let rows, total;
    try {
      rows = (await db.query(withPro, pageParams)).rows;
      total = await countOf(whereFull);
    } catch (err) {
      if (err?.code !== '42P01') throw err;
      if (onlyPro) {
        rows = []; total = 0;
      } else {
        rows = (await db.query(withoutPro, pageParams)).rows;
        total = await countOf(whereSearch);
      }
    }

    res.json({
      // Abzeichen-Stufe + confirmed-meetup count next to the ✓ — admins get
      // the count to spot farming (two accounts ticking each other).
      users: await attachAttendanceTiers(db, rows, { countField: 'attendance_count' }),
      total,
      limit,
      offset,
    });
  } catch (err) {
    console.error('Admin users list error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// SCREEN TIME DETAIL
// ==========================================
export const getScreenTime = async (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 30, 90);
  try {
    // Views come from 'screen_view' events; duration_ms is only recorded on
    // 'screen_leave' (the client can't know dwell time until the user leaves).
    // Averaging duration over screen_view rows was always NULL → the Ø-Dauer
    // column showed '—'. Pull duration from screen_leave and join.
    const result = await db.query(`
      SELECT
        v.screen_name,
        v.views,
        v.unique_users,
        d.avg_duration_ms,
        d.total_duration_ms
      FROM (
        SELECT screen_name, COUNT(*) AS views, COUNT(DISTINCT user_id) AS unique_users
        FROM analytics_events
        WHERE event_type = 'screen_view'
          AND screen_name IS NOT NULL
          AND created_at >= NOW() - make_interval(days => $1::int)
        GROUP BY screen_name
      ) v
      LEFT JOIN (
        SELECT screen_name, AVG(duration_ms)::INT AS avg_duration_ms,
               SUM(duration_ms)::BIGINT AS total_duration_ms
        FROM analytics_events
        WHERE event_type = 'screen_leave'
          AND screen_name IS NOT NULL
          AND duration_ms IS NOT NULL
          AND created_at >= NOW() - make_interval(days => $1::int)
        GROUP BY screen_name
      ) d ON d.screen_name = v.screen_name
      ORDER BY v.views DESC
    `, [days]);
    res.json(result.rows);
  } catch (err) {
    console.error('Admin screen time error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// EXPORT: raw users list (CSV-ready JSON)
// ==========================================
export const exportUsers = async (_req, res) => {
  try {
    const result = await db.query(`
      SELECT id, name, email, location, created_at, is_trusted_user, trusted_count,
             onboarding_completed
      FROM users ORDER BY created_at DESC LIMIT 10000
    `);
    const masked = result.rows.map(u => ({
      ...u,
      email: maskEmail(u.email),
    }));
    res.json(masked);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

function maskEmail(email) {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return local.slice(0, 2) + '***@' + domain;
}

// ==========================================
// EXPORT: screen analytics (CSV-ready JSON)
// ==========================================
export const exportScreens = async (_req, res) => {
  try {
    const result = await db.query(`
      SELECT screen_name,
             COUNT(*)                AS views,
             COUNT(DISTINCT user_id) AS unique_users,
             AVG(duration_ms)::INT   AS avg_duration_ms
      FROM analytics_events
      WHERE event_type = 'screen_view' AND screen_name IS NOT NULL
      GROUP BY screen_name ORDER BY views DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// USER DETAIL — per-user memberships + activity for the admin modal
// ==========================================
export const getUserDetail = async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
  try {
    const [memberships, owned, counts] = await Promise.all([
      // Groups + clubs the user is a member of (newest first).
      db.query(
        `SELECT g.id, g.name, g.type, gm.role, gm.joined_at
         FROM group_members gm JOIN groups g ON g.id = gm.group_id
         WHERE gm.user_id = $1 AND g.deleted_at IS NULL
         ORDER BY gm.joined_at DESC`,
        [id]
      ),
      // Groups + clubs the user created.
      db.query(
        `SELECT id, name, type, created_at FROM groups
         WHERE owner_id = $1 AND deleted_at IS NULL
         ORDER BY created_at DESC`,
        [id]
      ),
      db.query(
        `SELECT
           (SELECT COUNT(*) FROM friendships WHERE status='accepted' AND (requester_id=$1 OR addressee_id=$1))::int AS friends,
           (SELECT COUNT(*) FROM messages       WHERE user_id=$1)::int AS messages,
           (SELECT COUNT(*) FROM direct_messages WHERE sender_id=$1)::int AS dms,
           (SELECT COUNT(*) FROM user_pinnwand   WHERE user_id=$1)::int AS photos`,
        [id]
      ),
    ]);
    const rows = memberships.rows;
    // Push devices ride along for the support case "Push kommt bei mir nicht
    // an" (tester 06.10.2026): whether ANY device is registered is the first
    // question, and it was only answerable with a SQL console. Best-effort —
    // the rest of the detail view must not fail on it.
    const push = await listPushDevices(id).catch(() => null);
    res.json({
      groups: rows.filter(r => r.type === 'group'),
      clubs:  rows.filter(r => r.type === 'club'),
      owned:  owned.rows,
      counts: counts.rows[0],
      push,
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// TEST PUSH — send one recognisable push to every device of a user
// ==========================================
// The support tool for "Die Push-Benachrichtigungen klappen bei mir nicht":
// returns, per registered device, whether the push service ACCEPTED the push
// (web: HTTP 201 from FCM/Mozilla/Apple; iPhone: APNs "sent"), or why not —
// and a dead device is pruned on the spot exactly like in normal delivery.
// "accepted" is as far as a server can see: if it was accepted and the phone
// still shows nothing, the cause is on the device (notifications off for the
// app, Focus/Do-not-disturb, battery optimisation), not in JAMIE.
export const sendUserTestPush = async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
  try {
    const exists = await db.query('SELECT 1 FROM users WHERE id = $1', [id]);
    if (!exists.rowCount) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    const results = await sendPushToUser(id, pushTexts('pushTest'), null, '/notifications', PUSH_TEST);
    console.log(`[push] admin test push user=${id} by=${req.userId} devices=${results.length} ok=${results.filter(r => r.ok).length}`);
    res.json({ results });
  } catch (err) {
    console.error('sendUserTestPush error:', err.message);
    res.status(500).json({ error: 'Test-Push konnte nicht gesendet werden' });
  }
};

// ==========================================
// GROWTH — permanent daily rollup (investor metrics)
// ==========================================
// Serves the analytics_daily time-series (DAU/WAU/MAU, retention cohorts,
// engagement). Rows are pre-aggregated by the nightly job so this is a single
// cheap indexed range scan. ?days=N (default 90, max 400).
export const getGrowth = async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 90, 1), 400);
  try {
    const result = await db.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day,
              dau, wau, mau, new_users, cohort_size,
              retention_d1, retention_d7, retention_d30,
              groups_created, events_created, clubs_created,
              joins, messages, dms, friendships, photos
       FROM analytics_daily
       -- "day < CURRENT_DATE" excludes TODAY's row (audit 2026-09-15, finding
       -- 26). The rollup runs at 02:30 and writes a row for the day that has
       -- barely started, so that row records a near-zero DAU and is not
       -- recomputed until 02:30 the next night. The frontend reads the last
       -- element as "now", so on a broadcast evening the DAU tile showed a few
       -- dozen, stickiness ~1 %, and the chart ended in a cliff. Fixing it
       -- here covers the tiles, the line chart and the CSV export at once —
       -- and unlike skipping i=0 in the rollup it also covers backfillIfEmpty,
       -- which writes today's row on a mid-day first boot.
       WHERE day >= (CURRENT_DATE - $1::int) AND day < CURRENT_DATE
       ORDER BY day ASC`,
      [days]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// SIGNUP SOURCES — „Woher kommen Nutzer“ (B08, Tobi 09.12.2026)
// ==========================================
// Registrierungen je Quelle/Kampagne für 7/30/90 Tage. NULL = Konto ohne
// Zuordnung (Altkonto oder keine Zustimmung) → 'unbekannt'. Nur Zählungen.
export const getSignupSources = async (req, res) => {
  const days = [7, 30, 90].includes(parseInt(req.query.days, 10)) ? parseInt(req.query.days, 10) : 30;
  try {
    const result = await db.query(
      `/* admin:signup-sources */
       SELECT COALESCE(signup_source, 'unbekannt') AS source,
              COALESCE(signup_medium, '') AS medium,
              COALESCE(signup_campaign, '') AS campaign,
              COUNT(*)::int AS signups
       FROM users
       WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
       GROUP BY 1, 2, 3
       ORDER BY signups DESC, source ASC
       LIMIT 200`,
      [days]
    );
    res.json({ days, rows: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// AKTIVIERUNG — Trichter je Registrierungswoche (B09, Tobi 09.12.2026)
// ==========================================
// Liest nur die vom Nacht-Rollup (jobs/activationRollup.js) geschriebenen
// Zahlen: die letzten 8 Wochen für eine Quelle ('*' = alle) plus die Liste der
// Quellen, die in diesem Zeitraum vorkommen. Keine Live-Berechnung.
export const getActivation = async (req, res) => {
  const source = typeof req.query.source === 'string' && req.query.source.trim()
    ? req.query.source.trim().slice(0, 40) : '*';
  try {
    const [cohorts, sources] = await Promise.all([
      db.query(
        `/* admin:activation */
         SELECT cohort_week, signups, onboarded, photo, joined, messaged, attended,
                d7_eligible, d7, median_h_joined, median_h_messaged, median_h_attended
           FROM activation_cohorts
          WHERE source = $1
          ORDER BY cohort_week DESC
          LIMIT 8`,
        [source]
      ),
      db.query(
        `SELECT source, SUM(signups)::int AS signups
           FROM activation_cohorts
          WHERE source <> '*' AND cohort_week >= CURRENT_DATE - 56
          GROUP BY source ORDER BY signups DESC, source ASC LIMIT 50`
      ),
    ]);
    res.json({ source, cohorts: cohorts.rows.reverse(), sources: sources.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// USER ORIGINS — Länder-/Städte-Verteilung
// ==========================================
// "Im Dashboard → Statistik woher die User sind" (Tobi 2026-08-05, u. a. für
// den 2M2M-Pitch). country = users.country (2-Buchstaben-Code, vom markt-
// restriktiven Geocode beim Feed-Laden aufgelöst; NULL/leer = noch nicht
// aufgelöst → als '??' gebuckelt). city = erster Teil der Freitext-Location
// ("Wien, Österreich" → "Wien"), normalisiert über INITCAP.
export const getUserOrigins = async (_req, res) => {
  try {
    const [countries, cities] = await Promise.all([
      db.query(
        `SELECT COALESCE(NULLIF(TRIM(country), ''), '??') AS country,
                COUNT(*)::int AS users
         FROM users
         GROUP BY 1
         ORDER BY users DESC`
      ),
      db.query(
        `SELECT INITCAP(TRIM(SPLIT_PART(location, ',', 1))) AS city,
                COUNT(*)::int AS users
         FROM users
         WHERE location IS NOT NULL AND TRIM(location) <> ''
         GROUP BY 1
         ORDER BY users DESC, city ASC
         LIMIT 12`
      ),
    ]);
    res.json({ countries: countries.rows, cities: cities.rows });
  } catch (err) {
    console.error('getUserOrigins error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// PENDING CLUBS (admin approval queue)
// ==========================================
// club_type labels each entry „Club“ or „Community“ (Tina 16.11.2026: „im
// Admin auch als Club … und Community als Community“). Since the 22.10. split
// only an official club is created pending — plus a community from an old
// bundle (iOS 1.4.1 sends no type: stored 'community', still queued).
export const getPendingClubs = async (_req, res) => {
  try {
    const result = await db.query(`
      SELECT g.id, g.name, g.description, g.category, g.location,
             g.image_url, g.created_at, g.club_type,
             u.id AS owner_id, u.name AS owner_name, u.email AS owner_email
      FROM groups g
      LEFT JOIN users u ON g.owner_id = u.id
      WHERE g.type = 'club'
        AND g.approval_status = 'pending'
        AND g.deleted_at IS NULL
      ORDER BY g.created_at ASC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('getPendingClubs error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

export const approveClub = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(
      `UPDATE groups
       SET approval_status = 'approved', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND type = 'club' AND approval_status = 'pending'
       RETURNING id, name, owner_id`,
      [id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Pending club not found' });
    }
    // Bust caches so the club appears in public listings immediately.
    // 'discover_events' and 'groups:' added 2026-09-15: now that both gate on
    // the live parent club, a freshly approved club's events would otherwise
    // stay MISSING from the Events feed and the Gruppen feed for a full TTL.
    try {
      const { invalidatePrefix } = await import('../utils/cache.js');
      invalidatePrefix('clubs:');
      invalidatePrefix('map:');
      invalidatePrefix('discover_events');
      invalidatePrefix('groups:');
    } catch { /* non-fatal */ }
    // Batch 3: tell the owner their club is live (was silent — they only found
    // out when it surfaced in listings).
    const c = result.rows[0];
    if (c.owner_id) sendPushToUser(c.owner_id, pushTexts('clubApproved', { groupName: c.name || '' }), null, `/club/${c.id}`);
    res.json({ success: true, club: result.rows[0] });
  } catch (err) {
    console.error('approveClub error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

export const rejectClub = async (req, res) => {
  try {
    const { id } = req.params;
    // `approval_status = 'pending'` used to be part of this WHERE, which meant
    // an APPROVED club could never be taken down again by any route in the
    // product — the moderation queue had no answer for a club that turned bad
    // after approval (finding 11). Any non-rejected club can now be pulled;
    // re-rejecting an already-rejected one is a no-op 404, as before.
    // Read the prior status BEFORE the write: RETURNING reports the row as it
    // is AFTER the UPDATE, so it can never tell a pending club apart from a
    // live one being taken down — and those two deserve different messaging.
    const prior = await db.query(
      `SELECT approval_status FROM groups WHERE id = $1 AND type = 'club'`, [id]
    );
    const wasPending = prior.rows[0]?.approval_status === 'pending';

    const result = await db.query(
      `UPDATE groups
       SET approval_status = 'rejected', is_active = FALSE, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND type = 'club' AND approval_status <> 'rejected'
       RETURNING id, name, owner_id`,
      [id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Club nicht gefunden oder bereits abgelehnt' });
    }
    // Take the club's events down WITH it. The query gates added 2026-09-15
    // hide them from every feed going forward, but the rows themselves stayed
    // is_active=TRUE — so a direct /group/:id link from a share or a push kept
    // working, and the event stayed joinable, chat-live and reminder-pushing
    // for a club a moderator just rejected. A rejection has to actually reject.
    await db.query(
      `UPDATE groups SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP
        WHERE parent_club_id = $1 AND type = 'event'`,
      [id]
    ).catch((e) => console.error('rejectClub: deactivating child events failed:', e.message));

    // rejectClub busted NOTHING before this — a rejected club stayed visible in
    // every cached surface for a full TTL.
    try {
      const { invalidatePrefix } = await import('../utils/cache.js');
      invalidatePrefix('clubs:');
      invalidatePrefix('map:');
      invalidatePrefix('discover_events');
      invalidatePrefix('groups:');
    } catch { /* non-fatal */ }

    // Batch 3: tell the owner the decision (deep-link to /notifications — the
    // rejected club is is_active=FALSE and not in any listing).
    // Only for a club that was still IN the queue: "Club nicht freigegeben" is
    // the right sentence for a pending club and the wrong one for a live club
    // being taken down after the fact. A takedown is a conversation the team
    // has with the owner directly, not a push notification.
    const c = result.rows[0];
    if (wasPending && c.owner_id) {
      sendPushToUser(c.owner_id, pushTexts('clubRejected', { groupName: c.name || '' }), null, '/notifications');
    }
    res.json({ success: true, club: c, wasPending });
  } catch (err) {
    console.error('rejectClub error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// RECLASSIFY A CLUB  (admin only)
// ==========================================
// POST /api/admin/clubs/:id/classify
//   body: { club_type?, category_label?, is_paid_partner? }
//
// The 22.10.2026 split (Tina) made every existing club a 'community'; this is
// how the real ones become 'official' — and where the free-text category line
// ("Sport · Laufclub") can be corrected when an owner writes something
// unusable. All fields are optional; sending none is a 400 rather than a
// silent no-op.
//
// is_paid_partner („Zahlender Partner“, Tina's document of 17.11.2026, decided
// by Tobi): the ✓ of a checked partner (club list, its deals) and the end of
// the free tier (utils/clubEventQuota.js) are what a PAYING partner gets, and
// this is the only place that sets the mark. NOT ☆ Partner and the yellow
// frame: those are for every official club's own events (utils/clubGate.js
// partnerSql; Tina's clarification of 17.11.2026, 10:26). Only an official club can
// carry the mark: `true` for a club that is not 'official' after this very
// request is refused (400 PAID_PARTNER_OFFICIAL_ONLY) — `false` always goes.
// Reclassifying a paying club as a community later leaves the mark standing;
// its readers ask for 'official' as well, and it is back when the club is.
//
// Deliberately does NOT touch approval_status: upgrading a long-approved club
// to 'official' must not pull it back into the moderation queue and out of
// every listing.
export const classifyClub = async (req, res) => {
  const { id } = req.params;
  const { club_type, category_label, is_paid_partner } = req.body || {};

  const hasType = club_type !== undefined;
  const hasLabel = category_label !== undefined;
  const hasPaid = is_paid_partner !== undefined;
  if (!hasType && !hasLabel && !hasPaid) {
    return res.status(400).json({ error: 'club_type, category_label oder is_paid_partner erforderlich' });
  }
  if (hasType && club_type !== 'community' && club_type !== 'official') {
    return res.status(400).json({ error: "club_type muss 'community' oder 'official' sein" });
  }
  if (hasLabel && category_label !== null
      && (typeof category_label !== 'string' || category_label.length > 60)) {
    return res.status(400).json({ error: 'Kategorie darf maximal 60 Zeichen lang sein' });
  }
  // A real boolean only: 'false' or 0 from a hand-written request must never
  // be read as a yes.
  if (hasPaid && typeof is_paid_partner !== 'boolean') {
    return res.status(400).json({ error: 'is_paid_partner muss true oder false sein' });
  }

  try {
    // NULL params + COALESCE/CASE: an unsent field keeps its stored value.
    // Casts are explicit because the params are only read inside a CASE or a
    // COALESCE — without them Postgres answers "could not determine data type".
    // The last condition is the official-only rule, in the write itself: the
    // type the club has AFTER this request decides, so club_type and the mark
    // may arrive together.
    const result = await db.query(
      `UPDATE groups
          SET club_type = COALESCE($2::text, club_type),
              category_label = CASE WHEN $3::text IS NULL THEN category_label
                                    WHEN btrim($3::text) = '' THEN NULL
                                    ELSE btrim($3::text) END,
              is_paid_partner = COALESCE($4::boolean, is_paid_partner),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND type = 'club' AND deleted_at IS NULL
          AND ($4::boolean IS NOT TRUE OR COALESCE($2::text, club_type) = 'official')
        RETURNING id, name, club_type, category_label, approval_status, is_paid_partner`,
      [id, hasType ? club_type : null, hasLabel ? (category_label ?? '') : null, hasPaid ? is_paid_partner : null]
    );
    if (result.rowCount === 0) {
      // Nothing written: no such club — or the mark was asked for a club that
      // is not official.
      if (is_paid_partner === true) {
        const club = await db.query(
          `SELECT 1 FROM groups WHERE id = $1 AND type = 'club' AND deleted_at IS NULL`, [id]);
        if (club.rowCount > 0) {
          return res.status(400).json({
            error: 'Nur offizielle Clubs können zahlende Partner sein',
            code: 'PAID_PARTNER_OFFICIAL_ONLY',
          });
        }
      }
      return res.status(404).json({ error: 'Club nicht gefunden' });
    }

    // Every club listing is cached for 30 s, the onboarding list separately.
    // 'groups:' and 'discover_events' since 16.11.2026: an official club's own
    // events carry „☆ Partner“ (utils/clubGate.js partnerSql), and promoting
    // or demoting a club must show in the Gruppen feed at once — not after a
    // TTL — like approveClub does for its events. The same four cover the
    // paying-partner mark: Clubs list and onboarding list (✓), and the deal
    // row at an event in the feed's neighbourhood (✓).
    try {
      const { invalidatePrefix, deleteCached } = await import('../utils/cache.js');
      invalidatePrefix('clubs:');
      deleteCached('clubs:featured');
      invalidatePrefix('groups:');
      invalidatePrefix('discover_events');
    } catch { /* non-fatal */ }

    console.log(`[admin] user ${req.userId} classified club ${id} as ${result.rows[0].club_type} paid=${result.rows[0].is_paid_partner}`);
    res.json({ success: true, club: result.rows[0] });
  } catch (err) {
    // The 22.10. migration has not run on this database yet.
    if (err.code === '42703') {
      return res.status(503).json({
        error: 'Die Club-Typen sind gleich verfügbar. Bitte in einer Minute erneut versuchen.',
        code: 'CLUB_TYPE_UNAVAILABLE',
      });
    }
    console.error('classifyClub error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// CLUB LIST FOR RECLASSIFYING  (admin only)
// ==========================================
// GET /api/admin/clubs?search=…  — name search over live clubs with their
// current type, so the dashboard can show what it is about to change. Separate
// from GET /api/clubs (card columns, member previews, caching) because this
// view needs four fields and the truth, uncached. is_paid_partner since
// 17.11.2026: the „Zahlender Partner“ switch shows what it is about to change.
export const getClubsForAdmin = async (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  try {
    const params = [];
    let where = `g.type = 'club' AND g.deleted_at IS NULL`;
    if (search) {
      // Trigram-indexed (idx_groups_name_gin).
      params.push(`%${search}%`);
      where += ` AND g.name ILIKE $${params.length}`;
    }
    const { rows } = await db.query(
      `SELECT g.id, g.name, g.image_url, g.location, g.members_count,
              g.approval_status, g.is_active, g.club_type, g.category_label,
              g.category, g.is_paid_partner
         FROM groups g
        WHERE ${where}
        ORDER BY g.members_count DESC NULLS LAST, g.created_at DESC, g.id DESC
        LIMIT 30`,
      params
    );
    res.json(rows);
  } catch (err) {
    if (err.code === '42703') return res.status(503).json({ code: 'CLUB_TYPE_UNAVAILABLE', clubs: [] });
    console.error('getClubsForAdmin error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// REMOVE A USER'S PROFILE PICTURE (admin only)
// ==========================================
// POST /api/admin/users/:id/remove-avatar
//
// Tina 12.10.2026: a SpongeBob picture as avatar — "solche Profilbilder würde
// ich sperren, also dass dann eine Info kommt dass das ein Profilbild sein
// muss". The milder sanction next to the freeze: the account keeps working,
// but without a picture every join path refuses (403 requiresAvatar), the app
// shows its "Profilbild hinzufügen" banner, and the person gets a notification
// + push saying why. Deleting the account would have been the only tool.
// The picture is also dropped from `photos` (the onboarding keeps the avatar
// inside that list), so it does not simply come back as the first photo.
export const removeUserAvatar = async (req, res) => {
  try {
    const targetId = parseInt(req.params.id, 10);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }
    // Read the locale through the row image: no 42703 even before the
    // locale migration has run (same trick as utils/motivations.js).
    const found = await db.query(
      `SELECT avatar_url, is_admin, (to_jsonb(users) ->> 'locale') AS locale
         FROM users WHERE id = $1`,
      [targetId]
    );
    if (found.rows.length === 0) return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    const { avatar_url: avatar, is_admin: targetIsAdmin, locale } = found.rows[0];
    if (targetIsAdmin && targetId !== req.userId) {
      return res.status(403).json({ error: 'Bei Admins geht das hier nicht' });
    }
    if (!avatar) {
      return res.status(409).json({ error: 'Kein Profilbild vorhanden', code: 'NO_AVATAR' });
    }

    const upd = await db.query(
      `UPDATE users
          SET avatar_url = NULL,
              photos = COALESCE((
                SELECT jsonb_agg(p)
                  FROM jsonb_array_elements(COALESCE(photos, '[]'::jsonb)) AS p
                 WHERE p <> to_jsonb($2::text)
              ), '[]'::jsonb),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING id, avatar_url, photos`,
      [targetId, avatar]
    );

    // Tell the person why — in the app and as a push, in their language. Both
    // best-effort: the removal itself has happened either way.
    const text = pushTexts('avatarRemoved')(locale);
    db.query(
      `INSERT INTO notifications (user_id, type, title, message, reference_type)
       VALUES ($1, 'avatar_removed', $2, $3, 'profile')`,
      [targetId, text.title, text.body]
    ).catch((err) => console.error('removeUserAvatar: notification failed:', err.message));
    Promise.resolve()
      .then(() => sendPushToUser(targetId, pushTexts('avatarRemoved'), null, '/profile/edit'))
      .catch((err) => console.error('removeUserAvatar: push failed:', err.message));

    console.log(`[admin] avatar of user ${targetId} removed by admin ${req.userId}`);
    res.json({ success: true, user: upd.rows[0] });
  } catch (err) {
    console.error('removeUserAvatar error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// FREEZE / UNFREEZE USER (admin only)
// ==========================================
// PATCH /api/admin/users/:id/active  { active: boolean }
//
// The reversible sanction the moderation queue was missing entirely (audit
// 2026-09-15, finding 11). Before this, the only thing an admin could do to an
// account was hard-delete it: irreversible, cascading, and — because
// messages.user_id is ON DELETE SET NULL — it did not even remove the content
// that was reported. So in practice nothing happened to anyone.
//
// No new column needed: `users.is_active` already gates every request
// (middleware/auth.js reads it on each session check) and revokeUserSessions
// already exists to drop live sockets and bust the session cache. This just
// wires the two together behind a route.
export const setUserActive = async (req, res) => {
  try {
    const targetId = parseInt(req.params.id, 10);
    const { active } = req.body;
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }
    if (typeof active !== 'boolean') {
      return res.status(400).json({ error: 'active muss true oder false sein' });
    }
    // Same two footguns the delete path guards: never lock yourself out, and
    // never let one admin freeze another.
    if (targetId === req.userId) {
      return res.status(400).json({ error: 'Du kannst dich nicht selbst sperren' });
    }
    const target = await db.query('SELECT is_admin FROM users WHERE id = $1', [targetId]);
    if (target.rows.length === 0) return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    if (target.rows[0].is_admin && !active) {
      return res.status(403).json({ error: 'Admins können hier nicht gesperrt werden' });
    }

    const upd = await db.query(
      `UPDATE users SET is_active = $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2 RETURNING id, name, email, is_active`,
      [active, targetId]
    );

    // Freezing must take effect NOW, not at the next token expiry: drop the
    // session cache entry and disconnect the account's live sockets.
    if (!active) {
      try {
        revokeUserSessions(targetId);
      } catch (err) {
        console.error('setUserActive: revoking sessions failed:', err.message);
      }
    }

    console.log(`[admin] user ${targetId} ${active ? 'unfrozen' : 'FROZEN'} by admin ${req.userId}`);
    res.json({ success: true, user: upd.rows[0] });
  } catch (err) {
    console.error('setUserActive error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// DELETE USER (admin only)
// ==========================================
// Hard-deletes a user row; ON DELETE CASCADE FKs on group_members,
// direct_messages, friendships, push_subscriptions, etc. clean up the rest.
//
// NOT messages: `messages.user_id` is ON DELETE SET NULL (schema.sql), so a
// deleted account's chat messages STAY in every group, merely anonymised. An
// admin reaching for this as a content-takedown lever was removing the person
// and leaving the content (audit 2026-09-15, finding 11). To take a message
// down, use DELETE /api/messages/:messageId — admins may now do that. To stop
// an account without destroying anything, use the reversible freeze below.
// Admins cannot delete themselves (prevents accidental self-lockout) or
// other admins (a deliberate footgun safeguard — flip is_admin off via DB
// first if you really need to remove an admin).
export const deleteUser = async (req, res) => {
  try {
    const targetId = parseInt(req.params.id, 10);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }
    if (targetId === req.userId) {
      return res.status(400).json({ error: 'Du kannst dich nicht selbst löschen' });
    }
    const target = await db.query(
      'SELECT id, email, name, is_admin FROM users WHERE id = $1',
      [targetId]
    );
    if (target.rows.length === 0) {
      return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    }
    if (target.rows[0].is_admin) {
      return res.status(403).json({ error: 'Admins können hier nicht gelöscht werden' });
    }
    // groups.owner_id is ON DELETE CASCADE — a bare DELETE would take every
    // group/club the target OWNS down with it, destroying communities for all
    // their members (and the admin path is used against exactly the accounts
    // likely to own groups others joined). Same ownership transfer as the
    // self-service deleteAccount: earliest other member inherits, solo-owned
    // groups cascade away harmlessly.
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
        [targetId]
      );
      // Partner requests go with the account (Tobi 18.11.2026), not only user_id -> NULL.
      await deletePartnerLeadsOfUser(client, targetId);
      await client.query('DELETE FROM users WHERE id = $1', [targetId]);
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    // End the deleted account's live access immediately: evict the 30s-cached
    // session state and kill any open sockets (cluster-wide via the adapter).
    revokeUserSessions(targetId);
    res.json({
      success: true,
      deleted: { id: target.rows[0].id, email: target.rows[0].email, name: target.rows[0].name },
    });
  } catch (err) {
    console.error('Admin deleteUser error:', err);
    res.status(500).json({ error: 'Nutzer konnte nicht gelöscht werden' });
  }
};

// ==========================================
// UPDATE USER ROLE (admin only)
// ==========================================
// Toggles is_admin and/or is_trusted_user for a target user. Only the booleans
// present in the body are written, so a caller can flip one flag without
// touching the other. Guards:
//  - An admin cannot revoke their OWN admin rights here (self-lockout footgun;
//    flip it via DB if you truly need to step down the last admin).
export const updateUserRole = async (req, res) => {
  try {
    const targetId = parseInt(req.params.id, 10);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }

    const { is_admin, is_trusted_user } = req.body || {};
    const updates = [];
    const params = [];

    if (typeof is_admin === 'boolean') {
      if (targetId === req.userId && is_admin === false) {
        return res.status(400).json({ error: 'Du kannst dir nicht selbst die Admin-Rechte entziehen' });
      }
      params.push(is_admin);
      updates.push(`is_admin = $${params.length}`);
    }
    if (typeof is_trusted_user === 'boolean') {
      params.push(is_trusted_user);
      updates.push(`is_trusted_user = $${params.length}`);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'Keine gültigen Felder zum Aktualisieren' });
    }

    params.push(targetId);
    const result = await db.query(
      `UPDATE users
       SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${params.length}
       RETURNING id, name, email, is_admin, is_trusted_user`,
      params
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    }
    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('Admin updateUserRole error:', err);
    res.status(500).json({ error: 'Rolle konnte nicht aktualisiert werden' });
  }
};

// ==========================================
// TOP CLUBS / GROUPS BY VIEWS
// ==========================================
// Answers Tina's "wie oft wird ein einzelner Club aufgerufen?" — joins
// analytics_events to groups via subject_id so a row is one club/group with
// total views + unique viewers in the window. Deleted entities are kept
// (subject_id stays in analytics_events after group soft-delete) but the
// LEFT JOIN labels them so the admin can see post-mortem popularity too.
export const getTopClubs = async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  try {
    const result = await db.query(`
      SELECT
        ae.subject_id                                                AS id,
        ae.screen_name,
        COALESCE(g.name, '—')                                        AS name,
        g.type                                                       AS type,
        g.category                                                   AS category,
        (g.deleted_at IS NOT NULL)                                   AS is_deleted,
        COUNT(*)::int                                                AS views,
        COUNT(DISTINCT ae.user_id)::int                              AS unique_users
      FROM analytics_events ae
      LEFT JOIN groups g ON g.id = ae.subject_id
      WHERE ae.event_type = 'screen_view'
        AND ae.subject_id IS NOT NULL
        AND ae.screen_name IN ('ClubDetail', 'GroupDetail')
        AND ae.created_at >= NOW() - make_interval(days => $1::int)
      GROUP BY ae.subject_id, ae.screen_name, g.name, g.type, g.category, g.deleted_at
      ORDER BY views DESC
      LIMIT $2
    `, [days, limit]);
    res.json(result.rows);
  } catch (err) {
    console.error('Admin top clubs error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// EXPORT: category suggestions
// ==========================================
export const exportSuggestions = async (_req, res) => {
  try {
    const result = await db.query(`
      SELECT cs.suggestion, COUNT(*) AS votes,
             MIN(cs.created_at) AS first_seen
      FROM category_suggestions cs
      GROUP BY cs.suggestion ORDER BY votes DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// ONLINE USERS (live Socket.IO presence)
// ==========================================
// "Online" = at least one authenticated socket connected RIGHT NOW. Derived
// directly from io.sockets.sockets — no parallel presence bookkeeping that
// could drift. Every socket carries userId from its JWT handshake (socket.js);
// guests (userId 0) and unauthenticated sockets are skipped. Single-instance
// deployment (one Railway service), so the local connection map is complete.
export const getOnlineUsers = async (req, res) => {
  try {
    const io = req.app.get('io');
    if (!io) return res.json({ count: 0, users: [] });

    // userId → { sockets, connectedAt: earliest handshake among their sockets }
    const online = new Map();
    for (const socket of io.sockets.sockets.values()) {
      const uid = socket.userId;
      if (!uid) continue;
      const issued = socket.handshake?.issued || Date.now();
      const prev = online.get(uid);
      if (prev) {
        prev.sockets += 1;
        prev.connectedAt = Math.min(prev.connectedAt, issued);
      } else {
        online.set(uid, { sockets: 1, connectedAt: issued });
      }
    }

    if (online.size === 0) return res.json({ count: 0, users: [] });

    const result = await db.query(
      `SELECT id, name, email, avatar_url, is_admin
         FROM users
        WHERE id = ANY($1::int[])`,
      [[...online.keys()]]
    );

    const users = result.rows
      .map(u => ({
        ...u,
        sockets: online.get(u.id)?.sockets ?? 1,
        connected_at: new Date(online.get(u.id)?.connectedAt ?? Date.now()).toISOString(),
      }))
      // Longest-online first — keeps the order stable between polls.
      .sort((a, b) => new Date(a.connected_at) - new Date(b.connected_at));

    res.json({ count: users.length, users });
  } catch (error) {
    console.error('Get online users error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ==========================================
// IP DIAGNOSTICS (rate-limiter sanity check)
// ==========================================
// One-request prod verification that req.ip resolves to the REAL client and
// not a Railway edge address (which would collapse the per-IP credential
// limiters into a single global budget — audit 2026-09-02, risk #1).
// Expected on Railway with trust proxy = 1: reqIp equals the LAST entry of
// xForwardedFor (the hop Railway appended). If reqIp is instead an internal/
// edge address, raise TRUST_PROXY_HOPS in Railway env and re-check.
// ==========================================
// BACKUP HEALTH (insurance audit trail)
// ==========================================
// backup_runs is the ledger the insurer would ask for, but nothing surfaced it:
// checking whether a backup ever ran meant shell access to the Railway console.
// That blind spot is exactly how 60 consecutive failures of the GitHub-Action
// leg went unnoticed from 2026-07-07 to 2026-09-04. One endpoint, so "do we
// have backups?" is answerable in a browser.
export const getBackupStatus = async (req, res) => {
  try {
    const [runsRes, lastOkRes] = await Promise.all([
      db.query(
        `SELECT kind, status, started_at, finished_at, object_key, bytes, detail
           FROM backup_runs ORDER BY started_at DESC LIMIT 20`
      ),
      db.query(
        `SELECT DISTINCT ON (kind) kind, started_at, finished_at, object_key, bytes
           FROM backup_runs WHERE status = 'success'
          ORDER BY kind, started_at DESC`
      ),
    ]);

    const lastSuccess = {};
    for (const r of lastOkRes.rows) {
      const ageH = (Date.now() - new Date(r.finished_at || r.started_at).getTime()) / 3.6e6;
      lastSuccess[r.kind] = {
        at: r.finished_at || r.started_at,
        ageHours: Math.round(ageH * 10) / 10,
        objectKey: r.object_key,
        bytes: r.bytes == null ? null : Number(r.bytes),
      };
    }
    // Look in the VAULT, not just at this process's ledger. backup_runs is
    // written ONLY by the in-process cron; the GitHub-Action leg is a bash
    // script that uploads straight to R2 and records nothing here. Reporting
    // "no backup" while a valid dump sits in the bucket is the same class of
    // blind spot this endpoint exists to remove (2026-09-04: the Action
    // produced the first ever backup and this endpoint still said healthy=false).
    let vault = { reachable: false, objects: null, newest: null, error: null };
    try {
      const objs = await listBackupObjects(DB_BACKUP_PREFIX);
      const dumps = (objs || []).filter(o => o.Key?.endsWith('.sql.gz.enc'));
      dumps.sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));
      const n = dumps[0];
      vault = {
        reachable: true,
        objects: dumps.length,
        newest: n ? {
          key: n.Key,
          at: n.LastModified,
          ageHours: Math.round(((Date.now() - new Date(n.LastModified).getTime()) / 3.6e6) * 10) / 10,
          bytes: Number(n.Size),
        } : null,
        error: null,
      };
    } catch (e) {
      // AccessDenied here = the vault credentials are dead (2026-09-04) — the
      // single most important thing to see, so it is surfaced, not swallowed.
      vault = { reachable: false, objects: null, newest: null, error: `${e.name}: ${e.message}`.slice(0, 200) };
    }

    // Healthy = a fresh dump EXISTS somewhere, from either leg. The nightly
    // schedules are 03:00 (Action) and 03:15 (in-process), so >26 h without a
    // new object means the last night produced nothing.
    const db_ = lastSuccess.db;
    const ledgerFresh = !!db_ && db_.ageHours <= 26;
    const vaultFresh = !!vault.newest && vault.newest.ageHours <= 26;
    const healthy = ledgerFresh || vaultFresh;

    res.json({
      configured: isBackupConfigured(),
      missingEnv: missingBackupEnv(),
      healthy,
      healthySource: vaultFresh ? 'vault' : (ledgerFresh ? 'ledger' : null),
      vault,
      lastSuccess,
      recentRuns: runsRes.rows.map(r => ({
        ...r,
        bytes: r.bytes == null ? null : Number(r.bytes),
      })),
    });
  } catch (err) {
    // Table missing = migrations never created it = no backup has ever run.
    if (err.code === '42P01') {
      return res.json({
        configured: isBackupConfigured(),
        missingEnv: missingBackupEnv(),
        healthy: false,
        lastSuccess: {},
        recentRuns: [],
        note: 'backup_runs table does not exist — no backup has ever been recorded',
      });
    }
    console.error('getBackupStatus error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

export const getIpDiagnostics = async (req, res) => {
  // GeoIP resolution as the payment region gate actually sees it. Added
  // 2026-09-03 because a real Vienna customer on 4G was refused Pro: we need to
  // know whether geoip-lite returned the WRONG country or none at all, and the
  // two have opposite fixes (stale mobile ranges vs. IPv6 not in the DB).
  const clientIp = getClientIp(req);
  const geo = clientIp ? geoip.lookup(clientIp) : null;
  const region = await checkSubscriptionCountry(req);
  let profileCountry = null;
  try {
    const r = await db.query('SELECT country FROM users WHERE id = $1', [req.userId]);
    profileCountry = r.rows[0]?.country ?? null;
  } catch { /* diagnostics only */ }

  res.json({
    // What the per-IP rate limiters key on (trusted-hop resolution):
    reqIp: req.ip,
    reqIps: req.ips,
    // What the geofence keys on (leftmost XFF — spoofable, UX-grade only):
    clientIp,
    xForwardedFor: req.headers['x-forwarded-for'] || null,
    socketRemoteAddress: req.socket?.remoteAddress || null,
    trustProxy: req.app.get('trust proxy'),
    // Payment region gate (AT+DE) — the verdict a checkout would get:
    geoipCountry: geo?.country ?? null,
    geoipRegion: geo?.region ?? null,
    geoipCity: geo?.city ?? null,
    clientIpFamily: clientIp?.includes(':') ? 'IPv6' : 'IPv4',
    profileCountry,
    subscriptionCountries: getSubscriptionCountries(),
    subscriptionAllowed: region.allowed,
    subscriptionVerdictCountry: region.country,
    subscriptionVerdictSource: region.source,
  });
};
