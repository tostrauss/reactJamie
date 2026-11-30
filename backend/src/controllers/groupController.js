import db from '../config/database.js';
import { resolveCreateLocation, geocodeAllowedRegion } from '../utils/geocode.js';
import { checkTextSafety } from '../config/moderation.js';
import { sendPushToUser, sendPushToUsers } from './pushController.js';
import { expandMatchTerms } from '../utils/categoryFanout.js';
import { normalizeLocale, categoryPushText, joinRequestText, pushTexts } from '../utils/pushLocale.js';
import { getCached, setCached, invalidatePrefix, deleteCached } from '../utils/cache.js';
import { clubAliveSql, parentClubGateSql, partnerSql } from '../utils/clubGate.js';
import { claimImmediate, bumpPending } from '../utils/categoryPushBudget.js';
import { postSystemMessage, SYSTEM_TEXTS, SYSTEM_KIND } from '../utils/systemMessage.js';
import { isUserPro } from './subscriptionController.js';
import { getDealsForEvents } from './dealController.js';
import {
  freeDailyGroupJoins, freeDailyGroupCreates, countsTowardJoinLimit, dailyJoinState,
  dailyCreateState, logGroupJoin, limitExempt, dailyJoinLimitBody, dailyCreateLimitBody,
} from '../utils/dailyLimits.js';
import { normalizeCategories } from '../utils/normalizeCategories.js';
import { checkImageField } from '../utils/safeUrl.js';
import { distanceKmSql } from '../utils/geoRadius.js';
import { createEntityWithOwner, notifyCancellationFanout } from '../services/entityLifecycle.js';
import { notifyFriendsOfActivity } from '../utils/friendActivity.js';
import {
  MAX_JOIN_ATTEMPTS, joinAttemptsExhausted, joinBlockedBody, loadJoinAttempt,
} from '../utils/joinAttempts.js';
import { stampDelivered } from '../utils/readReceipts.js';
import { attachAttendanceTiers, participantsAtEventSql } from '../utils/attendanceTiers.js';
import {
  recordHallOfFameEntry,
  insertHofLikeNotifications,
  participatedIdsSql,
  isMissingRelation,
  HOF_CARD_SELECT,
  HOF_WALL_WHERE,
  withCanAddPhoto,
} from '../utils/hallOfFame.js';

const GROUPS_TTL  = 30_000;  // 30 s — acceptable staleness for list views

// ── "Heute oder morgen" zuerst ────────────────────────────────────────────
// Tobi 2026-09-15: the Gruppen feed must lead with what is actually about to
// happen; everything else follows.
//
// This HAS to be a server-side sort key, not a client-side re-sort of the
// page: the feed is LIMIT-ed (100 rows), so under a pure `created_at DESC`
// order a group happening tomorrow that was created three months ago never
// reaches the client at all — re-sorting what arrived cannot surface what was
// cut off.
//
// NEXT_AT_SQL resolves a group's next occurrence as a naive Vienna wall-clock
// timestamp. `groups.date` already stores Vienna wall-clock (the convention
// jobs/eventReminders.js relies on), so the whole comparison stays in local
// time and never needs a UTC round-trip.
//
// Weekly-recurring groups store only their FIRST occurrence, which is usually
// in the past. This mirrors frontend/src/utils/recurrence.js exactly: roll the
// start forward in whole weeks until it lands at or after now. GREATEST(…, 0)
// keeps an already-future recurring start on its own date. Bucketing on the
// ROLLED date is what guarantees the card badge ("Heute" / "Morgen") and this
// ordering can never disagree.
export const NEXT_AT_SQL = `
  CASE WHEN g.date IS NULL OR g.is_recurring_weekly IS NOT TRUE THEN g.date
       ELSE g.date + (GREATEST(CEIL(EXTRACT(EPOCH FROM (
              (NOW() AT TIME ZONE 'Europe/Vienna') - g.date
            )) / 604800.0), 0) * INTERVAL '7 days')
  END`;

// Today/tomorrow test over an already-computed next_at. Cheap (two date
// comparisons), so repeating it in the ORDER BY costs nothing — unlike
// NEXT_AT_SQL above, which is evaluated exactly once per row.
//
// An undated group is deliberately NOT imminent: it is ongoing/open-ended
// (see the `upcoming` filter, which keeps such groups forever), so it belongs
// in the normal browse feed rather than pinned above tonight's events.
const IS_IMMINENT_SQL = (col) => `
  (${col} IS NOT NULL
   AND ${col}::date >= (NOW() AT TIME ZONE 'Europe/Vienna')::date
   AND ${col}::date <= (NOW() AT TIME ZONE 'Europe/Vienna')::date + 1)`;
const AVATARS_TTL = 60_000;  // 60 s — avatars change only on join/leave

// Per-country bounding boxes for the "same-country" group feed filter — mirrors
// frontend/src/utils/regions.js REGION_BOUNDS. A logged-in user sees only groups
// whose coordinates fall in THEIR country's box (Tina 2026-07-27: a German user
// was seeing every group regardless of location). Deliberately generous
// rectangles: this is a soft market gate, so the shared Alpine borders overlap a
// little (a user near the border may see immediately-adjacent cross-border
// groups) — far-away groups (Vienna/Rome for a Berliner) are correctly hidden.
// Value = ARRAY of boxes (Spain needs mainland + Canaries; anything else is
// one box). FR/ES were missing entirely after the 2026-08-04 market launch —
// French/Spanish users silently got the unfiltered worldwide feed.
export const COUNTRY_BOUNDS = {
  AT: [{ latMin: 46.37, latMax: 49.02, lngMin: 9.53, lngMax: 17.16 }],
  DE: [{ latMin: 47.27, latMax: 55.06, lngMin: 5.87, lngMax: 15.04 }],
  CH: [{ latMin: 45.82, latMax: 47.81, lngMin: 5.96, lngMax: 10.49 }],
  IT: [{ latMin: 35.49, latMax: 47.09, lngMin: 6.62, lngMax: 18.52 }],
  FR: [{ latMin: 41.30, latMax: 51.12, lngMin: -5.15, lngMax: 9.57 }],
  ES: [
    { latMin: 35.90, latMax: 43.85, lngMin: -9.35, lngMax: 4.40 },
    { latMin: 27.55, latMax: 29.50, lngMin: -18.25, lngMax: -13.30 },
  ],
};

// Background one-shot resolution of users.country from the profile city.
// Deduped per user so a burst of feed loads while unresolved fires ONE
// Nominatim call, and guarded with `country IS NULL` so a concurrent
// profile-save that already set a country is never clobbered by a stale
// geocode result. Never awaited by request handlers — see getGroups.
const countryResolveInFlight = new Set();
function resolveCountryInBackground(userId, location) {
  if (countryResolveInFlight.has(userId)) return;
  countryResolveInFlight.add(userId);
  geocodeAllowedRegion(location)
    .then((geo) => {
      const cc = geo?.countryCode ? geo.countryCode.toUpperCase() : null;
      // The SAME lookup that yields the country also yields coordinates, and
      // they used to be thrown away here. Persisting them is what makes the
      // Umkreis filter possible without a single extra Nominatim call — which
      // matters, because Nominatim is rate-limited and is already on the list
      // of things to get out of the request path before the TV spot.
      //
      // These are the profile CITY's coordinates, not a device position.
      const lat = Number.isFinite(geo?.lat) ? geo.lat : null;
      const lng = Number.isFinite(geo?.lng) ? geo.lng : null;
      if (!cc && lat == null) return;
      // Each column guards itself with IS NULL so a concurrent profile save
      // that already filled one is never clobbered by this stale result — the
      // same rule the country write has always had, now applied per column
      // rather than to the row as a whole.
      return db.query(
        `UPDATE users
            SET country = CASE WHEN country IS NULL THEN COALESCE($1, country) ELSE country END,
                lat     = CASE WHEN lat     IS NULL THEN $2 ELSE lat END,
                lng     = CASE WHEN lng     IS NULL THEN $3 ELSE lng END
          WHERE id = $4
            AND (country IS NULL OR lat IS NULL OR lng IS NULL)`,
        [cc, lat, lng, userId]
      );
    })
    .catch(() => {})
    .finally(() => countryResolveInFlight.delete(userId));
}

// Anti-churn cap: a user may join any given group at most this many times
// (counted across leaves via group_join_counts) to stop join/leave spam.
// Groups are more casual/short-lived than clubs, so the cap is a bit higher.
const MAX_GROUP_JOINS = 3;

// ==========================================
// PIONEER HELPER
// Checks if a newly-created group is the first in its ~50km cell.
// If yes: awards pioneer badge + a free 7-day boost.
// ==========================================
async function checkAndAwardPioneer(userId, groupId, lat, lng) {
  try {
    const RADIUS_KM = 50;

    // Count other active groups within radius (Haversine formula)
    const nearbyRes = await db.query(
      `SELECT COUNT(*) AS count FROM groups
       WHERE is_active = TRUE
         AND id != $1
         AND lat IS NOT NULL AND lng IS NOT NULL
         AND (
           6371 * acos(
             LEAST(1, cos(radians($2)) * cos(radians(lat))
               * cos(radians(lng) - radians($3))
               + sin(radians($2)) * sin(radians(lat))
             )
           )
         ) < $4`,
      [groupId, lat, lng, RADIUS_KM]
    );

    if (parseInt(nearbyRes.rows[0].count) > 0) return; // not pioneer territory

    // Grid cell: 0.5° ≈ 40-55 km
    const latCell = Math.floor(lat / 0.5) * 0.5;
    const lngCell = Math.floor(lng / 0.5) * 0.5;

    // Race-safe insert — ON CONFLICT means someone else was faster
    const claim = await db.query(
      `INSERT INTO pioneer_claims (user_id, group_id, lat_cell, lng_cell)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (lat_cell, lng_cell) DO NOTHING
       RETURNING id`,
      [userId, groupId, latCell, lngCell]
    );

    if (claim.rowCount === 0) return; // cell already claimed

    // Award pioneer badge
    await db.query('UPDATE users SET is_pioneer = TRUE WHERE id = $1', [userId]);

    // Award the free 7-day boost promised by the map "Trau dich, sei der Erste!"
    // CTA — floats the pioneer's group to the top of the feed/map via the
    // is_boosted ordering. credits_spent = 0 marks it as a comped reward rather
    // than a paid/credit boost (the paid flow lives in boostController).
    await db.query(
      `INSERT INTO boosts (user_id, target_type, target_id, credits_spent, boosted_until)
       VALUES ($1, 'group', $2, 0, NOW() + INTERVAL '7 days')`,
      [userId, groupId]
    );

    if (process.env.NODE_ENV !== 'production') {
      console.log(`[pioneer] user ${userId} claimed cell (${latCell}, ${lngCell}) for group ${groupId} — badge + 7-day boost awarded`);
    }
  } catch (err) {
    // Non-critical — must not fail group creation
    console.error('[pioneer] check error:', err.message);
  }
}

// ==========================================
// CREATE GROUP / CLUB
// ==========================================
// Sanitize a multi-category selection → deduped, trimmed, max-3 string array
// (mirrors clubController). The singular `category` stays the primary.
// normalizeCategories moved to utils/normalizeCategories.js — one copy for
// groups AND clubs (imported at the top of this file).

// "Neue Gruppe — bist du dabei?" push to users whose profile interests match
// the group's categories (Tobi, 2026-07-30). Fire-and-forget after creation.
//
// Targeting rules:
//   - real groups only (no clubs; club events don't pass through createGroup)
//   - never the creator
//   - same launch-market country as the group, users with UNRESOLVED country
//     included (mirrors the feed's fall-through: they see every group anyway);
//     no country on the group (no pin) → no country filter
//   - capped at 500 recipients per group as a spam brake
//   - DIGEST: at most ONE immediate push per user per 24 h — further matches
//     only bump category_push_state.pending_count, which the daily digest cron
//     (server.js) flushes as a single bundled push. Prevents "20 Sport-Gruppen
//     an einem Tag = 20 Pushes".
//   - i18n: sent in each recipient's stored app language (users.locale).
// Delivery is push-only (no notifications row): it's an invitation nudge, not
// record-keeping — missing it costs nothing, the group is in the feed anyway.
async function notifyCategoryMatches(group, catList, countryCode, creatorId) {
  const terms = expandMatchTerms(catList);
  if (!terms.length) return;

  const matches = await db.query(
    `SELECT u.id, u.locale,
            s.last_immediate_at IS NOT NULL
              AND s.last_immediate_at > NOW() - INTERVAL '24 hours' AS recently_pushed
     FROM users u
     LEFT JOIN category_push_state s ON s.user_id = u.id
     WHERE u.id <> $1
       AND ($2::text IS NULL OR u.country IS NULL OR u.country = $2)
       AND u.interests IS NOT NULL
       AND jsonb_typeof(u.interests) = 'array'
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(u.interests) AS t(val)
         WHERE LOWER(TRIM(t.val)) = ANY($3::text[])
       )
       -- Umkreis (Play review „Suzkapu", 02.09.2026). Country alone meant a
       -- Viennese got pushed about a Feierabend-Bier in Bregenz, 600 km away.
       --
       -- FAIL-OPEN on every unknown, and the three OR arms say which:
       --   • the user never set a radius (NULL = unbegrenzt, today's behaviour
       --     and what every pre-existing account keeps),
       --   • the group has no pin, so there is no distance to measure,
       --   • the user's city never geocoded, so we don't know where they are.
       -- Muting someone because a background geocode failed months ago would
       -- be an invisible bug: no error, no log, the user just stops hearing
       -- from the app. Too far away is the only reason to skip.
       AND (
            u.notify_radius_km IS NULL
         OR $4::double precision IS NULL OR $5::double precision IS NULL
         OR u.lat IS NULL OR u.lng IS NULL
         OR ${distanceKmSql('u.lat', 'u.lng', '$4::double precision', '$5::double precision')}
            <= u.notify_radius_km
       )
     LIMIT 500`,
    [creatorId, countryCode, terms, group.lat ?? null, group.lng ?? null]
  );
  if (!matches.rows.length) return;

  const suppressed = matches.rows.filter(r => r.recently_pushed);

  // Suppressed → count towards today's digest (only while the user still has
  // monthly budget — utils/categoryPushBudget.js).
  if (suppressed.length) {
    await bumpPending(suppressed.map(r => r.id))
      .catch((err) => console.error('category push: pending bump failed:', err.message));
  }

  // Spend one unit of the monthly budget per user AND stamp the 24 h marker
  // BEFORE sending, in one atomic statement: two near-simultaneous creations
  // must not both count as "first of the day", nor both spend the last unit.
  let claimedIds = [];
  try {
    claimedIds = await claimImmediate(matches.rows.filter(r => !r.recently_pushed).map(r => r.id));
  } catch (err) {
    console.error('category push: budget claim failed:', err.message);
    return;
  }
  if (!claimedIds.length) return;
  const claimed = new Set(claimedIds);
  const immediate = matches.rows.filter(r => claimed.has(r.id));

  // One bulk send per locale bucket (identical text within a bucket).
  const buckets = new Map();
  for (const r of immediate) {
    const l = normalizeLocale(r.locale);
    if (!buckets.has(l)) buckets.set(l, []);
    buckets.get(l).push(r.id);
  }
  for (const [locale, ids] of buckets) {
    const { title, body } = categoryPushText(locale, group);
    sendPushToUsers(ids, title, body, `/group/${group.id}`);
  }
}

// Creating a group/club requires a profile photo (Tina 2026-08-03): JAMIE is
// about real people + activities, so an avatar-less creator reads as a bot.
// Enforced server-side here; the frontend also gates the create flow. Exported
// so clubController.createClub reuses the exact same rule.
export async function creatorHasAvatar(userId) {
  const { rows } = await db.query('SELECT avatar_url FROM users WHERE id = $1', [userId]);
  const url = rows[0]?.avatar_url;
  return typeof url === 'string' && url.trim().length > 0;
}

export const createGroup = async (req, res) => {
  const { name, description, type, category, categories, date, time, location, image_url, max_members, is_private, skill_level, chat_only_owner, target_age_min, target_age_max, is_recurring_weekly } = req.body;
  const userId = req.userId; // JWT auth (not session)
  const catList = normalizeCategories(categories, category);

  if (!userId) return res.status(401).json({ error: 'Nicht autorisiert' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name ist erforderlich' });
  // image_url renders to every viewer (feed, map, discover, push deep-links).
  // Unvalidated it accepted javascript:/data: URLs and was the one image field
  // with no check at all — see utils/safeUrl.js.
  {
    const bad = checkImageField(image_url);
    if (bad) return res.status(400).json({ error: bad });
  }
  // `type` came straight from the body while the INSERT below omits
  // approval_status — whose column default is 'approved'. So POST /api/groups
  // with type:"club" minted a FULLY APPROVED club: instantly live in the Clubs
  // tab, the feed and the map, and invisible in /admin/clubs/pending, because
  // that queue only lists pending rows. The human moderation queue was one
  // request-body field away from being optional (audit 2026-09-15, finding 1).
  //
  // Clubs belong to POST /clubs (which stamps 'pending' and mails the admins)
  // and club events to POST /clubs/:id/events. Every shipped client already
  // sends 'group' here, so this rejects nothing legitimate — and it closes the
  // type:'event' variant too, which produced parent-less orphan rows that no
  // club gate can judge.
  if (type && type !== 'group') {
    return res.status(400).json({ error: 'Ungültiger Typ' });
  }
  if (name.length > 100) return res.status(400).json({ error: 'Name darf maximal 100 Zeichen lang sein' });
  if (description && description.length > 2000) return res.status(400).json({ error: 'Beschreibung darf maximal 2.000 Zeichen lang sein' });
  if (location && location.length > 200) return res.status(400).json({ error: 'Ort darf maximal 200 Zeichen lang sein' });

  try {
    // Profile-photo gate (Tina 2026-08-03).
    if (!(await creatorHasAvatar(userId))) {
      return res.status(403).json({
        error: 'Bitte lade zuerst ein Profilbild hoch, um eine Gruppe zu erstellen.',
        requiresAvatar: true,
      });
    }

    // Per-user daily limit: max 10 groups/clubs created in 24 hours
    const dailyCount = await db.query(
      `SELECT COUNT(*) FROM groups WHERE owner_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [userId]
    );
    if (parseInt(dailyCount.rows[0].count) >= 10) {
      return res.status(429).json({ error: 'Du kannst maximal 10 Gruppen pro Tag erstellen.' });
    }

    // Free accounts: 2 plain groups per Vienna day (utils/dailyLimits.js;
    // Tina + Tobi 28.10.2026 started with one, Tobi 17.11.2026: two — the
    // refusal comes with the third on the same day). Pro and app admins skip
    // this and keep only the 10/24h spam cap above. Soft-deleted rows count
    // (create → delete → create must not refill the budget).
    const createLimit = freeDailyGroupCreates();
    if (createLimit > 0 && !(await limitExempt(db, userId, isUserPro))) {
      const day = await dailyCreateState(db, userId);
      if (day.used >= createLimit) {
        return res.status(403).json(dailyCreateLimitBody(createLimit, day.resetsAt));
      }
    }

    const textToCheck = [name, description].filter(Boolean).join('\n');
    const { safe, reason } = await checkTextSafety(textToCheck);
    if (!safe) {
      return res.status(422).json({ error: reason });
    }

    // Combine date + time if both provided
    let dateTime = date || null;
    if (date && time) {
      dateTime = `${date}T${time}`;
    }

    // Events must be in the future (clubs have no date, so skip check).
    // Two modes:
    //   - date-only payload ("2026-06-15"): "today or later" is OK because
    //     the exact time is coordinated later in the chat.
    //   - date+time payload ("2026-06-15T18:00"): must be a future timestamp.
    if (dateTime && (type === 'group' || !type)) {
      const eventDate = new Date(dateTime);
      if (isNaN(eventDate.getTime())) {
        return res.status(400).json({ error: 'Ungültiges Datum' });
      }
      const hasTime = typeof dateTime === 'string' && dateTime.includes('T');
      if (hasTime) {
        if (eventDate <= new Date()) {
          return res.status(400).json({ error: 'Das Event-Datum muss in der Zukunft liegen' });
        }
      } else {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const eventDay = new Date(eventDate);
        eventDay.setHours(0, 0, 0, 0);
        if (eventDay < today) {
          return res.status(400).json({ error: 'Das Event-Datum muss in der Zukunft liegen' });
        }
      }
    }

    // Validate max_members — GROUPS are 4-20 (Tobi 2026-07-30, was de-facto
    // 2-20 in the stepper and "3-10" in copy); clubs keep the wide 2-500 range.
    const parsedMax = parseInt(max_members, 10);
    if ((type || 'group') === 'group') {
      if (max_members !== undefined && (isNaN(parsedMax) || parsedMax < 4 || parsedMax > 20)) {
        return res.status(400).json({ error: 'Teilnehmerzahl muss zwischen 4 und 20 liegen' });
      }
    } else if (max_members !== undefined && (isNaN(parsedMax) || parsedMax < 2 || parsedMax > 500)) {
      return res.status(400).json({ error: 'Maximale Teilnehmerzahl muss zwischen 2 und 500 liegen' });
    }

    // Validate target age range: optional, but if either bound is set it must
    // be a sane integer 14-99, and min <= max. Frontend should enforce this too.
    const parseAge = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = parseInt(v, 10);
      return Number.isNaN(n) ? NaN : n;
    };
    const ageMin = parseAge(target_age_min);
    const ageMax = parseAge(target_age_max);
    if (Number.isNaN(ageMin) || Number.isNaN(ageMax)) {
      return res.status(400).json({ error: 'Ungültige Altersangabe' });
    }
    if ((ageMin !== null && (ageMin < 14 || ageMin > 99)) ||
        (ageMax !== null && (ageMax < 14 || ageMax > 99))) {
      return res.status(400).json({ error: 'Alter muss zwischen 14 und 99 liegen' });
    }
    if (ageMin !== null && ageMax !== null && ageMin > ageMax) {
      return res.status(400).json({ error: 'Mindestalter darf nicht größer als Maximalalter sein' });
    }

    // Region gate: resolve coords only inside the launch markets, and REJECT a
    // location that resolves OUTSIDE them. The frontend Places picker is already
    // restricted, but a crafted API call could otherwise create a group with an
    // out-of-region pin. Unresolvable location → created without a pin (unchanged).
    const geo = await resolveCreateLocation(location);
    if (!geo.ok) {
      return res.status(400).json({ error: 'Dieser Ort liegt außerhalb der verfügbaren Regionen (Österreich, Deutschland, Schweiz, Italien, Frankreich, Spanien).' });
    }
    const coords = geo.coords;

    // Weekly recurrence only applies to events (type='group'); silently ignored for clubs.
    const recurringWeekly = !!is_recurring_weekly && (type === 'group' || !type);

    // Group row + owner membership in ONE transaction (audit risk #10) —
    // shared core in services/entityLifecycle.js.
    const newGroup = await createEntityWithOwner(
      // approval_status is written EXPLICITLY, never left to the column
      // default — the default is what silently auto-approved clubs created
      // through this endpoint. Plain groups have no approval flow.
      `INSERT INTO groups (name, description, type, category, categories, date, location, image_url, max_members, is_private, skill_level, owner_id, lat, lng, chat_only_owner, target_age_min, target_age_max, is_recurring_weekly, approval_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'approved')
       RETURNING *`,
      [name, description, type || 'group', (catList[0] || category), (catList.length ? catList : null), dateTime, location, image_url, max_members || 10, is_private || false, skill_level, userId, coords?.lat ?? null, coords?.lng ?? null, chat_only_owner || false, ageMin, ageMax, recurringWeekly],
      userId
    );

    // Pioneer check (fire-and-forget — must not block the response)
    if (coords?.lat && coords?.lng) {
      checkAndAwardPioneer(userId, newGroup.id, coords.lat, coords.lng).catch(() => {});
    }

    // Interest-match push: "bist du dabei?" to same-country users who favor
    // one of the group's categories (fire-and-forget, groups only — clubs
    // have their own follower semantics).
    if ((type || 'group') === 'group') {
      const groupCountry = coords?.countryCode ? coords.countryCode.toUpperCase() : null;
      notifyCategoryMatches(newGroup, catList, groupCountry, userId).catch(() => {});
      // Friend feed: "X hat 'Y' erstellt – bist du dabei?" to the creator's
      // accepted friends. The helper re-checks visibility (public only) and
      // applies the per-day cap.
      notifyFriendsOfActivity({ actorId: userId, groupId: newGroup.id, kind: 'created' }).catch(() => {});
    }

    // Welcome system message (fire-and-forget, no live broadcast — nobody is
    // in the chat yet anyway).
    const welcomeText = (type || 'group') === 'club'
      ? SYSTEM_TEXTS.welcomeClub(newGroup.name)
      : SYSTEM_TEXTS.welcomeGroup(newGroup.name);
    postSystemMessage(newGroup.id, welcomeText).catch(() => {});

    invalidatePrefix('groups:');
    invalidatePrefix('map:');
    res.status(201).json(newGroup);
  } catch (err) {
    console.error('Error creating group:', err);
    res.status(500).json({ error: 'Gruppe konnte nicht erstellt werden' });
  }
};

// ==========================================
// GET ALL GROUPS (with filters)
// ==========================================
export const getGroups = async (req, res) => {
  try {
    const { type, search, category, location, upcoming, limit, offset, include_club_events } = req.query;

    if (search && search.length > 100) return res.status(400).json({ error: 'Suchbegriff zu lang' });

    // Gruppen-Feed: club EVENTS belong in the groups list too, but ONLY those of
    // PUBLIC clubs (Tobi 2026-09-04 — "nur events von öffentlichen clubs bei
    // gruppen"). This is deliberately stricter than the standalone /events page,
    // which shows every club's events including private ones (Robert 2026-06-17).
    // Opt-in flag rather than a change to `type=group` so the other callers of
    // this route (groups.getAll, tests) keep their exact result set. Only widens
    // a groups request — asking for clubs with this flag stays a clubs request.
    const includeClubEvents = include_club_events === 'true' && (!type || type === 'group');

    // #1 Pro gate: non-Pro, non-admin callers see only 3 member previews per
    // group; Pro users AND admins see up to 4. The frontend blurs just the 4th
    // (bottom-right) tile as the "unlock with Pro" gate for the gated audience.
    //
    // Pro flag + caller age + admin flag in ONE round trip (was two: a separate
    // isUserPro subscriptions SELECT + a users SELECT, both before the cache
    // check). EXISTS predicate mirrors isUserPro exactly. Users without DOB are
    // included in everything (friendly default, Tina).
    let callerAge = null;
    let callerIsAdmin = false;
    let callerIsPro = false;
    let callerLocation = null;
    let callerCountry = null;
    // Drives the background resolve below. Every user who signed up before the
    // Umkreis feature HAS a country but no coordinates, so a trigger that only
    // looked at the country would never backfill a single existing account.
    let callerHasCoords = false;
    if (req.userId) {
      try {
        const r = await db.query(
          `SELECT EXTRACT(YEAR FROM AGE(date_of_birth))::int AS age,
                  is_admin, location, country, lat, lng,
                  EXISTS(
                    SELECT 1 FROM subscriptions s
                    WHERE s.user_id = users.id
                      AND (s.status = 'active' OR s.status = 'canceling' OR s.status = 'trialing')
                      AND s.current_period_end > NOW()
                  ) AS is_pro
           FROM users WHERE id = $1`,
          [req.userId]
        );
        callerAge = r.rows[0]?.age ?? null;
        callerIsAdmin = !!r.rows[0]?.is_admin;
        callerIsPro = !!r.rows[0]?.is_pro;
        callerLocation = r.rows[0]?.location ?? null;
        callerCountry = r.rows[0]?.country ?? null;
        callerHasCoords = r.rows[0]?.lat != null && r.rows[0]?.lng != null;
      } catch (err) {
        // subscriptions table not bootstrapped yet → no Pro; still need age/admin
        if (err.code === '42P01') {
          const r = await db.query(
            'SELECT EXTRACT(YEAR FROM AGE(date_of_birth))::int AS age, is_admin, location FROM users WHERE id = $1',
            [req.userId]
          );
          callerAge = r.rows[0]?.age ?? null;
          callerIsAdmin = !!r.rows[0]?.is_admin;
          callerLocation = r.rows[0]?.location ?? null;
        } else {
          throw err;
        }
      }
    }

    // Same-country group filter: a logged-in user sees only groups in their own
    // launch-market country. The country is geocoded from the profile city ONCE
    // and cached in users.country; thereafter it's a plain column read. Guests
    // and users without a resolvable location fall through to "see everything".
    //
    // MUST be the market-restricted lookup (countrycodes=at,de,ch,it), not the
    // global one: Nominatim's global top hit for ambiguous Austrian town names
    // (Haag, Neumarkt, Gmünd, …) is often the bigger German namesake — the user
    // then got country='DE' PERSISTED and their feed silently collapsed to the
    // DE box + coordinate-less groups ("sieht nur noch 1 Gruppe", Tina
    // 2026-08-02). Out-of-market cities now resolve to null → country stays
    // NULL → the user sees everything, same as before.
    // NEVER awaited (audit 2026-08-10): this branch fires on the FIRST feed
    // load of every new user, so awaiting put a rate-limited third party
    // (Nominatim: 1 req/s policy, 5s timeout) into the critical path of
    // exactly the first-impression request — a signup wave would stall or get
    // the egress IP banned. Resolve in the background; THIS request serves
    // the unfiltered feed (the documented fallback for unresolved locations),
    // the next one reads the persisted users.country.
    // Fires while EITHER the country or the coordinates are missing. The
    // coordinate half is what backfills every account that existed before the
    // Umkreis feature: those rows all have a country already, so the old
    // `!callerCountry` condition would never have run for them again and their
    // notification radius could never take effect. One lookup fills both.
    if (req.userId && callerLocation && (!callerCountry || !callerHasCoords)) {
      resolveCountryInBackground(req.userId, callerLocation);
    }
    const regionBox = (callerCountry && COUNTRY_BOUNDS[callerCountry]) || null;

    // Member previews: ALWAYS return 4 to fill the card's 2×2 grid. The old
    // Pro gate (3 for non-Pro, 4 for Pro/admin) made an 11-member group render
    // as "3 members" on the card, and gated a Pro upsell while payments are OFF
    // (Thomas 2026-08-27). The frontend hides the Pro lock via purchasesEnabled()
    // and shows a "+N" counter for big groups. Re-introduce a preview cap here
    // only if Pro monetization returns. (callerIsPro/callerIsAdmin still feed the
    // cache key below, so keep them.)
    const previewLimit = 4;

    // Cache only filter combinations that don't involve free-text search or location
    // (those are low-frequency, high-variability and not worth the memory).
    // Pro flag + admin flag + caller age are part of the key so users with
    // different visibility never share a cache row.
    // Clamped BEFORE the key (finding 2): it used the RAW query strings, which
    // are only clamped further down — so `?limit=100`, `?limit=100x`,
    // `?limit=1e2` and `?limit=100%20` were four distinct 30-second entries
    // holding the identical 100-row payload, and a single authenticated client
    // could park hundreds of megabytes inside its rate-limit window.
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 100);
    const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

    const cacheKey = !search && !location
      ? `groups:${type || ''}:${category || ''}:${upcoming || ''}:${safeLimit}:${safeOffset}:p${callerIsPro ? 1 : 0}:adm${callerIsAdmin ? 1 : 0}:a${callerAge ?? 'x'}:c${callerCountry ?? 'x'}:ev${includeClubEvents ? 1 : 0}`
      : null;
    if (cacheKey) {
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);
    }

    // ── Filter predicate ────────────────────────────────────────────────────
    // Built ONCE and used by the paging CTE below. Everything here is a plain
    // column test on `groups`, so it can be evaluated before the expensive
    // per-row projections.
    const params = [];
    let paramIndex = 1;
    let where = `g.is_active = TRUE AND g.deleted_at IS NULL AND g.type IN ('group', 'club'${includeClubEvents ? ", 'event'" : ''})`;

    // Public-club gate for the events let in above. Checked against the LIVE
    // parent club, not the event's own inherited is_private: createClubEvent
    // copies the club's flag at creation time, so a club that later flips to
    // private would keep leaking its old events into the public feed. The club
    // must also still be approved and alive — deleteClub soft-deletes only the
    // club row, leaving its events is_active, so without this an orphaned
    // event would outlive its club here.
    if (includeClubEvents) {
      // Extracted to utils/clubGate.js 2026-09-15 — the same predicate now also
      // guards the Discover feed and the map, which were both missing it.
      // Keyed on parent_club_id rather than type='event': a row with a parent
      // club must be gated whatever its type column says.
      where += ` AND ${parentClubGateSql('g', { requirePublic: true })}`;
    }

    // Clubs awaiting moderation must NOT surface in the public feed — getClubs
    // and getMapPins already gate on approval_status, but getGroups (a public
    // route that returns clubs too) did not, so a pending club's name/image was
    // visible to everyone, bypassing the human-approval queue. Groups have no
    // approval flow. Admins see everything (the flag is in the cache key, so
    // this stays cache-safe); a club owner still sees their own pending club in
    // "Meine Clubs" (getClubs), just not in this public discovery feed.
    if (!callerIsAdmin) {
      where += ` AND (g.type <> 'club' OR g.approval_status = 'approved')`;
    }

    // Apply target-age hard filter. NULL caller age = pass everything; otherwise
    // exclude groups whose [min,max] range doesn't contain the caller.
    if (callerAge !== null) {
      where += ` AND (g.target_age_min IS NULL OR g.target_age_min <= $${paramIndex})
                 AND (g.target_age_max IS NULL OR g.target_age_max >= $${paramIndex})`;
      params.push(callerAge);
      paramIndex++;
    }

    // Same-country box filter (see COUNTRY_BOUNDS). Groups without coordinates are
    // kept (can't place them — don't over-hide). Only applied for known markets.
    if (regionBox) {
      const boxClauses = regionBox.map((b) => {
        const clause = `(g.lat BETWEEN $${paramIndex} AND $${paramIndex + 1}
                         AND g.lng BETWEEN $${paramIndex + 2} AND $${paramIndex + 3})`;
        params.push(b.latMin, b.latMax, b.lngMin, b.lngMax);
        paramIndex += 4;
        return clause;
      });
      where += ` AND (g.lat IS NULL OR ${boxClauses.join(' OR ')})`;
    }

    if (type) {
      // The Gruppen feed asks for type=group but wants public-club events in the
      // same list, so the filter widens instead of pinning the single type.
      where += includeClubEvents
        ? ` AND (g.type = $${paramIndex++} OR g.type = 'event')`
        : ` AND g.type = $${paramIndex++}`;
      params.push(type);
    }
    if (search) {
      where += ` AND (g.name ILIKE $${paramIndex} OR g.description ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }
    if (category) {
      // OR-match across the multi-category array, falling back to the primary.
      where += ` AND (g.category ILIKE $${paramIndex} OR $${paramIndex} = ANY(g.categories))`;
      params.push(category);
      paramIndex++;
    }
    if (location) {
      where += ` AND g.location ILIKE $${paramIndex++}`;
      params.push(`%${location}%`);
    }
    if (upcoming === 'true') {
      // Compare by DAY (CURRENT_DATE), not the exact moment. Date-only events
      // ("time coordinated in chat") store at midnight, so `>= CURRENT_TIMESTAMP`
      // dropped an event happening later TODAY from the feed at 00:01 — a freed
      // spot on a today event became un-joinable (Lea's picnic). Mirrors the
      // club-event feed. Weekly recurring events never go "past".
      //
      // `g.date IS NULL` must be spelled out: date is nullable (createGroup only
      // validates it `if (dateTime)`), and NULL >= CURRENT_DATE evaluates to NULL,
      // not TRUE — so an undated group was silently dropped from the Groups tab
      // FOREVER while still showing on the map, which applies the NULL-safe form
      // (mapController: `g.date IS NULL OR g.date >= CURRENT_DATE`). An undated
      // group is ongoing, not past. Reported by Tina 2026-07-28 ("Komisch mir wird
      // eine Gruppe in der Map angezeigt, die mir aber bei den Gruppen nicht").
      where += ` AND (g.date IS NULL OR g.date >= CURRENT_DATE OR g.is_recurring_weekly = TRUE)`;
    }

    params.push(safeLimit);
    const limitParam = paramIndex++;
    let offsetClause = '';
    if (safeOffset > 0) {
      params.push(safeOffset);
      offsetClause = ` OFFSET $${paramIndex++}`;
    }

    // ── Page FIRST, decorate SECOND ─────────────────────────────────────────
    // The sort keys (is_boosted, is_full) are computed expressions, so Postgres
    // cannot use an index to satisfy the ORDER BY and stop early — it must
    // materialise every matching row before applying LIMIT. When the expensive
    // projections (member_previews, the age-range LATERAL, like_count) live in
    // that same SELECT, they run for EVERY matching group and ~98% of the work
    // is then discarded by the LIMIT.
    //
    // Measured at 6 000 groups / 120 000 memberships: the old single-statement
    // form took ~450 ms and 309 897 shared buffer hits per request, of which the
    // age-range LATERAL alone was 97% (95 672 users_pkey lookups). Splitting it
    // so only the paged rows get decorated: ~23 ms and 8 834 buffers — 19x
    // faster, 35x less I/O, identical columns. The gap widens linearly with the
    // total group count, so this is what keeps the feed flat as JAMIE grows.
    //
    // `g.id DESC` is a deliberate addition to the sort: created_at alone is not
    // unique, and without a stable tie-breaker LIMIT/OFFSET paging can repeat or
    // skip a row across page boundaries.
    const query = `
      WITH candidates AS (
        SELECT g.id,
               CASE WHEN g.members_count >= g.max_members THEN 1 ELSE 0 END AS is_full,
               EXISTS (
                 SELECT 1 FROM boosts b
                 WHERE b.target_id = g.id AND b.target_type = g.type
                   AND b.boosted_until > NOW()
               ) AS is_boosted,
               ${NEXT_AT_SQL} AS next_at,
               g.created_at
        FROM groups g
        WHERE ${where}
      ),
      page AS (
        SELECT c.id, c.is_full, c.is_boosted, c.created_at, c.next_at,
               CASE WHEN ${IS_IMMINENT_SQL('c.next_at')} THEN 1 ELSE 0 END AS is_imminent
        FROM candidates c
        -- A boost is bought placement and keeps the very top of the feed;
        -- everything below it now leads with what happens today or tomorrow,
        -- soonest first. Outside that bucket the established newest-first
        -- browse order is untouched. (Flip the first two terms if imminence
        -- should ever outrank a paid boost.)
        -- is_full keeps its original position relative to created_at, so the
        -- "don't lead with something nobody can join" rule still holds INSIDE
        -- the pinned block too. Within a bucket, imminent groups then sort
        -- soonest-first; everything else keeps newest-first browse order.
        ORDER BY c.is_boosted DESC,
                 (CASE WHEN ${IS_IMMINENT_SQL('c.next_at')} THEN 1 ELSE 0 END) DESC,
                 c.is_full ASC,
                 (CASE WHEN ${IS_IMMINENT_SQL('c.next_at')} THEN c.next_at END) ASC NULLS LAST,
                 c.created_at DESC, c.id DESC
        LIMIT $${limitParam}${offsetClause}
      )
      SELECT g.*, u.name as owner_name, u.avatar_url as owner_avatar,
             EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS owner_age,
             page.is_full,
             (
               SELECT COALESCE(json_agg(sub), '[]'::json)
               FROM (
                 SELECT u2.id, u2.name, u2.avatar_url,
                        EXTRACT(YEAR FROM AGE(u2.date_of_birth))::int AS age
                 FROM group_members gm
                 JOIN users u2 ON gm.user_id = u2.id
                 WHERE gm.group_id = g.id
                 -- Creator first, then join order (Tina/Tobi 08.11.2026) —
                 -- the same rule in every member list and preview.
                 ORDER BY CASE WHEN gm.role = 'owner' THEN 0 ELSE 1 END, gm.joined_at ASC
                 LIMIT ${previewLimit}
               ) sub
             ) AS member_previews,
             ages.age_min,
             ages.age_max,
             page.is_boosted,
             -- Surfaced so the Gruppen feed can split the list into a
             -- "Heute & Morgen" block and the rest WITHOUT re-deriving the
             -- rule in JS — one definition, no chance of the header and the
             -- server order disagreeing (Home.jsx).
             page.is_imminent,
             (SELECT COUNT(*) FROM event_likes el WHERE el.group_id = g.id)::int AS like_count,
             -- „☆ Partner“ (Tina 16.11.2026): an official club's own event
             -- (utils/clubGate.js partnerSql). Here in the decoration, so it
             -- costs one PK lookup per row of the page, never per candidate.
             ${partnerSql('g')} AS is_partner
      FROM page
      JOIN groups g ON g.id = page.id
      LEFT JOIN users u ON g.owner_id = u.id
      LEFT JOIN LATERAL (
        SELECT MIN(EXTRACT(YEAR FROM AGE(uu.date_of_birth))::int) AS age_min,
               MAX(EXTRACT(YEAR FROM AGE(uu.date_of_birth))::int) AS age_max
        FROM group_members gmx
        JOIN users uu ON gmx.user_id = uu.id
        WHERE gmx.group_id = g.id AND uu.date_of_birth IS NOT NULL
      ) ages ON TRUE
      -- Re-stated: the JOIN above does not preserve the CTE's ordering.
      ORDER BY page.is_boosted DESC, page.is_imminent DESC, page.is_full ASC,
               (CASE WHEN page.is_imminent = 1 THEN page.next_at END) ASC NULLS LAST,
               g.created_at DESC, g.id DESC
    `;

    const result = await db.query(query, params);
    if (cacheKey) setCached(cacheKey, result.rows, GROUPS_TTL);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching groups:', err);
    res.status(500).json({ error: 'Gruppen konnten nicht geladen werden' });
  }
};

// ==========================================
// HALL OF FAME (Explore)
// ==========================================
// GET /api/groups/hall-of-fame?limit=&offset=[&photos_only=1]
//
// The Explore wall used to be built client-side by fetching the 50 NEWEST
// groups and then filtering for PAST ones — an intersection that shrinks as
// creation rate rises (audit 2026-09-15, finding 22). Today the 50 newest span
// weeks so a few past events survive; at 10-50x volume they span hours and are
// all future-dated, so the wall would be permanently empty. Worse, the
// 15-minute cron pushes "Teile deinen JAMIE Moment" to owners of photoless
// past events and lands them on /explore — where the upload card lives. If
// their event is outside that newest-50 window, the push is a guaranteed dead
// end and the moment-upload feature becomes unreachable.
//
// So: ask the database the question the page actually asks.
//
// photos_only=1 (Memories, Tina 22.10.2026): the new Explore shows only cards
// with a picture; its uploads moved to their own page („Warst du dabei..“,
// GET /groups/hall-of-fame/prompts). Without the param the wall is exactly
// what it was — old bundles (iOS 1.4.1) have no such page, their own card IS
// the upload entry point, and the cron push still lands them on it.
export const getHallOfFame = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 60);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const callerId = req.userId || 0;
    const photosOnly = req.query.photos_only === '1';

    // Shared by both shapes below.
    const baseWhere = HOF_WALL_WHERE;
    // The caller's OWN past events, photo or not: for old bundles this card is
    // the only place a moment can be uploaded, and the push that sends owners
    // here must always find something to act on. Covers the two cases the
    // imminent-first feed ordering does not — a late-evening event pushed
    // after midnight, and a full event. Default mode only (see photos_only).
    const ownerOwn = '($1::int > 0 AND g.owner_id = $1::int)';
    const order = photosOnly
      ? `ORDER BY g.date DESC, g.id DESC
        LIMIT $2 OFFSET $3`
      : `ORDER BY (g.owner_id = $1::int AND g.moment_photo_url IS NULL) DESC,
                 g.date DESC, g.id DESC
        LIMIT $2 OFFSET $3`;
    // A card makes the wall with a picture — moment, cover or (below) a
    // participant photo — or, without photos_only, as one of the caller's
    // upload entry points.
    const anyOf = (arms) => arms.filter(Boolean).join('\n            OR ');

    // Participant photos (Lea, 18.10.2026): every participant may add photos
    // to the card, not only the owner's one moment. A card with participant
    // photos shows up even without a moment or image, and (default mode) a
    // participant sees their own photoless events of the last 30 days —
    // otherwise an old bundle could never add the FIRST photo to one. The card
    // itself is HOF_CARD_SELECT, shared with the friends feed.
    const runWall = () => db.query(
      `/* hall-of-fame:wall */
       WITH mine AS ${participatedIdsSql('$1')}
       ${HOF_CARD_SELECT}
        WHERE ${baseWhere}
          AND (
            ${anyOf([
              'g.moment_photo_url IS NOT NULL',
              'g.image_url IS NOT NULL',
              !photosOnly && ownerOwn,
              'EXISTS (SELECT 1 FROM event_photos ep WHERE ep.group_id = g.id)',
              !photosOnly && "($1::int > 0 AND g.date > NOW() - INTERVAL '30 days' AND g.id IN (SELECT group_id FROM mine))",
            ])}
          )
        ${order}`,
      [callerId, limit, offset]
    );
    // Boot window (event_photos / hall_of_fame_entries not created yet): the
    // wall as it was, without participant photos.
    const runLegacy = () => db.query(
      `SELECT g.id, g.name, g.category, g.date, g.location, g.image_url,
              g.moment_photo_url, g.owner_id, g.members_count, g.type,
              u.name AS owner_name, u.avatar_url AS owner_avatar,
              (SELECT COUNT(*) FROM event_likes el WHERE el.group_id = g.id)::int AS like_count
         FROM groups g
         LEFT JOIN users u ON u.id = g.owner_id
        WHERE ${baseWhere}
          AND (
            ${anyOf([
              'g.moment_photo_url IS NOT NULL',
              'g.image_url IS NOT NULL',
              !photosOnly && ownerOwn,
            ])}
          )
        ${order}`,
      [callerId, limit, offset]
    );

    let rows;
    try {
      rows = (await runWall()).rows.map(withCanAddPhoto);
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
      rows = (await runLegacy()).rows;
    }
    res.json(rows);
  } catch (err) {
    console.error('Error fetching hall of fame:', err);
    res.status(500).json({ error: 'Hall of Fame konnte nicht geladen werden' });
  }
};

// ==========================================
// GET SINGLE GROUP BY ID
// ==========================================
export const getGroupById = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(
      `SELECT g.*, u.name as owner_name, u.avatar_url as owner_avatar,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS owner_age,
              (
                SELECT MIN(EXTRACT(YEAR FROM AGE(u2.date_of_birth))::int)
                FROM group_members gm
                JOIN users u2 ON gm.user_id = u2.id
                WHERE gm.group_id = g.id AND u2.date_of_birth IS NOT NULL
              ) AS age_min,
              (
                SELECT MAX(EXTRACT(YEAR FROM AGE(u3.date_of_birth))::int)
                FROM group_members gm2
                JOIN users u3 ON gm2.user_id = u3.id
                WHERE gm2.group_id = g.id AND u3.date_of_birth IS NOT NULL
              ) AS age_max,
              -- „☆ Partner“ (Tina 16.11.2026, utils/clubGate.js). In the main
              -- SELECT, not the logged-in block below: guests and share links
              -- see the partner look too.
              ${partnerSql('g')} AS is_partner,
              -- The chat header of a club event without its own picture shows
              -- its club's (UI-Paket 30.11.2026) — the rule of getUserGroups.
              pc.image_url AS parent_club_image
       FROM groups g
       LEFT JOIN users u ON g.owner_id = u.id
       LEFT JOIN groups pc ON pc.id = g.parent_club_id
                          AND pc.deleted_at IS NULL AND pc.is_active = TRUE
       WHERE g.id = $1 AND g.deleted_at IS NULL`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    }

    const group = result.rows[0];

    // The deal an admin hung on this event (P4 v1, Tina 16.11.2026) — for
    // everyone, like is_partner; null while none is visible
    // (dealController DEAL_VISIBLE_SQL). Clubs carry no deal of their own.
    if (group.type === 'event' || group.type === 'group') {
      group.deal = (await getDealsForEvents([group.id])).get(group.id) || null;
    }

    // Check if current user is member/favorite/pending (if authenticated)
    if (req.userId) {
      const [memberCheck, favCheck, requestCheck, waitlistCheck] = await Promise.all([
        db.query('SELECT role, notifications_muted FROM group_members WHERE group_id = $1 AND user_id = $2', [id, req.userId]),
        db.query('SELECT 1 FROM group_favorites WHERE group_id = $1 AND user_id = $2', [id, req.userId]),
        db.query(
          `SELECT status, rejected_count FROM group_join_requests
            WHERE group_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT 1`,
          [id, req.userId]
        ),
        db.query(
          `SELECT status, position FROM group_waitlist WHERE group_id = $1 AND user_id = $2`,
          [id, req.userId]
        ),
      ]);
      group.is_member = memberCheck.rows.length > 0;
      // Deliberately NOT a 404 (finding 24): members must keep reaching the
      // chat and the history a soft-delete exists to preserve. Instead the page
      // is told the club is gone, so it can hide the join button and say so —
      // joinGroup would refuse with CLUB_GONE anyway, and a button that always
      // errors is worse than no button.
      if (group.type === 'event' && group.parent_club_id) {
        const live = await db.query(
          `SELECT c.is_private FROM groups c
            WHERE c.id = $1 AND c.is_active = TRUE AND c.deleted_at IS NULL
              AND c.approval_status = 'approved' LIMIT 1`,
          [group.parent_club_id]
        );
        group.parent_club_gone = live.rowCount === 0;
        // Edit page: only a PUBLIC club's event gets its own privacy toggle
        // (Tina 30.09.2026) — a private club's events are private by rule.
        group.parent_club_private = live.rows[0]?.is_private ?? null;
      }
      // Per-group push mute state for the chat-header bell (null for non-members).
      group.is_muted = memberCheck.rows[0] ? !!memberCheck.rows[0].notifications_muted : false;
      // Co-manager (clubs): owner OR a member promoted to role='admin'. Lets the
      // edit page + manage UI grant access to managers, not just the owner.
      group.my_role = memberCheck.rows[0]?.role || null;
      group.is_manager = Number(group.owner_id) === Number(req.userId) || memberCheck.rows[0]?.role === 'admin';
      // Club events: the parent club's owner / co-managers may also manage the
      // event (edit time, photo, …), not only the member who created it — so the
      // edit gear shows for them on the event page too.
      if (!group.is_manager && group.type === 'event' && group.parent_club_id) {
        const clubMgr = await db.query(
          `SELECT 1 FROM groups c
             LEFT JOIN group_members gm ON gm.group_id = c.id AND gm.user_id = $2
           WHERE c.id = $1 AND (c.owner_id = $2 OR gm.role = 'admin') LIMIT 1`,
          [group.parent_club_id, req.userId]
        );
        if (clubMgr.rowCount > 0) group.is_manager = true;
      }
      group.is_favorite = favCheck.rows.length > 0;
      group.join_request_status = requestCheck.rows[0]?.status || null;
      // Budget spent -> the request button must render its blocked state
      // instead of a CTA that would only 403 (see utils/joinAttempts.js).
      //
      // Scoped with the SAME predicate as the gate in joinGroup, not just on
      // the counter. The gate only applies to a private, non-club-event entity,
      // so an owner flipping the group PUBLIC deliberately lifts the budget —
      // and a flag computed from the counter alone would keep rendering a
      // disabled button on a group anyone may now join, with nothing able to
      // clear it (the client only ever turns this flag ON).
      // Tells the page whether "Beitreten" sends a request (private group, or a
      // private event in a public club) or joins directly.
      group.joins_by_request = await usesJoinRequest(group);
      group.join_request_blocked = group.joins_by_request
        && joinAttemptsExhausted(requestCheck.rows[0]);
      group.waitlist_status = waitlistCheck.rows[0]?.status || null;
      group.waitlist_position = waitlistCheck.rows[0]?.position || null;
      // Manager only: how many join requests are pending — powers the
      // "Anfragen (N)" entry on the group page → the review-all overview
      // (2026-09-07). Gated to a manager so a non-member can't probe a private
      // group's request volume. 0 for entities without requests (events).
      if (group.is_manager) {
        const pend = await db.query(
          `SELECT COUNT(*)::int AS c FROM group_join_requests
           WHERE group_id = $1 AND status = 'pending'`,
          [id]
        );
        group.pending_request_count = pend.rows[0]?.c || 0;
      }
      // Owner of a meetup only: is their answer to „Wer war dabei?“ already
      // on record (the event_reviews sentinel)? submitReview then refuses any
      // second one with 409 — „Hat nicht stattgefunden“ too, its branch runs
      // after that check — so the event page must not offer that pill to an
      // owner who has answered (review 16.11.2026).
      if (group.type === 'group' && Number(group.owner_id) === Number(req.userId)) {
        const reviewed = await db.query(
          'SELECT 1 FROM event_reviews WHERE group_id = $1 AND reviewer_id = $2 LIMIT 1',
          [id, req.userId]
        );
        group.has_reviewed = reviewed.rows.length > 0;
        // How many took part, counted exactly as „Wer war dabei?“ decides
        // whether it is asked (participantsAtEventSql, ≤ REVIEW_MAX_PARTICIPANTS):
        // also whoever left after the day began. The pill decided on
        // members_count — 9 at the event, 2 left afterwards made 7: no pill,
        // and the popup's 9 meant no popup either (review 16.11.2026).
        const counted = await db.query(
          `SELECT ${participantsAtEventSql('g')}::int AS n FROM groups g WHERE g.id = $1`,
          [id]
        );
        group.review_participants = counted.rows[0]?.n ?? null;
      }
    }

    res.json(group);
  } catch (err) {
    console.error('Error fetching group:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// UPDATE GROUP (owner only)
// ==========================================
export const updateGroup = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, category, categories, date, location, image_url, max_members, is_private, skill_level, chat_only_owner, target_age_min, target_age_max, is_recurring_weekly, moment_photo_url } = req.body;
    // Multi-category: catList = full set; category column = primary. Empty
    // (neither sent) → null params → COALESCE keeps existing values.
    const catList = normalizeCategories(categories, category);

    if (name !== undefined && name.length > 100) return res.status(400).json({ error: 'Name darf maximal 100 Zeichen lang sein' });
    for (const [val, label] of [[image_url, 'Bild-URL'], [moment_photo_url, 'Foto-URL']]) {
      const bad = checkImageField(val, label);
      if (bad) return res.status(400).json({ error: bad });
    }
    if (description !== undefined && description.length > 2000) return res.status(400).json({ error: 'Beschreibung darf maximal 2.000 Zeichen lang sein' });
    if (location !== undefined && location.length > 200) return res.status(400).json({ error: 'Ort darf maximal 200 Zeichen lang sein' });

    // Same age-range validation as createGroup; null clears the bound.
    const parseAgeUpdate = (v) => {
      if (v === undefined) return undefined;
      if (v === null || v === '') return null;
      const n = parseInt(v, 10);
      return Number.isNaN(n) ? NaN : n;
    };
    const ageMinU = parseAgeUpdate(target_age_min);
    const ageMaxU = parseAgeUpdate(target_age_max);
    if (Number.isNaN(ageMinU) || Number.isNaN(ageMaxU)) {
      return res.status(400).json({ error: 'Ungültige Altersangabe' });
    }
    if ((typeof ageMinU === 'number' && (ageMinU < 14 || ageMinU > 99)) ||
        (typeof ageMaxU === 'number' && (ageMaxU < 14 || ageMaxU > 99))) {
      return res.status(400).json({ error: 'Alter muss zwischen 14 und 99 liegen' });
    }
    if (typeof ageMinU === 'number' && typeof ageMaxU === 'number' && ageMinU > ageMaxU) {
      return res.status(400).json({ error: 'Mindestalter darf nicht größer als Maximalalter sein' });
    }

    // Verify ownership (type also feeds the 4-20 group-size rule below).
    // date/location/max_members/name come along for the Batch-2 edit-notify +
    // waitlist-promote diff after the write.
    const group = await db.query('SELECT owner_id, type, date, location, max_members, name FROM groups WHERE id = $1', [id]);
    if (group.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(group.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });

    const textToCheck = [name, description].filter(Boolean).join('\n');
    if (textToCheck) {
      const { safe, reason } = await checkTextSafety(textToCheck);
      if (!safe) {
        return res.status(422).json({ error: reason });
      }
    }

    // Re-sending the date the group ALREADY has is no reschedule — GroupEdit
    // always sends the stored date. Such a payload neither trips the future
    // check below nor overwrites the stored value: every unrelated edit of a
    // past group (cover photo, description) used to fail with "muss in der
    // Zukunft liegen", owners got past it by moving the date or ticking
    // „wöchentlich“, and that took the meetup out of every attendee's
    // Abzeichen count. Keeping the stored value also keeps a legacy group's
    // time (the date-only form would reset it to 00:00 and push „Neuer
    // Termin“). Server-side, so the iOS bundles in the field are covered too.
    const sameStoredDate = isSameStoredDate(date, group.rows[0].date);

    // Validate future date on update (groups only, clubs have no date).
    // Skip the future check when the (incoming or stored) event is weekly
    // recurring — past start dates are normal for recurring series. Date-only
    // payloads also pass when the date is today (time is set in chat).
    if (date !== undefined && date !== null && !sameStoredDate) {
      const eventDate = new Date(date);
      if (isNaN(eventDate.getTime())) {
        return res.status(400).json({ error: 'Ungültiges Datum' });
      }
      let recurringForCheck = !!is_recurring_weekly;
      if (is_recurring_weekly === undefined) {
        const cur = await db.query('SELECT is_recurring_weekly FROM groups WHERE id = $1', [id]);
        recurringForCheck = !!cur.rows[0]?.is_recurring_weekly;
      }
      if (!recurringForCheck) {
        const hasTime = typeof date === 'string' && date.includes('T');
        if (hasTime) {
          if (eventDate <= new Date()) {
            return res.status(400).json({ error: 'Das Event-Datum muss in der Zukunft liegen' });
          }
        } else {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const eventDay = new Date(eventDate);
          eventDay.setHours(0, 0, 0, 0);
          if (eventDay < today) {
            return res.status(400).json({ error: 'Das Event-Datum muss in der Zukunft liegen' });
          }
        }
      }
    }

    // Validate max_members is not set below current member count.
    // Groups: 4-20 (mirror of create); clubs/events keep 2-500. A legacy group
    // that already grew PAST 20 (the old edit cap was 100) may keep or shrink
    // toward its current size — a hard 20 would make every edit unsaveable for
    // its owner (frontend always sends max_members).
    if (max_members !== undefined) {
      const parsedMax = parseInt(max_members, 10);
      const countRes = await db.query('SELECT COUNT(*) AS cnt FROM group_members WHERE group_id = $1', [id]);
      const currentCount = parseInt(countRes.rows[0]?.cnt ?? 0, 10);
      if (group.rows[0].type === 'group') {
        const upper = Math.max(20, currentCount);
        if (isNaN(parsedMax) || parsedMax < 4 || parsedMax > upper) {
          return res.status(400).json({ error: `Teilnehmerzahl muss zwischen 4 und ${upper} liegen` });
        }
      } else if (isNaN(parsedMax) || parsedMax < 2 || parsedMax > 500) {
        return res.status(400).json({ error: 'Maximale Teilnehmerzahl muss zwischen 2 und 500 liegen' });
      }
      if (parsedMax < currentCount) {
        return res.status(400).json({ error: `Gruppe hat bereits ${currentCount} Mitglieder. Maximale Teilnehmerzahl darf nicht darunter liegen.` });
      }
    }

    // Re-geocode if location is being updated
    let latUpdate = null;
    let lngUpdate = null;
    if (location !== undefined) {
      // Region gate — see createGroup: reject out-of-region, no pin if unresolvable.
      const geo = await resolveCreateLocation(location);
      if (!geo.ok) {
        return res.status(400).json({ error: 'Dieser Ort liegt außerhalb der verfügbaren Regionen (Österreich, Deutschland, Schweiz, Italien, Frankreich, Spanien).' });
      }
      latUpdate = geo.coords?.lat ?? null;
      lngUpdate = geo.coords?.lng ?? null;
    }

    // Sentinels: ageMin/MaxU is `undefined` when client didn't touch the field
    // (keep existing), `null` when explicitly clearing, integer when setting.
    const result = await db.query(
      `UPDATE groups
       SET name = COALESCE($1, name),
           description = COALESCE($2, description),
           category = COALESCE($3, category),
           categories = COALESCE($18, categories),
           date = COALESCE($4, date),
           location = COALESCE($5, location),
           image_url = COALESCE($6, image_url),
           max_members = COALESCE($7, max_members),
           is_private = COALESCE($8, is_private),
           skill_level = COALESCE($9, skill_level),
           chat_only_owner = COALESCE($13, chat_only_owner),
           target_age_min = CASE WHEN $14::text = '__keep__' THEN target_age_min ELSE NULLIF($14, '__null__')::int END,
           target_age_max = CASE WHEN $15::text = '__keep__' THEN target_age_max ELSE NULLIF($15, '__null__')::int END,
           is_recurring_weekly = COALESCE($16, is_recurring_weekly),
           moment_photo_url = COALESCE($17, moment_photo_url),
           lat = CASE WHEN $5 IS NOT NULL THEN $11 ELSE lat END,
           lng = CASE WHEN $5 IS NOT NULL THEN $12 ELSE lng END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $10
       RETURNING *`,
      [
        // '' → null: an empty date field must mean "keep existing" (COALESCE),
        // not a 500 from casting '' to timestamp (updateClub does the same).
        // The stored date re-sent → keep it as well (see sameStoredDate).
        name, description, (catList.length ? catList[0] : null), (date === '' || sameStoredDate ? null : date), location, image_url, max_members, is_private, skill_level,
        id, latUpdate, lngUpdate, chat_only_owner ?? null,
        ageMinU === undefined ? '__keep__' : (ageMinU === null ? '__null__' : String(ageMinU)),
        ageMaxU === undefined ? '__keep__' : (ageMaxU === null ? '__null__' : String(ageMaxU)),
        is_recurring_weekly === undefined ? null : !!is_recurring_weekly,
        moment_photo_url ?? null,
        catList.length ? catList : null,
      ]
    );

    // Invalidate AFTER the write commits — busting before let a concurrent
    // getGroups re-cache the PRE-update row and serve it for the full TTL.
    invalidatePrefix('groups:');
    invalidatePrefix('map:');

    // ── Batch 2 (2026-09-07): tell members when the WHEN or WHERE moved, and
    // promote the waitlist if the cap was raised. Both fire-and-forget so a
    // notify failure can never fail the edit itself (the response already
    // carries the updated row).
    const before = group.rows[0];
    const after = result.rows[0];
    const ts = (d) => (d ? new Date(d).getTime() : null);
    const dateChanged = ts(before.date) !== ts(after.date);
    const locationChanged = (before.location || '') !== (after.location || '');
    // Recurring-weekly stores the FIRST occurrence in `date` — a change there
    // isn't a rescheduled meetup, so only notify a date move for non-recurring.
    const recurring = !!after.is_recurring_weekly;
    if (locationChanged || (dateChanged && !recurring)) {
      (async () => {
        const mem = await db.query(
          'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2',
          [id, req.userId]
        );
        const ids = mem.rows.map(r => r.user_id);
        if (!ids.length) return;
        const build = pushTexts('eventEdited', {
          groupName: after.name,
          when: (dateChanged && !recurring) ? formatEventWhen(after.date) : null,
          location: locationChanged ? after.location : null,
        });
        const de = build('de');
        await notifyCancellationFanout({
          memberIds: ids, senderId: req.userId, type: 'group_updated',
          referenceType: 'group', referenceId: id, title: de.title, body: de.body,
          io: req.app?.get('io'), pushBuilder: build, pushUrl: `/group/${id}`,
        });
      })().catch(err => console.error('event-edit notify failed:', err.message));
    }
    if (after.max_members && before.max_members && Number(after.max_members) > Number(before.max_members)) {
      promoteWaitlistSeats(id, Number(after.max_members) - Number(before.max_members), 'group')
        .catch(err => console.error('waitlist promote failed:', err.message));
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error updating group:', err);
    res.status(500).json({ error: 'Gruppe konnte nicht aktualisiert werden' });
  }
};

// ==========================================
// DELETE GROUP (owner — or a platform admin)
// ==========================================
export const deleteGroup = async (req, res) => {
  try {
    const { id } = req.params;

    // Verify ownership (name feeds the Batch-2 deletion notice).
    //
    // Platform admins may delete ANY group (2026-09-15). This was the last
    // hole in finding 11: the moderation queue could label a report about a
    // group, but there was no way in the entire product to take that group
    // down — deleteGroup was owner-only with no override, so an admin looking
    // at inappropriate content could only hard-delete the OWNER's account,
    // which is irreversible, cascades, and does not even remove the group if
    // it has other members. Hit for real on 2026-09-15.
    const group = await db.query(
      `SELECT g.owner_id, g.name, g.type,
              (SELECT is_admin FROM users WHERE id = $2) AS caller_is_admin
         FROM groups g WHERE g.id = $1 AND g.deleted_at IS NULL`,
      [id, req.userId]
    );
    if (group.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    const isOwner = Number(group.rows[0].owner_id) === Number(req.userId);
    const isAdmin = !!group.rows[0].caller_is_admin;
    if (!isOwner && !isAdmin) return res.status(403).json({ error: 'Keine Berechtigung' });
    if (isAdmin && !isOwner) {
      console.log(`[admin] user ${req.userId} deleted ${group.rows[0].type} ${id} ("${group.rows[0].name}")`);
    }

    // Members to notify (except the owner) — read BEFORE the soft-delete so the
    // roster is intact (soft-delete keeps group_members, but read it up front).
    const members = await db.query(
      'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2', [id, req.userId]
    );

    // Soft delete — preserves messages, reviews, and member history
    await db.query('UPDATE groups SET deleted_at = NOW() WHERE id = $1', [id]);
    invalidatePrefix('groups:');
    invalidatePrefix('map:');
    invalidatePrefix('discover_events');
    invalidatePrefix('clubs:');
    // Drop the per-member chat-list cache too, so the deleted group disappears
    // from every member's "Chats" immediately instead of lingering for the 15s
    // user_groups TTL (the query already filters deleted_at, this kills the lag).
    invalidatePrefix('user_groups:');

    // Batch 2 (2026-09-07): members get told the group is gone (in-app row +
    // socket + push) — same class as a cancellation, which was In-App-only.
    // Deep-link to /notifications, not the group: the deleted_at row 404s on
    // getGroupById. Fire-and-forget so the delete response stays fast.
    if (members.rows.length > 0) {
      const build = pushTexts('eventCancelled', { groupName: group.rows[0].name });
      const de = build('de');
      notifyCancellationFanout({
        memberIds: members.rows.map(m => m.user_id),
        senderId: req.userId,
        type: 'group_deleted',
        referenceType: 'group',
        referenceId: id,
        title: de.title,
        body: de.body,
        io: req.app?.get('io'),
        pushBuilder: build,
        pushUrl: '/notifications',
      }).catch(err => console.error('group-delete notify failed:', err.message));
    }

    res.json({ message: 'Group deleted successfully' });
  } catch (err) {
    console.error('Error deleting group:', err);
    res.status(500).json({ error: 'Gruppe konnte nicht gelöscht werden' });
  }
};

// May this user join / waitlist / be invited to this club event?
//
// Two independent reasons to say no, returned as a code so the caller can word
// the refusal correctly (null = allowed; a normal group with parentClubId NULL
// is never blocked):
//
//   CLUB_MEMBERS_ONLY — the parent club is PRIVATE and the user is not a
//     member. Non-members may still SEE the event on the Discover feed but must
//     join the club first (live incident 2026-08-03: a man joining an "only
//     girls" club's private event).
//
//   CLUB_GONE — the parent club is deleted, rejected or cancelled. Added
//     2026-09-15 (finding 24): the app NEVER hard-deletes a group row, so the
//     ON DELETE CASCADE on parent_club_id never fires and no write path
//     propagates a club's deletion to its events. Two feeds re-check the live
//     club and hid the orphans, which is precisely what kept this invisible —
//     but joinGroup only ever checked the EVENT row, so a deleted public club's
//     events stayed joinable by anyone holding an old share link.
async function clubEventBlockedReason(parentClubId, userId) {
  if (!parentClubId) return null;
  const { rows } = await db.query(
    `SELECT c.is_private, c.is_active, c.deleted_at, c.approval_status,
            cm.user_id AS is_member
     FROM groups c
     LEFT JOIN group_members cm ON cm.group_id = c.id AND cm.user_id = $2
     WHERE c.id = $1`,
    [parentClubId, userId]
  );
  const c = rows[0];
  // A parent_club_id pointing at nothing is an orphan too.
  if (!c) return 'CLUB_GONE';
  if (c.deleted_at || c.is_active === false || c.approval_status !== 'approved') return 'CLUB_GONE';
  if (c.is_private && !c.is_member) return 'CLUB_MEMBERS_ONLY';
  return null;
}

const CLUB_BLOCK_MESSAGE = {
  CLUB_MEMBERS_ONLY: 'Dieses Event gehört zu einem privaten Club. Tritt zuerst dem Club bei, um teilzunehmen.',
  CLUB_GONE: 'Der Club zu diesem Event existiert nicht mehr.',
};

// Is this entity's door an owner-approved JOIN REQUEST (+ the attempt budget)?
//
//   - plain private group/club → yes (unchanged).
//   - club EVENT → only when the EVENT is private AND its club is PUBLIC
//     (Tina 30.09.2026: "Events auch privat möglich"). A private CLUB's events
//     keep the 2026-08-03 rule: the club membership is the gate, members join
//     directly, non-members were already refused by clubEventBlockedReason.
//
// The parent club is read live, never the event's own flag alone: events of a
// private club carry is_private=TRUE by inheritance, and routing those through
// requests would re-add the per-event approval the 08-03 fix removed.
async function usesJoinRequest(g) {
  if (!g?.is_private) return false;
  if (!g.parent_club_id) return true;
  const { rows } = await db.query('SELECT is_private FROM groups WHERE id = $1', [g.parent_club_id]);
  return rows.length > 0 && rows[0].is_private === false;
}

// ==========================================
// JOIN GROUP
// ==========================================
export const joinGroup = async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body;

    // Single query: group info + membership check via LEFT JOIN
    const groupRes = await db.query(
      `SELECT g.owner_id, g.name, g.members_count, g.max_members, g.is_private,
              g.type, g.parent_club_id,
              gm.user_id AS already_member
       FROM groups g
       LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = $2
       WHERE g.id = $1 AND g.deleted_at IS NULL AND g.is_active = TRUE`,
      [id, req.userId]
    );
    if (groupRes.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (groupRes.rows[0].already_member) return res.status(400).json({ error: 'Already a member' });

    // Profile-photo gate on JOIN (Tina/Tobi meeting 2026-08-04): joining now
    // requires an avatar, same rule as creating. Was UX-only (AvatarGateModal)
    // since 2026-08-02 — now enforced server-side. Owner INVITES are now gated
    // too (inviteMember checks the invitee's avatar as of 2026-08-27). A
    // waitlist claim ("Platz
    // frei!" push → tap join) DOES pass through here and is gated on purpose —
    // the rule is universal; the claimer sees the AvatarGateModal, uploads,
    // and joins (seat-loss risk while doing so is accepted).
    if (!(await creatorHasAvatar(req.userId))) {
      return res.status(403).json({
        error: 'Bitte lade zuerst ein Profilbild hoch, um beizutreten.',
        requiresAvatar: true,
      });
    }

    // Club-event membership gate: a private club's event is joinable ONLY by
    // members of that club. Non-members still SEE it on Discover but must join
    // the club first — before this, joinGroup treated an event like any group
    // and a non-member (e.g. a man joining an "only girls" club's private event)
    // could join outright (reported live 2026-08-03).
    {
      const blocked = await clubEventBlockedReason(groupRes.rows[0].parent_club_id, req.userId);
      if (blocked) {
        return res.status(403).json({ error: CLUB_BLOCK_MESSAGE[blocked], code: blocked });
      }
    }

    // Anti-churn: a user may join any given group at most MAX_GROUP_JOINS times.
    // The counter persists across leaves (group_members rows are deleted on
    // leave), so constant join/leave spam is capped. Checked here so it blocks
    // both a public join and a new private join-request.
    const jc = await db.query(
      'SELECT join_count FROM group_join_counts WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );
    if ((jc.rows[0]?.join_count || 0) >= MAX_GROUP_JOINS) {
      return res.status(403).json({
        error: 'Du bist dieser Gruppe bereits dreimal beigetreten und kannst ihr nicht erneut beitreten.',
      });
    }

    const g = groupRes.rows[0];

    // Attempt budget for private entities (see utils/joinAttempts.js).
    //
    // DELIBERATELY ABOVE the capacity check below: a full private group used to
    // answer "Die Gruppe ist bereits voll" first, so a used-up applicant never
    // saw this refusal and the UI offered them the waitlist instead -- and
    // groups default to max_members 10, so "full" is the common case, not the
    // edge one. joinWaitlist carries the same gate for the same reason.
    //
    // Scoped to private entities on purpose: a public group is "anyone may
    // join" by definition, so flipping a group public lifts the budget. That is
    // an owner's deliberate act, and it is the same shape as the rest of this
    // branch -- but it does mean the block is not describable as permanent.
    // Read ONCE and reuse below - the private branch used to re-select the same
    // row a few lines later.
    const viaRequest = await usesJoinRequest(g);
    const attempt = viaRequest
      ? await loadJoinAttempt(db, id, req.userId)
      : null;
    if (attempt && joinAttemptsExhausted(attempt)) {
      return res.status(403).json(joinBlockedBody());
    }

    // Check capacity
    if (g.members_count >= g.max_members) {
      return res.status(400).json({ error: 'Die Gruppe ist bereits voll' });
    }

    // Daily limit for free accounts (Tina + Tobi 28.10.2026, utils/dailyLimits.js —
    // supersedes the weekly rule from 12.10.): groups AND club events, 2 per
    // Vienna calendar day (3 until 17.11.2026), clubs/communities never
    // count, Pro/admins unlimited.
    // After the capacity check on purpose — a full group answers "voll" (and
    // offers the waitlist) instead of upselling a seat that does not exist. A
    // group today's log already holds (left and joining again, a re-sent
    // request) is never refused: it costs no second slot. Not race-proof across
    // two DIFFERENT groups tapped at the same instant — accepted, it can at
    // most let one extra join through.
    const joinLimit = countsTowardJoinLimit(g) ? freeDailyGroupJoins() : 0;
    if (joinLimit > 0 && !(await limitExempt(db, req.userId, isUserPro))) {
      const day = await dailyJoinState(db, req.userId, id);
      if (!day.alreadyCounted && day.used >= joinLimit) {
        return res.status(403).json(dailyJoinLimitBody(joinLimit, day.resetsAt));
      }
    }

    // Private group → create join request (or reset a previous rejection to pending).
    // Club events only when the event itself is private in a PUBLIC club — see
    // usesJoinRequest. A private club's events stay gated by CLUB membership
    // above: a member who cleared that gate joins directly (below).
    if (viaRequest) {
      if (attempt?.status === 'pending') {
        // `code` like joinClub's: the app shows „Anfrage ausstehend…“ in its
        // own language instead of this German sentence (audit
        // ziel-d-privat-events: a second tap in the club's event list). Old
        // bundles keep showing `error`.
        return res.status(400).json({ error: 'Beitrittsanfrage bereits ausstehend', code: 'JOIN_REQUEST_PENDING' });
      }

      // The budget lives in the WHERE of the DO UPDATE as well as in the check
      // above, so it is enforced by the write itself rather than by a read that
      // a concurrent double-tap could race -- and so a future caller that skips
      // the guard cannot silently revert the whole rule.
      const upserted = await db.query(
        `INSERT INTO group_join_requests (group_id, user_id, message)
         VALUES ($1, $2, $3)
         ON CONFLICT (group_id, user_id)
         DO UPDATE SET status = 'pending', message = $3, updated_at = CURRENT_TIMESTAMP
               WHERE group_join_requests.rejected_count < $4`,
        [id, req.userId, message || null, MAX_JOIN_ATTEMPTS]
      );
      // `=== 0` and not `!upserted.rowCount`: a DB double that returns no
      // rowCount at all must not read as a refusal.
      if (upserted.rowCount === 0) {
        return res.status(403).json(joinBlockedBody());
      }
      // A sent request costs a daily slot (a rejection gives it back).
      if (countsTowardJoinLimit(g)) await logGroupJoin(db, req.userId, Number(id), 'request');
      // Notify owner about the new join request (fire-and-forget)
      if (g.owner_id && Number(g.owner_id) !== Number(req.userId)) {
        notifyJoinRequest(req.userId, g.owner_id, g.name || '', id).catch(() => {});
        // The owner's chat list caches getUserGroups (incl. pending_request_count)
        // for 15s AND had no live signal at all — the "Anfragen (1)" badge froze
        // at its mount-time value no matter how many requests arrived (Tina/Tobi
        // meeting 2026-08-04). Bust the OWNER's cache (the join/leave paths only
        // ever busted the JOINER's) and ping their personal room so open pages
        // can refetch live.
        deleteCached(`user_groups:${g.owner_id}`);
        req.app.get('io')?.to(`user_${g.owner_id}`).emit('join_request_update', {
          group_id: Number(id),
          group_name: g.name,
        });
      }
      return res.json({ message: 'Join request sent', status: 'pending' });
    }

    // Public group → join inside a transaction with FOR UPDATE to prevent TOCTOU race
    let didJoin = false;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      // Re-check capacity under lock so concurrent requests can't both sneak in
      const locked = await client.query(
        'SELECT members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (locked.rows[0].members_count >= locked.rows[0].max_members) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Die Gruppe ist bereits voll' });
      }
      // ON CONFLICT DO NOTHING so a mobile double-tap no-ops instead of hitting
      // the PK and 500ing ("Beitritt fehlgeschlagen" on a benign double-click).
      const memberIns = await client.query(
        'INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, req.userId, 'member']
      );
      // Bump the persistent churn counter ONLY on a real insert — the second of
      // two racing requests would otherwise double-count one join and, with
      // MAX_GROUP_JOINS=3, erode the user's remaining joins for free.
      if (memberIns.rowCount > 0) {
        await client.query(
          `INSERT INTO group_join_counts (group_id, user_id, join_count)
           VALUES ($1, $2, 1)
           ON CONFLICT (group_id, user_id)
           DO UPDATE SET join_count = group_join_counts.join_count + 1`,
          [id, req.userId]
        );
      }
      await client.query('DELETE FROM group_waitlist WHERE group_id = $1 AND user_id = $2', [id, req.userId]);
      didJoin = memberIns.rowCount > 0;
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    // Daily-limit log — after COMMIT, never inside the transaction: in the
    // boot window the table may not exist yet, and that must not roll back
    // the join itself.
    if (didJoin && countsTowardJoinLimit(g)) await logGroupJoin(db, req.userId, Number(id), 'join');

    // Notify group owner (fire-and-forget), gated on a real join.
    if (didJoin && g.owner_id && Number(g.owner_id) !== Number(req.userId)) {
      notifyGroupJoin(req.userId, g.owner_id, g.name || '', id).catch(() => {});
    }
    // Friend feed: "X ist 'Y' beigetreten – auch dabei?" to the joiner's
    // friends. Public joins only by construction (a private group returned
    // above with status 'pending'); a club event is re-checked against the
    // LIVE parent club inside the helper.
    if (didJoin) {
      notifyFriendsOfActivity({ actorId: req.userId, groupId: id, kind: 'joined' }).catch(() => {});
    }

    // Post a "X ist beigetreten 🎉" system message, broadcast live to anyone
    // currently in the chat room. Fire-and-forget — never let it break the join.
    db.query('SELECT name FROM users WHERE id = $1', [req.userId])
      .then(r => {
        const name = r.rows[0]?.name || 'Jemand';
        postSystemMessage(id, SYSTEM_TEXTS.joined(name), req.app.get('io'), { kind: SYSTEM_KIND.join }).catch(() => {});
      })
      .catch(() => {});

    deleteCached(`user_groups:${req.userId}`);
    res.json({ message: 'Joined group successfully', status: 'joined' });
  } catch (err) {
    console.error('Error joining group:', err);
    res.status(500).json({ error: 'Beitritt fehlgeschlagen' });
  }
};

// ==========================================
// LEAVE GROUP
// ==========================================
export const leaveGroup = async (req, res) => {
  try {
    const { id } = req.params;

    // Prevent owner from leaving (they must delete the group)
    const group = await db.query('SELECT owner_id, members_count, max_members FROM groups WHERE id = $1', [id]);
    if (group.rows.length > 0 && Number(group.rows[0].owner_id) === Number(req.userId)) {
      return res.status(400).json({ error: 'Als Ersteller kannst du die Gruppe nicht verlassen – lösche sie stattdessen.' });
    }

    // Leaving after the meetup must not take it out of the leaver's Hall of
    // Fame (Lea, 18.10.2026) — record it while the membership row still exists.
    await recordHallOfFameEntry(db, id, req.userId);

    const result = await db.query(
      'DELETE FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );

    if (result.rowCount === 0) {
      return res.status(400).json({ error: 'Not a member of this group' });
    }

    // A seat just opened → atomically promote the next waiter (own transaction,
    // locks the group row + claims one 'waiting' row, so two concurrent leaves
    // can never notify the same person twice or promote past capacity). The old
    // inline version read a stale members_count, never guarded the UPDATE on
    // status, and looked up a group name it never SELECTed (always empty push).
    promoteFromWaitlist(id).then(promoted => {
      if (promoted) {
        sendPushToUser(promoted.userId, pushTexts('slotFreed', { groupName: promoted.groupName }), null, `/group/${id}`);
      }
    }).catch(() => {});

    // Announce the departure so the earlier "beigetreten 🎉" message isn't left
    // dangling — otherwise the roster silently loses a member and it looks like
    // a bug (someone "joined" but isn't in the list).
    db.query('SELECT name FROM users WHERE id = $1', [req.userId])
      .then(r => {
        const name = r.rows[0]?.name || 'Jemand';
        postSystemMessage(id, SYSTEM_TEXTS.left(name), req.app.get('io'), { kind: SYSTEM_KIND.leave }).catch(() => {});
      })
      .catch(() => {});

    deleteCached(`user_groups:${req.userId}`);
    res.json({ message: 'Left group successfully' });
  } catch (err) {
    console.error('Error leaving group:', err);
    res.status(500).json({ error: 'Verlassen fehlgeschlagen' });
  }
};

// ==========================================
// TOGGLE FAVORITE
// ==========================================
export const toggleFavorite = async (req, res) => {
  try {
    const { id } = req.params;

    // Check if already favorited
    const existing = await db.query(
      'SELECT * FROM group_favorites WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );

    if (existing.rows.length > 0) {
      // Remove favorite
      await db.query(
        'DELETE FROM group_favorites WHERE group_id = $1 AND user_id = $2',
        [id, req.userId]
      );
      return res.json({ favorited: false, message: 'Removed from favorites' });
    }

    // Add favorite — ON CONFLICT: two rapid taps both pass the SELECT above;
    // the loser used to 500 on the PK for a benign action.
    await db.query(
      'INSERT INTO group_favorites (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [id, req.userId]
    );
    res.json({ favorited: true, message: 'Added to favorites' });
  } catch (err) {
    console.error('Error toggling favorite:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// TOGGLE LIKE (public, Hall-of-Fame moments)
// ==========================================
// Distinct from favorites: a like is public (counts on the card) and pushes the
// poster (group owner). Returns the new { liked, like_count } so the frontend
// can sync the count without a refetch.
export const toggleLike = async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await db.query(
      'SELECT 1 FROM event_likes WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );

    let liked;
    if (existing.rows.length > 0) {
      await db.query('DELETE FROM event_likes WHERE group_id = $1 AND user_id = $2', [id, req.userId]);
      liked = false;
    } else {
      // ON CONFLICT guards a double-tap race; the group FK guards a bad id.
      const ins = await db.query(
        `INSERT INTO event_likes (group_id, user_id) VALUES ($1, $2)
         ON CONFLICT (group_id, user_id) DO NOTHING`,
        [id, req.userId]
      );
      liked = true;
      // Notify the poster (owner) only on a genuinely new like, never self.
      if (ins.rowCount > 0) {
        const g = await db.query('SELECT owner_id, name FROM groups WHERE id = $1', [id]);
        const ownerId = g.rows[0]?.owner_id;
        if (ownerId && Number(ownerId) !== Number(req.userId)) {
          notifyEventLike(req.userId, ownerId, g.rows[0].name || '').catch(() => {});
        }
        // …and an entry in the bell for the owner and everyone who added a
        // photo (Lea, 18.10.2026: „man kriegt keine Like-Benachrichtigungen").
        // Detached: the heart must answer at once.
        notifyHofLikeInApp(req, id, g.rows[0]?.name || '').catch(() => {});
      }
    }

    const countRes = await db.query('SELECT COUNT(*)::int AS c FROM event_likes WHERE group_id = $1', [id]);
    res.json({ liked, like_count: countRes.rows[0].c });
  } catch (err) {
    console.error('Error toggling like:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// In-app half of a new Hall-of-Fame like: one bell row per recipient (owner +
// photo contributors, see utils/hallOfFame.js), emitted live after the INSERT.
// The stored title is the German fallback; clients render the type localised.
async function notifyHofLikeInApp(req, groupId, eventName) {
  const liker = await db.query('SELECT name FROM users WHERE id = $1', [req.userId]);
  const likerName = liker.rows[0]?.name || 'Jemand';
  const rows = await insertHofLikeNotifications(db, {
    groupId,
    likerId: req.userId,
    // The stored German fallback (old bundles, a deleted event); the bell
    // renders notifications.hofLike in the reader's language. „Memories"
    // since 26.10.2026.
    title: `${likerName} gefällt „${eventName}“ in den Memories`.slice(0, 255),
  });
  const io = req.app?.get('io');
  if (io) {
    for (const notif of rows) io.to(`user_${notif.user_id}`).emit('new_notification', notif);
  }
}

// Group ids the caller has liked — mirrors the favorites-id pattern the Explore
// page uses to render filled hearts on load.
export const getMyLikes = async (req, res) => {
  try {
    const result = await db.query('SELECT group_id FROM event_likes WHERE user_id = $1', [req.userId]);
    res.json(result.rows.map(r => r.group_id));
  } catch (err) {
    console.error('Error fetching likes:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

async function notifyEventLike(likerId, ownerId, groupName) {
  try {
    const { rows } = await db.query('SELECT name FROM users WHERE id = $1', [likerId]);
    const name = rows[0]?.name || 'Jemand';
    sendPushToUser(ownerId, pushTexts('newLike', { name, groupName }), null, '/explore');
  } catch { /* non-critical */ }
}

// ==========================================
// GET USER FAVORITES
// ==========================================
export const getUserFavorites = async (req, res) => {
  try {
    // Filter by type='group' so this endpoint only returns group favourites —
    // clubs live in the same table and have their own /api/clubs/user/favorites
    // endpoint. Without the type filter Profile.jsx concatenated both lists
    // and rendered every favourited club twice.
    const result = await db.query(
      `SELECT g.*, u.name as owner_name, u.avatar_url as owner_avatar
       FROM group_favorites gf
       JOIN groups g ON gf.group_id = g.id
       LEFT JOIN users u ON g.owner_id = u.id
       WHERE gf.user_id = $1
         AND g.deleted_at IS NULL
         AND g.is_active = TRUE
         AND g.type = 'group'
       ORDER BY gf.created_at DESC`,
      [req.userId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching favorites:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET GROUP MEMBERS
// ==========================================
export const getGroupMembers = async (req, res) => {
  try {
    const { id } = req.params;

    // No is_private 403 for GROUPS here: the Home feed embeds member_previews
    // for private groups to every viewer, so hiding the same people on the
    // detail page only rendered an empty photo grid (tester bug 2026-06-11).
    // "Privat" gates JOINING (request flow), not the member preview — the
    // Pro gate below limits what non-members see either way.
    const groupRes = await db.query(
      'SELECT type, is_private, owner_id FROM groups WHERE id = $1 AND deleted_at IS NULL',
      [id]
    );
    if (groupRes.rows.length === 0) {
      return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    }

    // Membership row incl. role: role='admin' is a CO-MANAGER (clubs promote
    // members to it) — they help run the entity, so they see the whole roster
    // like the owner does.
    const memberRow = (await db.query(
      'SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    )).rows[0];
    const isCallerMember = !!memberRow;
    const callerIsManager = memberRow?.role === 'admin';

    // CLUBS resolve through this route too (legacy /group/:id links — same
    // table). Their roster privacy is owned by getClubMembers, which 403s
    // private clubs to non-members; mirror that here so the club rule cannot
    // be bypassed by swapping /clubs/ for /groups/ in the URL.
    if (groupRes.rows[0].type === 'club' && groupRes.rows[0].is_private && !isCallerMember) {
      return res.status(403).json({ error: 'Keine Berechtigung' });
    }

    const fullList = await db.query(
      `SELECT u.id, u.name, u.avatar_url, u.bio, u.location, u.is_trusted_user,
              gm.role, gm.joined_at,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS age
       FROM group_members gm
       JOIN users u ON gm.user_id = u.id
       WHERE gm.group_id = $1
         -- Hide blocked users from each other (bidirectional), same rule the
         -- user-search surface enforces.
         AND u.id NOT IN (
           SELECT CASE WHEN requester_id = $2 THEN addressee_id ELSE requester_id END
           FROM friendships
           WHERE status = 'blocked' AND (requester_id = $2 OR addressee_id = $2)
         )
       ORDER BY CASE WHEN gm.role = 'owner' THEN 0 ELSE 1 END, gm.joined_at ASC`,
      [id, req.userId]
    );
    const total = fullList.rows.length;

    // #1 Pro gate: seeing the FULL roster BEFORE joining is a PRO FEATURE.
    // A non-member without Pro gets a 3-avatar preview + total_count + the
    // gated flag (the frontend renders the next slot as a blurred locked tile
    // with a ProModal CTA). Never gated, Pro or not:
    //   • every MEMBER (Tobi, 2026-10-22: "wenn man beigetreten ist, muss man
    //     alle sehen") — a joined member sees everyone,
    //   • the OWNER (must manage + remove no-shows — Lea, 2026-07-30),
    //   • a CO-MANAGER (group_members.role='admin'),
    //   • platform ADMINS (moderation).
    // History, so nobody "fixes" this back: 2026-09-07 members saw everyone,
    // 2026-09-21 the gate covered members too (Pro/IAP launch), 2026-10-22 it
    // is back to non-members only. getClubMembers mirrors this rule — keep
    // both in step. Privacy is separate: private clubs 403 non-members above.
    const callerIsPro = req.userId ? await isUserPro(req.userId) : false;
    const callerIsOwner = req.userId != null &&
      Number(groupRes.rows[0].owner_id) === Number(req.userId);
    const gateApplies = !callerIsPro && !callerIsOwner && !callerIsManager && !isCallerMember;
    let callerIsAdmin = false;
    if (gateApplies && req.userId) {
      const adm = await db.query('SELECT is_admin FROM users WHERE id = $1', [req.userId]);
      callerIsAdmin = !!adm.rows[0]?.is_admin;
    }
    if (gateApplies && !callerIsAdmin) {
      // Same field set the Home feed previews expose (+ the trusted badge
      // the grids render). bio/location/role/joined_at stay behind the Pro gate.
      const preview = fullList.rows.slice(0, 3).map(m => ({
        id: m.id,
        name: m.name,
        avatar_url: m.avatar_url,
        age: m.age,
        is_trusted_user: m.is_trusted_user,
      }));
      // Abzeichen-Stufe: whitelist FIRST, then attach — so the members behind
      // the gate are never even queried.
      await attachAttendanceTiers(db, preview);
      return res.json({
        members: preview,
        total_count: total,
        gated: true,
      });
    }
    return res.json({
      members: await attachAttendanceTiers(db, fullList.rows),
      total_count: total,
      gated: false,
    });
  } catch (err) {
    console.error('Error fetching members:', err);
    res.status(500).json({ error: 'Mitglieder konnten nicht geladen werden' });
  }
};

// ==========================================
// GET USER'S JOINED GROUPS
// ==========================================
export const getUserGroups = async (req, res) => {
  // Second delivery signal, alongside the socket connect. Both are things every
  // existing client already does — including the bundled iOS 1.4.1 renderer,
  // which will never send an ack. Detached and throttled per user.
  stampDelivered(req.userId).catch(() => {});
  try {
    const cacheKey = `user_groups:${req.userId}`;
    // ?fresh=1 — used by the nav unread badge, which must reflect read
    // markers immediately. Bypasses the cache in BOTH directions: no stale
    // read, and no setCached either (writing here could re-cache a result
    // that raced a concurrent read-stamp invalidation).
    const fresh = req.query.fresh === '1';
    if (!fresh) {
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);
    }

    // The preview skips the automatic join/leave lines (messages.system_kind,
    // Video-Befunde 30.11.2026, Tobi: Variante B): „Jenny hat die Gruppe
    // verlassen 👋“ was the last message shown and moved the chat up. Every
    // other line — real messages, JAMIE's nudges, a poll's result — shows and
    // sorts as before; unread_count is unchanged (it never counted a system
    // line). The extra condition rides on the same (group_id, created_at)
    // index walk and stops at the first fitting row, next to the unread COUNT
    // the row already pays for. joined_at is new: a chat with nothing but
    // join/leave lines sorts by when the caller joined, so a chat one just
    // joined still comes first. Until the deploy's migration has added the
    // column (42703) the old preview runs.
    const userGroupsSql = (skipJoinLeave) =>
      `SELECT g.id, g.name, g.type, g.category, g.image_url, g.is_private,
              g.max_members, g.members_count, g.location, g.date, g.deleted_at,
              g.chat_only_owner, g.parent_club_id, gm.joined_at,
              -- A club event without its own picture shows its club's in the
              -- chat list (UI-Paket 30.11.2026). One PK join per row and
              -- nothing more: this is the footer bar's counter path, the
              -- members' faces come from getJoinedGroupPreviews.
              pc.image_url AS parent_club_image,
              u.name as owner_name, gm.role, gm.archived,
              -- A voice message stores a URL in content; the list shows a
              -- label instead (the client switches on last_message_type).
              lm.content as last_message,
              lm.message_type as last_message_type,
              lm.created_at as last_message_time,
              lm_user.name as last_message_sender,
              (SELECT COUNT(*)::int FROM messages m2
                WHERE m2.group_id = g.id
                  AND m2.created_at > COALESCE(gm.last_read_at, gm.joined_at)
                  AND m2.user_id IS DISTINCT FROM $1
                  AND m2.message_type IS DISTINCT FROM 'system'
                  -- deleteMessage soft-deletes since 2026-09-15 (the row is
                  -- kept as moderation evidence). Before that it was a real
                  -- DELETE, so both this counter and the preview below were
                  -- correct for free. Without the flag, a message an admin
                  -- just removed still shows an unread badge nobody can clear
                  -- by opening the chat — getMessages no longer returns it.
                  AND m2.is_deleted = FALSE
              ) AS unread_count,
              -- Pending join requests to show a count badge on the owner's
              -- "Anfragen" button (Tobi 2026-07-28). 0 for groups you don't own.
              (SELECT COUNT(*)::int FROM group_join_requests jr
                 WHERE jr.group_id = g.id AND jr.status = 'pending' AND g.owner_id = $1
              ) AS pending_request_count
       FROM group_members gm
       JOIN groups g ON gm.group_id = g.id
       LEFT JOIN users u ON g.owner_id = u.id
       -- Only a club that still lives lends its picture: a deleted or closed
       -- one (is_active FALSE, e.g. rejected) does not.
       LEFT JOIN groups pc ON pc.id = g.parent_club_id
                          AND pc.deleted_at IS NULL AND pc.is_active = TRUE
       LEFT JOIN LATERAL (
         SELECT m.content, m.created_at, m.user_id, m.message_type
         FROM messages m
         WHERE m.group_id = g.id
           -- No joined_at cutoff: members see full pre-join history since
           -- 2026-08-04 (getMessages dropped its cutoff too), so the preview
           -- may show a message from before the member joined.
           -- Soft-deleted messages are excluded: an admin acting on a
           -- harassment report would otherwise remove it from the chat while
           -- it stayed the chat-list preview for all 40 members.
           AND m.is_deleted = FALSE
           ${skipJoinLeave ? `AND (m.system_kind IS NULL OR m.system_kind NOT IN ('join', 'leave'))` : ''}
         ORDER BY m.created_at DESC
         LIMIT 1
       ) lm ON TRUE
       LEFT JOIN users lm_user ON lm.user_id = lm_user.id
       WHERE gm.user_id = $1
         AND g.deleted_at IS NULL
       ORDER BY GREATEST(lm.created_at, gm.joined_at) DESC NULLS LAST, gm.joined_at DESC`;
    let result;
    try {
      result = await db.query(userGroupsSql(true), [req.userId]);
    } catch (err) {
      if (err.code !== '42703') throw err;
      result = await db.query(userGroupsSql(false), [req.userId]);
    }
    if (!fresh) setCached(cacheKey, result.rows, 15_000);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching user groups:', err);
    res.status(500).json({ error: 'Gruppen konnten nicht geladen werden' });
  }
};

// ==========================================
// MEMBER MOSAICS FOR CHATS WITHOUT A PICTURE  (UI-Paket 30.11.2026)
// ==========================================
// GET /api/groups/user/joined/previews[?ids=1,2,3]
//
// A meetup or event chat without its own picture — and, for a club event,
// without a picture of its live club — shows up to four members' faces
// instead of a letter (frontend components/ChatAvatar.jsx): creator first,
// then join order, the rule of every member list (getGroups member_previews).
//
// Its own endpoint, not getUserGroups: that one is the footer bar's unread
// counter path and has no LIMIT, so faces per row would cost every badge
// refresh. The chat list asks once for all of its groups, after the list
// itself has arrived; the chat header narrows it to its one group (?ids=).
//
// Rules:
//   - only groups the CALLER is a member of — checked here, never taken from
//     the client: ?ids= only narrows the caller's own memberships. A member
//     sees the whole roster anyway (getGroupMembers, 22.10.2026).
//   - never a club or community: their cards are shown to people who are no
//     members (a private club's roster is 403 for them), and the club must
//     look the same in the chat list as on its card — the client shows the
//     club symbol (Koordinator 30.11.2026).
//   - only the groups that need it: no picture of their own, no picture of a
//     live parent club (the same LEFT JOIN as getUserGroups).
//   - only members with a picture; blocked people (either direction) and
//     frozen accounts (is_active = FALSE) never appear.
// Answer: { "<group id>": [{ id, avatar_url }, …] } for every such group —
// also with fewer than two faces (the client then shows the symbol), so the
// client can tell an empty answer from a group it did not ask about.
const PREVIEW_IDS_MAX = 100;
export const getJoinedGroupPreviews = async (req, res) => {
  try {
    let ids = null;
    if (req.query.ids !== undefined) {
      ids = [...new Set(String(req.query.ids).split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 2147483647))]
        .slice(0, PREVIEW_IDS_MAX);
      if (ids.length === 0) return res.json({});
    }

    const params = [req.userId];
    if (ids) params.push(ids);

    const result = await db.query(
      `/* groups:joined-previews */
       WITH blocked AS (
         SELECT CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END AS user_id
           FROM friendships f
          WHERE f.status = 'blocked'
            AND (f.requester_id = $1 OR f.addressee_id = $1)
       )
       SELECT g.id,
              (
                SELECT COALESCE(json_agg(sub), '[]'::json)
                FROM (
                  SELECT u.id, u.avatar_url
                  FROM group_members m
                  JOIN users u ON u.id = m.user_id
                  WHERE m.group_id = g.id
                    AND u.avatar_url IS NOT NULL AND u.avatar_url <> ''
                    AND u.is_active IS DISTINCT FROM FALSE
                    AND u.id NOT IN (SELECT user_id FROM blocked)
                  ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, u.id
                  LIMIT 4
                ) sub
              ) AS members
       FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
       LEFT JOIN groups pc ON pc.id = g.parent_club_id
                          AND pc.deleted_at IS NULL AND pc.is_active = TRUE
       WHERE gm.user_id = $1
         AND g.deleted_at IS NULL
         AND g.type IS DISTINCT FROM 'club'
         AND COALESCE(g.image_url, '') = ''
         AND COALESCE(pc.image_url, '') = ''${ids ? `
         AND g.id = ANY($2::int[])` : ''}`,
      params
    );

    const previews = {};
    for (const row of result.rows) {
      previews[row.id] = Array.isArray(row.members) ? row.members : [];
    }
    res.json(previews);
  } catch (err) {
    console.error('Error fetching group previews:', err);
    res.status(500).json({ error: 'Vorschaubilder konnten nicht geladen werden' });
  }
};

// ==========================================
// GET MY UPCOMING EVENTS  („Demnächst dabei“ in the own profile)
// ==========================================
// Tina 16.11.2026 (PR4/PR5): every meetup and club event the caller created
// or was let into — a group_members row, so open requests and waitlist seats
// never count, and every row is one whose chat the caller can open (getMessages
// checks exactly that membership) — next one first, at most 30, never cached
// (an edit through „Events bearbeiten“ has to show at once).
//
// Its own endpoint, not getUserGroups: that one is the nav badge's hot path,
// has no date filter and fields like can_edit would cost every badge refresh.
//
// Rules:
//   - only what still happens: active, not deleted, not „hat nicht
//     stattgefunden“, and the parent club neither deleted nor closed — but NOT
//     its approval (clubAliveSql): a founder's still-pending club must not hide
//     their own events from them. A rejected club is closed (is_active FALSE).
//   - shown until the END of its Vienna day (a running event keeps its „Zum
//     Chat“). A weekly series shows its next occurrence (NEXT_AT_SQL, like the
//     feed and its „Heute“ badge) — which rolls over at the START time, so a
//     series running right now already shows next week. Undated legacy rows are
//     ongoing (the feed's rule) and come last.
//   - can_edit: the edit endpoints' own rule — updateGroup lets the owner,
//     updateClubEvent also the club's owner and co-managers (role 'admin'), the
//     same people getGroupById's is_manager names, without the club's approval.
//   - is_partner: utils/clubGate.js partnerSql, the one rule of feed and event
//     page. kind for the subline: 'partner' („☆ Partner“); any other event of
//     an OFFICIAL club 'club' („Club · 8/20“, no star) — a regular member's
//     event there, every event of an official club still in review, and every
//     event of an official club that is no partner; an event of a community
//     'community' (parent_club_type NULL counts as community, like
//     RequestCard); a meetup 'group'. Audit PU-20: a club's event used to read
//     „Community“. App bundles from before 17.11.2026 do not know 'club' and
//     fall back to „Gruppe“.
//   - pending_request_count: open requests, own entries only (the coral counter).
// Page first, decorate second (getGroups): the per-row lookups run for at
// most 30 rows, never for every past membership.
export const upcomingKind = (row) => (row.is_partner ? 'partner'
  : row.type === 'event' ? (row.parent_club_type === 'official' ? 'club' : 'community') : 'group');

export const getMyUpcomingEvents = async (req, res) => {
  try {
    const result = await db.query(
      `WITH mine AS (
         SELECT g.id, ${NEXT_AT_SQL} AS next_at
           FROM group_members gm
           JOIN groups g ON g.id = gm.group_id
           LEFT JOIN groups pc ON pc.id = g.parent_club_id
          WHERE gm.user_id = $1
            AND g.type IN ('group', 'event')
            AND g.is_active = TRUE
            AND g.deleted_at IS NULL
            AND g.did_not_take_place IS NOT TRUE
            AND (g.parent_club_id IS NULL OR (pc.is_active = TRUE AND pc.deleted_at IS NULL))
       ),
       page AS (
         SELECT m.id, m.next_at
           FROM mine m
          WHERE m.next_at IS NULL
             OR m.next_at::date >= (NOW() AT TIME ZONE 'Europe/Vienna')::date
          ORDER BY m.next_at ASC NULLS LAST, m.id
          LIMIT 30
       )
       SELECT g.id, g.name, g.type, g.date, page.next_at, g.is_recurring_weekly,
              g.image_url, g.location, g.members_count, g.max_members,
              g.parent_club_id, pc.name AS club_name, pc.club_type AS parent_club_type,
              (g.owner_id = $1) AS is_own,
              (g.owner_id = $1
               OR (g.type = 'event' AND g.parent_club_id IS NOT NULL
                   AND (pc.owner_id = $1 OR EXISTS (
                         SELECT 1 FROM group_members cm
                          WHERE cm.group_id = g.parent_club_id AND cm.user_id = $1 AND cm.role = 'admin')))
              ) AS can_edit,
              ${partnerSql('g')} AS is_partner,
              CASE WHEN g.owner_id = $1
                   THEN (SELECT COUNT(*)::int FROM group_join_requests jr
                          WHERE jr.group_id = g.id AND jr.status = 'pending')
                   ELSE 0 END AS pending_request_count
         FROM page
         JOIN groups g ON g.id = page.id
         LEFT JOIN groups pc ON pc.id = g.parent_club_id
        -- Re-stated: the JOIN above does not preserve the CTE's ordering.
        ORDER BY page.next_at ASC NULLS LAST, g.id`,
      [req.userId]
    );
    res.json(result.rows.map((row) => ({ ...row, kind: upcomingKind(row) })));
  } catch (err) {
    console.error('Error fetching upcoming events:', err);
    res.status(500).json({ error: 'Termine konnten nicht geladen werden' });
  }
};

// ==========================================
// ARCHIVE / UNARCHIVE A GROUP-OR-CLUB CHAT (per-user "hide")
// ==========================================
export const setGroupChatArchived = async (req, res) => {
  try {
    const { id } = req.params;
    const archived = req.body.archived === true || req.body.archived === 'true';
    const result = await db.query(
      'UPDATE group_members SET archived = $1 WHERE group_id = $2 AND user_id = $3 RETURNING group_id',
      [archived, id, req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Nicht Mitglied dieser Gruppe' });
    }
    // The chat list caches the joined-chats query for 15s — bust it so the row
    // moves into/out of the "Ausgeblendet" section immediately.
    deleteCached(`user_groups:${req.userId}`);
    res.json({ archived });
  } catch (err) {
    console.error('Error archiving group chat:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// MUTE / UNMUTE GROUP NOTIFICATIONS (per-member)
// The chat-header bell toggles this; the message push fan-out
// (messageController.sendMessage) skips members with notifications_muted = true.
// ==========================================
export const setGroupNotifications = async (req, res) => {
  try {
    const { id } = req.params;
    // `muted: true` silences; anything else (or `muted: false`) re-enables.
    const muted = req.body.muted === true || req.body.muted === 'true';
    const result = await db.query(
      'UPDATE group_members SET notifications_muted = $1 WHERE group_id = $2 AND user_id = $3 RETURNING group_id',
      [muted, id, req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Nicht Mitglied dieser Gruppe' });
    }
    res.json({ muted });
  } catch (err) {
    console.error('Error updating group notifications:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET JOIN REQUESTS (owner only)
// ==========================================
export const getJoinRequests = async (req, res) => {
  try {
    const { id } = req.params;

    // Verify ownership
    const group = await db.query('SELECT owner_id FROM groups WHERE id = $1', [id]);
    if (group.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(group.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });

    const result = await db.query(
      `SELECT jr.*, u.name as user_name, u.avatar_url as user_avatar, u.bio as user_bio,
              u.interests as user_interests,
              -- The age only, never the birth date: the owner of a group is
              -- a stranger to the asker, and sign-up promises „Dein Alter
              -- steht auf deinem Profil, dein Geburtsdatum nicht“. Every
              -- shipped client reads user_age (1.2) or falls back to it.
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS user_age,
              u.is_trusted_user as user_trusted
       FROM group_join_requests jr
       JOIN users u ON jr.user_id = u.id
       WHERE jr.group_id = $1 AND jr.status = 'pending'
       ORDER BY jr.created_at DESC
       LIMIT 100`,
      [id]
    );

    // user_ prefix like user_trusted: the request payload describes the asker.
    res.json(await attachAttendanceTiers(db, result.rows, { idKey: 'user_id', field: 'user_attendance_tier' }));
  } catch (err) {
    console.error('Error fetching join requests:', err);
    res.status(500).json({ error: 'Anfragen konnten nicht geladen werden' });
  }
};

// ==========================================
// GET ALL JOIN REQUESTS ACROSS OWNED ENTITIES
// ==========================================
// Feeds the chat page's "Anfragen" tab (Tina/Tobi meeting 2026-08-04): ONE
// swipe deck over every pending request for groups/clubs the caller owns —
// plus clubs they co-manage (role='admin'), matching handleClubJoinRequest's
// permission. Same per-request payload shape as getJoinRequests (RequestCard
// renders both), extended with group_name/group_type for the deck header.
//
// Ziel 4 (Tina, 16.11.2026): which card is WHAT has to be clear while swiping,
// so the card gets the event's date, the club behind an event and the type
// (group_date, group_recurring, group_club_type, parent_club_*) plus how often
// the asker was turned down already (rejected_count). Additive only — old
// bundles route on group_type and read group_name/user_*, renamed never.
// And only requests that can still be answered: nothing for a cancelled or
// deleted group/club/event, none for a one-off event whose Vienna day is over
// (weekly series roll on; a club's date is a "next meetup" and never ends it),
// none for an event whose club is no longer live. Those rows simply stay
// pending — hidden, they cost nobody an attempt.
// For an event card the band also needs WHOSE event it is (review 16.11.2026):
// group_club_type is NULL on every event row (the column is for clubs), so
// parent_club_type carries the club's own type, and is_partner the one rule
// of feed and event page (utils/clubGate.js partnerSql) — „☆ Partner" vs a
// community's event.
export const getAllJoinRequests = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT jr.id, jr.group_id, jr.user_id, jr.message, jr.created_at,
              -- updated_at is part of the client's dedupe key: a re-submitted
              -- request REUSES its row (ON CONFLICT ... DO UPDATE) with the
              -- same id, so id alone would keep it hidden in a session that
              -- already handled the previous incarnation.
              jr.updated_at,
              g.name AS group_name, g.type AS group_type, g.image_url AS group_image,
              -- Vienna wall-clock like every groups.date: format with timeZone 'UTC'.
              g.date AS group_date, g.is_recurring_weekly AS group_recurring,
              g.club_type AS group_club_type, g.parent_club_id,
              pc.name AS parent_club_name, pc.image_url AS parent_club_image,
              pc.club_type AS parent_club_type, ${partnerSql('g')} AS is_partner,
              jr.rejected_count,
              u.name AS user_name, u.avatar_url AS user_avatar, u.bio AS user_bio,
              u.interests AS user_interests,
              -- Age only, no birth date — see getJoinRequests.
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS user_age,
              u.is_trusted_user AS user_trusted
       FROM group_join_requests jr
       JOIN groups g ON g.id = jr.group_id AND g.deleted_at IS NULL
       LEFT JOIN groups pc ON pc.id = g.parent_club_id
       JOIN users u ON u.id = jr.user_id
       WHERE jr.status = 'pending'
         AND g.is_active = TRUE
         AND (g.type = 'club' OR g.date IS NULL OR g.is_recurring_weekly = TRUE
              OR g.date::date >= (NOW() AT TIME ZONE 'Europe/Vienna')::date)
         AND (g.parent_club_id IS NULL OR (${clubAliveSql('pc')}))
         AND (g.owner_id = $1
              OR (g.type = 'club' AND EXISTS (
                    SELECT 1 FROM group_members gm
                    WHERE gm.group_id = g.id AND gm.user_id = $1 AND gm.role = 'admin')))
       ORDER BY jr.created_at ASC
       LIMIT 200`,
      [req.userId]
    );
    res.json(await attachAttendanceTiers(db, result.rows, { idKey: 'user_id', field: 'user_attendance_tier' }));
  } catch (err) {
    console.error('Error fetching all join requests:', err);
    res.status(500).json({ error: 'Anfragen konnten nicht geladen werden' });
  }
};

// Accepting a request must never take anybody into a group or event that no
// longer happens (16.11.2026): the deck now hides those requests, but a stale
// deck, the requests page or an old bundle can still send the accept. The
// liveness columns come with the owner lookup (ACCEPT_LIVENESS_SQL, alias g):
// cancelled (is_active) or deleted → 410 GROUP_GONE; an event whose club is no
// longer live → 410 CLUB_GONE, the code joinGroup answers for the same case.
// Strict `=== false`, so a row shape without the columns keeps the old path.
// Accept only — rejecting a request for a dead event takes nobody anywhere.
const ACCEPT_LIVENESS_SQL = `(g.deleted_at IS NULL AND g.is_active IS TRUE) AS is_live,
              ${parentClubGateSql('g')} AS club_live`;
const GROUP_GONE_BODY = {
  error: 'Dieses Treffen wurde abgesagt oder gelöscht. Die Anfrage kann nicht mehr angenommen werden.',
  code: 'GROUP_GONE',
};
const acceptGoneBody = (g) => {
  if (g?.is_live === false) return GROUP_GONE_BODY;
  if (g?.club_live === false) return { error: CLUB_BLOCK_MESSAGE.CLUB_GONE, code: 'CLUB_GONE' };
  return null;
};

// ==========================================
// HANDLE JOIN REQUEST (accept/reject)
// ==========================================
export const handleJoinRequest = async (req, res) => {
  try {
    const { id, requestId } = req.params;
    const { action } = req.body; // 'accept' or 'reject'

    // Verify ownership + fetch group name (and whether it still happens) in one query
    const [groupRes, request] = await Promise.all([
      db.query(`SELECT g.owner_id, g.name, ${ACCEPT_LIVENESS_SQL} FROM groups g WHERE g.id = $1`, [id]),
      db.query('SELECT user_id, status FROM group_join_requests WHERE id = $1 AND group_id = $2', [requestId, id]),
    ]);
    if (groupRes.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(groupRes.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });
    if (request.rows.length === 0) return res.status(404).json({ error: 'Request not found' });

    const joinReq = request.rows[0];
    const gname = groupRes.rows[0].name;

    // Owner processes a request → their cached pending_request_count is stale.
    // Bust up front for every action (accept/reject/undo all change the count).
    deleteCached(`user_groups:${req.userId}`);

    if (action === 'accept') {
      // Nobody joins a cancelled/deleted event or one of a dead club (above).
      const gone = acceptGoneBody(groupRes.rows[0]);
      if (gone) return res.status(410).json(gone);
      // Re-verify the applicant still has a profile photo at acceptance time.
      // The gate on joinGroup only checks at REQUEST time, so without this a
      // member could slip in avatar-less two ways: (1) request with a photo,
      // then clear it via updateProfile before the owner accepts (TOCTOU);
      // (2) a request created before the 2026-08-04 avatar rule. Same universal
      // rule as joining directly (Tina 2026-08-27). Leaves the request pending
      // so the owner can accept once the applicant adds a photo.
      if (!(await creatorHasAvatar(joinReq.user_id))) {
        return res.status(422).json({
          error: 'Dieser Nutzer hat noch kein Profilbild und kann noch nicht aufgenommen werden.',
          requiresAvatar: true,
        });
      }
      // Enforce capacity inside a transaction to prevent race with concurrent accepts
      let didAccept = false;
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'SELECT members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
          [id]
        );
        // Status guard FIRST so a double-click on "Annehmen" (or re-accepting an
        // already-handled request) is a clean no-op instead of re-adding the
        // member, re-bumping the churn counter, and possibly 400ing "full".
        const upd = await client.query(
          // 'rejected' is accepted too, and the budget is cleared: taking
          // somebody in is the clearest possible statement that you want them,
          // so it must not leave a spent counter behind that bans them the day
          // they ever leave. Previously this guard was pending-only, which made
          // "reject by accident, then accept" return 200 "accepted" while doing
          // absolutely nothing -- a silent success the owner could not detect.
          `UPDATE group_join_requests
           SET status = 'accepted', rejected_count = 0, reviewed_by = $2,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND status IN ('pending', 'rejected')`,
          [requestId, req.userId]
        );
        if (upd.rowCount === 0) {
          await client.query('ROLLBACK');
          return res.json({ message: 'Request already handled', status: 'accepted' });
        }
        const cap = await client.query(
          'SELECT members_count, max_members FROM groups WHERE id = $1',
          [id]
        );
        if (cap.rows[0].max_members && cap.rows[0].members_count >= cap.rows[0].max_members) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Gruppe ist bereits voll. Anfrage kann nicht angenommen werden.' });
        }
        const memberIns = await client.query(
          'INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [id, joinReq.user_id, 'member']
        );
        // Bump the churn counter only on a real insert (see joinGroup note).
        if (memberIns.rowCount > 0) {
          await client.query(
            `INSERT INTO group_join_counts (group_id, user_id, join_count)
             VALUES ($1, $2, 1)
             ON CONFLICT (group_id, user_id)
             DO UPDATE SET join_count = group_join_counts.join_count + 1`,
            [id, joinReq.user_id]
          );
        }
        await client.query('COMMIT');
        didAccept = true;
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }

      if (!didAccept) return; // already-handled path already responded

      sendPushToUser(joinReq.user_id, pushTexts('joinAccepted', { name: gname }), null, `/group/${id}`);

      // Post "X ist beigetreten 🎉" so existing members see it. Fire-and-forget.
      db.query('SELECT name FROM users WHERE id = $1', [joinReq.user_id])
        .then(r => {
          const name = r.rows[0]?.name || 'Jemand';
          postSystemMessage(id, SYSTEM_TEXTS.joined(name), req.app.get('io'), { kind: SYSTEM_KIND.join }).catch(() => {});
        })
        .catch(() => {});

      res.json({ message: 'Request accepted', status: 'accepted' });
    } else if (action === 'reject') {
      // `AND status = 'pending'` is NOT cosmetic. Accept and undo have always
      // carried a status guard; reject did not, so an owner with the swipe deck
      // open on one device and the requests page on another could flip an
      // ALREADY-ACCEPTED row to 'rejected' -- the member stays in the group
      // (reject removes no membership), but their attempt budget silently burns
      // down from an action nobody took deliberately.
      //
      // reviewed_by is written here for the first time: the column has existed
      // since the original schema and nothing ever set it, so "who rejected me"
      // was unanswerable. With a budget that runs out, it has to be answerable.
      const rej = await db.query(
        `UPDATE group_join_requests
            SET status = 'rejected',
                rejected_count = rejected_count + 1,
                reviewed_by = $2,
                updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND status = 'pending'
      RETURNING rejected_count`,
        [requestId, req.userId]
      );
      if (rej.rowCount === 0) {
        return res.json({ message: 'Request already handled', status: 'rejected' });
      }
      // Budget just ran out -> take them off the waitlist as well. Leaving the
      // row would mean promoteFromWaitlist eventually claims it, flips it to
      // 'notified' and pushes "Platz frei!" to somebody the server will then
      // refuse — and because the promotion CTE only ever reads 'waiting', that
      // opening is consumed for good and nobody else is offered it.
      if (rej.rows[0].rejected_count >= MAX_JOIN_ATTEMPTS) {
        const gone = await db.query(
          `DELETE FROM group_waitlist WHERE group_id = $1 AND user_id = $2
           RETURNING status`,
          [id, joinReq.user_id]
        );
        // If they were the one holding the open seat, hand it to the next
        // person instead of silently swallowing it.
        if (gone.rows[0]?.status === 'notified') {
          promoteFromWaitlist(id).catch(err =>
            console.error('waitlist re-promote after block failed:', err.message));
        }
      }
      res.json({
        message: 'Request rejected',
        status: 'rejected',
        // So the owner's UI can say "that was their last attempt" without a
        // second round trip.
        attempts_left: Math.max(0, MAX_JOIN_ATTEMPTS - rej.rows[0].rejected_count),
      });
    } else if (action === 'undo') {
      // Undo an accidental reject → back to pending. Reject has no side effects
      // (no push, no membership change), so this is a clean revert. Only touches
      // a currently-rejected row (never resurrects an accepted one).
      // Refund the attempt the reject just spent, or an accidental swipe would
      // permanently cost the applicant one of their two tries -- and the undo
      // toast is the ONLY place a rejected row is ever reachable again.
      await db.query(
        `UPDATE group_join_requests
            SET status = 'pending',
                rejected_count = GREATEST(rejected_count - 1, 0),
                updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND status = 'rejected'`,
        [requestId]
      );
      res.json({ message: 'Request restored', status: 'pending' });
    } else {
      res.status(400).json({ error: 'Ungültige Aktion' });
    }
  } catch (err) {
    console.error('Error handling join request:', err);
    res.status(500).json({ error: 'Anfrage konnte nicht verarbeitet werden' });
  }
};

// ==========================================
// BULK ACCEPT JOIN REQUESTS (owner only — Pro "Alle annehmen")
// ==========================================
// Accepts a set of pending requests in ONE round trip instead of N client
// calls. Body { ids: number[] } picks the caller's filtered/visible set; omit
// ids to accept every pending request. Mirrors handleJoinRequest's accept rules
// — avatar re-check (TOCTOU) + capacity — but batched under a SINGLE group-row
// lock so a big "Alle annehmen" can't race the members_count trigger or
// overshoot max_members. Requests that can't be taken (no avatar, or the group
// filled up mid-batch) are LEFT pending and reported back as skip counts.
export const bulkAcceptJoinRequests = async (req, res) => {
  try {
    const { id } = req.params;
    // Normalise the requested ids to positive ints; null = "all pending".
    const idSet = Array.isArray(req.body?.ids)
      ? new Set(req.body.ids.map(Number).filter(n => Number.isInteger(n) && n > 0))
      : null;

    const groupRes = await db.query(
      `SELECT g.owner_id, g.name, ${ACCEPT_LIVENESS_SQL} FROM groups g WHERE g.id = $1 AND g.deleted_at IS NULL`,
      [id]
    );
    if (groupRes.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(groupRes.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });
    // The single accept's rule (16.11.2026): nobody into a cancelled event or
    // one whose club is gone.
    const gone = acceptGoneBody(groupRes.rows[0]);
    if (gone) return res.status(410).json(gone);
    const gname = groupRes.rows[0].name;

    // Owner's pending_request_count changes → bust their chat-list cache.
    deleteCached(`user_groups:${req.userId}`);

    const acceptedIds = [];      // request ids that flipped to accepted
    const acceptedUserIds = [];  // for the post-commit push/system-message fan-out
    let skippedNoAvatar = 0;
    let skippedFull = 0;

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const cap = await client.query(
        'SELECT members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
        [id]
      );
      // Track remaining seats in JS off the initial read — independent of when
      // the members_count trigger fires per INSERT inside this transaction.
      let available = cap.rows[0].max_members
        ? Math.max(0, cap.rows[0].max_members - cap.rows[0].members_count)
        : Infinity;

      // Oldest-first so a group that fills mid-batch admits people fairly.
      // avatar_url rides along for the re-check without a per-row query.
      const pend = await client.query(
        `SELECT jr.id, jr.user_id, u.avatar_url
           FROM group_join_requests jr
           JOIN users u ON u.id = jr.user_id
          WHERE jr.group_id = $1 AND jr.status = 'pending'
          ORDER BY jr.created_at ASC`,
        [id]
      );

      for (const row of pend.rows) {
        if (idSet && !idSet.has(row.id)) continue;
        const hasAvatar = typeof row.avatar_url === 'string' && row.avatar_url.trim().length > 0;
        if (!hasAvatar) { skippedNoAvatar++; continue; } // stays pending
        if (available <= 0) { skippedFull++; continue; }  // stays pending

        // Status guard so a request handled concurrently (single-accept, or a
        // double-submit) is a clean no-op, never a double member/churn bump.
        const upd = await client.query(
          // rejected_count = 0 for the same reason as the single accept: an
          // accepted applicant must not carry a spent attempt that would bar
          // them the day they leave. Stays pending-only here (unlike the single
          // accept) because a bulk "alle annehmen" operates on the pending
          // list — it should never resurrect a rejection the owner never saw.
          `UPDATE group_join_requests
              SET status = 'accepted', rejected_count = 0, reviewed_by = $2,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND status = 'pending'`,
          [row.id, req.userId]
        );
        if (upd.rowCount === 0) continue;
        const ins = await client.query(
          'INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [id, row.user_id, 'member']
        );
        if (ins.rowCount > 0) {
          await client.query(
            `INSERT INTO group_join_counts (group_id, user_id, join_count) VALUES ($1, $2, 1)
              ON CONFLICT (group_id, user_id) DO UPDATE SET join_count = group_join_counts.join_count + 1`,
            [id, row.user_id]
          );
          available -= 1;
        }
        acceptedIds.push(row.id);
        acceptedUserIds.push(row.user_id);
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    // Post-commit fan-out (fire-and-forget) — same signals as a single accept,
    // one per newly-admitted member.
    const io = req.app.get('io');
    for (const uid of acceptedUserIds) {
      sendPushToUser(uid, pushTexts('joinAccepted', { name: gname }), null, `/group/${id}`);
      db.query('SELECT name FROM users WHERE id = $1', [uid])
        .then(r => postSystemMessage(id, SYSTEM_TEXTS.joined(r.rows[0]?.name || 'Jemand'), io, { kind: SYSTEM_KIND.join }).catch(() => {}))
        .catch(() => {});
    }

    res.json({ acceptedIds, accepted: acceptedIds.length, skippedNoAvatar, skippedFull });
  } catch (err) {
    console.error('Error bulk-accepting join requests:', err);
    res.status(500).json({ error: 'Anfragen konnten nicht verarbeitet werden' });
  }
};

// ==========================================
// KICK/REMOVE MEMBER (owner only)
// ==========================================
export const kickMember = async (req, res) => {
  try {
    const { id, userId } = req.params;

    // Verify ownership
    const group = await db.query('SELECT owner_id FROM groups WHERE id = $1', [id]);
    if (group.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(group.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });

    // Cannot kick yourself (owner)
    if (parseInt(userId, 10) === req.userId) {
      return res.status(400).json({ error: 'Du kannst dich nicht selbst entfernen – lösche die Gruppe stattdessen.' });
    }

    const result = await db.query(
      'DELETE FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Nutzer ist kein Mitglied dieser Gruppe' });
    }

    // Neutral departure message (same wording as a voluntary leave) so the
    // roster stays consistent without publicly announcing a removal.
    db.query('SELECT name FROM users WHERE id = $1', [userId])
      .then(r => {
        const name = r.rows[0]?.name || 'Jemand';
        postSystemMessage(id, SYSTEM_TEXTS.left(name), req.app.get('io'), { kind: SYSTEM_KIND.leave }).catch(() => {});
      })
      .catch(() => {});

    // A kick frees a seat too — promote the next waiter (this was missing, so
    // kicking a no-show from a full group never notified the waitlist, even
    // though kicking is exactly how owners of full groups make room).
    promoteFromWaitlist(id).then(promoted => {
      if (promoted) {
        sendPushToUser(promoted.userId, pushTexts('slotFreed', { groupName: promoted.groupName }), null, `/group/${id}`);
      }
    }).catch(() => {});

    // Evict the removed member's live sockets from the chat room so they stop
    // receiving messages immediately — room membership is otherwise only checked
    // at join time, so a kicked member with the chat open kept getting every
    // broadcast until they disconnected. Also nudge their client to leave the UI.
    await evictFromRoom(req.app.get('io'), userId, id);

    res.json({ message: 'Member removed successfully' });
  } catch (err) {
    console.error('Error kicking member:', err);
    res.status(500).json({ error: 'Mitglied konnte nicht entfernt werden' });
  }
};

// ==========================================
// CANCEL GROUP/EVENT (owner only — notifies all members)
// ==========================================
export const cancelGroup = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    // Verify ownership + fetch members in parallel
    const [groupRes, members] = await Promise.all([
      db.query('SELECT owner_id, name FROM groups WHERE id = $1', [id]),
      db.query('SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2', [id, req.userId]),
    ]);
    if (groupRes.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    // Admins may cancel any group too — same reasoning as deleteGroup. Cancel
    // is the softer moderation lever: members are notified with a reason and
    // the history survives, which is often the better answer than deletion.
    {
      const isOwner = Number(groupRes.rows[0].owner_id) === Number(req.userId);
      if (!isOwner) {
        const adm = await db.query('SELECT is_admin FROM users WHERE id = $1', [req.userId]);
        if (!adm.rows[0]?.is_admin) return res.status(403).json({ error: 'Keine Berechtigung' });
      }
    }

    // Mark group as inactive (soft delete)
    await db.query(
      'UPDATE groups SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
      [id]
    );
    invalidatePrefix('groups:');
    invalidatePrefix('map:');
    invalidatePrefix('user_groups:'); // reflect the cancellation in chat lists now

    const groupName = groupRes.rows[0].name;
    const io = req.app?.get('io');

    let notified = 0;
    if (members.rows.length > 0) {
      // Chunked + live-emitting fan-out — shared core (services/entityLifecycle.js).
      // Batch 2: now also PUSHES (localised per recipient). The de() output is the
      // same German string this shipped before, so the in-app row is unchanged.
      const build = pushTexts('eventCancelled', { groupName, reason });
      const de = build('de');
      notified = await notifyCancellationFanout({
        memberIds: members.rows.map(m => m.user_id),
        senderId: req.userId,
        type: 'group_cancelled',
        referenceType: 'group',
        referenceId: id,
        title: de.title,
        body: de.body,
        io,
        pushBuilder: build,
        pushUrl: `/group/${id}`,
      });
    }

    // Report what was actually INSERTED, not the member count — one source of truth.
    res.json({ message: 'Group cancelled and members notified', notified });
  } catch (err) {
    console.error('Error cancelling group:', err);
    res.status(500).json({ error: 'Gruppe konnte nicht deaktiviert werden' });
  }
};

// ==========================================
// JOIN WAITLIST
// ==========================================
export const joinWaitlist = async (req, res) => {
  try {
    const { id } = req.params;

    // Three checks in parallel: group exists, already member, already on waitlist
    const [groupRes, memberCheck, waitlistCheck] = await Promise.all([
      db.query('SELECT members_count, max_members, parent_club_id, is_private FROM groups WHERE id = $1 AND deleted_at IS NULL AND is_active = TRUE', [id]),
      db.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [id, req.userId]),
      db.query('SELECT position FROM group_waitlist WHERE group_id = $1 AND user_id = $2', [id, req.userId]),
    ]);
    if (groupRes.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (memberCheck.rows.length > 0) return res.status(400).json({ error: 'Already a member' });
    if (waitlistCheck.rows.length > 0) {
      return res.json({ message: 'Already on waitlist', position: waitlistCheck.rows[0].position });
    }
    // Same private-club-event gate as joinGroup — otherwise a non-member could
    // waitlist a full private event and get auto-promoted into it.
    {
      const blocked = await clubEventBlockedReason(groupRes.rows[0].parent_club_id, req.userId);
      if (blocked) {
        return res.status(403).json({ error: CLUB_BLOCK_MESSAGE[blocked], code: blocked });
      }
    }

    const g = groupRes.rows[0];

    // The waitlist is the same door as joinGroup, so it carries the same gate.
    // Without it the attempt budget leaks in the worst possible way: a used-up
    // applicant queues on the full private group, promoteFromWaitlist later
    // claims their row (flipping it 'waiting' -> 'notified') and sends them the
    // "Platz frei!" push -- which lands them on a join that 403s. The seat is
    // NOT filled, but their row can never be selected again (the promotion CTE
    // only reads 'waiting'), so that opening is silently consumed and nobody
    // else is ever notified for it. One blocked user could sit at the head of
    // the queue and swallow every seat the group frees.
    if (await usesJoinRequest(g)) {
      const attempt = await loadJoinAttempt(db, id, req.userId);
      if (joinAttemptsExhausted(attempt)) {
        return res.status(403).json(joinBlockedBody());
      }
    }

    if (g.members_count < g.max_members) {
      return res.status(400).json({ error: 'Group not full. Join directly.' });
    }

    // ON CONFLICT: two rapid taps both pass the parallel checks — the loser
    // used to 500 on UNIQUE(group_id, user_id). No row returned = the other
    // tap won; report the existing position.
    const result = await db.query(
      `INSERT INTO group_waitlist (group_id, user_id) VALUES ($1, $2)
       ON CONFLICT (group_id, user_id) DO NOTHING RETURNING position`,
      [id, req.userId]
    );
    if (result.rows.length === 0) {
      const pos = await db.query(
        'SELECT position FROM group_waitlist WHERE group_id = $1 AND user_id = $2',
        [id, req.userId]
      );
      return res.json({ message: 'Already on waitlist', position: pos.rows[0]?.position });
    }

    res.json({ message: 'Added to waitlist', position: result.rows[0].position });
  } catch (err) {
    console.error('Error joining waitlist:', err);
    res.status(500).json({ error: 'Warteliste-Beitritt fehlgeschlagen' });
  }
};

// ==========================================
// LEAVE WAITLIST
// ==========================================
export const leaveWaitlist = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(
      'DELETE FROM group_waitlist WHERE group_id = $1 AND user_id = $2 RETURNING position',
      [id, req.userId]
    );
    if (result.rowCount === 0) {
      return res.status(400).json({ error: 'Not on waitlist' });
    }
    res.json({ message: 'Removed from waitlist' });
  } catch (err) {
    console.error('Error leaving waitlist:', err);
    res.status(500).json({ error: 'Warteliste verlassen fehlgeschlagen' });
  }
};

// ==========================================
// GET WAITLIST FOR A GROUP
// ==========================================
export const getWaitlist = async (req, res) => {
  try {
    const { id } = req.params;
    const group = await db.query('SELECT owner_id FROM groups WHERE id = $1', [id]);
    if (group.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(group.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });
    const result = await db.query(
      `SELECT w.*, u.name, u.avatar_url, u.bio
       FROM group_waitlist w
       JOIN users u ON w.user_id = u.id
       WHERE w.group_id = $1 AND w.status = 'waiting'
       ORDER BY w.position ASC`,
      [id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching waitlist:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET USER'S WAITLIST STATUS FOR A GROUP
// ==========================================
export const getUserWaitlistStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(
      'SELECT * FROM group_waitlist WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );
    if (result.rows.length === 0) {
      return res.json({ on_waitlist: false });
    }
    res.json({
      on_waitlist: true,
      position: result.rows[0].position,
      status: result.rows[0].status
    });
  } catch (err) {
    console.error('Error checking waitlist:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET MEMBER AVATARS FOR CARD DISPLAY
// ==========================================
export const getGroupMemberAvatars = async (req, res) => {
  try {
    const { id } = req.params;
    const limit = Math.min(parseInt(req.query.limit, 10) || 4, 50);

    const group = await db.query('SELECT is_private FROM groups WHERE id = $1', [id]);
    if (group.rows.length === 0) return res.json([]);

    if (group.rows[0].is_private) {
      // Private groups: auth-dependent, no shared cache
      if (!req.userId) return res.json([]);
      const member = await db.query(
        'SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2',
        [id, req.userId]
      );
      if (member.rows.length === 0) return res.json([]);
    } else {
      // Public groups: all users see the same avatars — cache aggressively
      const cacheKey = `avatars:${id}:${limit}`;
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);

      const result = await db.query(
        `SELECT u.id, u.avatar_url, u.name,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS age
         FROM group_members gm
         JOIN users u ON gm.user_id = u.id
         WHERE gm.group_id = $1
         ORDER BY CASE WHEN gm.role = 'owner' THEN 0 ELSE 1 END, gm.joined_at ASC
         LIMIT $2`,
        [id, limit]
      );
      setCached(cacheKey, result.rows, AVATARS_TTL);
      return res.json(result.rows);
    }

    const result = await db.query(
      `SELECT u.id, u.avatar_url, u.name
       FROM group_members gm
       JOIN users u ON gm.user_id = u.id
       WHERE gm.group_id = $1
       ORDER BY CASE WHEN gm.role = 'owner' THEN 0 ELSE 1 END, gm.joined_at ASC
       LIMIT $2`,
      [id, limit]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching avatars:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// INVITE FRIEND TO GROUP (owner only)
// ==========================================
export const inviteMember = async (req, res) => {
  try {
    const { id, friendId } = req.params;

    const group = await db.query('SELECT owner_id, name, max_members, parent_club_id FROM groups WHERE id = $1', [id]);
    if (group.rows.length === 0) return res.status(404).json({ error: 'Gruppe nicht gefunden' });
    if (Number(group.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });

    const g = group.rows[0];

    // Private-club gate on the INVITEE (audit 2026-09-15, finding 4).
    // joinGroup (line ~1162) and joinWaitlist both run this check; invite did
    // not even SELECT parent_club_id, so it was the one entry that walked a
    // non-member straight into a private club's event — with no accept step,
    // so they landed in the roster, the attendee list and the full chat
    // history immediately. Club events are created by any club member, not
    // only the owner, so the inviter need not be privileged either. This is
    // exactly the incident the gate was built for on 2026-08-03 ("a man
    // joining an 'only girls' club's private event").
    //
    // The invitee is checked, not the inviter: the inviter is a member by
    // definition, and it is the invitee's access that is in question. Wording
    // is owner-facing because the owner is who reads it.
    {
      const blocked = await clubEventBlockedReason(g.parent_club_id, friendId);
      if (blocked === 'CLUB_MEMBERS_ONLY') {
        return res.status(403).json({
          error: 'Dein Freund ist kein Mitglied dieses privaten Clubs und kann nicht zum Event eingeladen werden.',
          code: 'CLUB_MEMBERS_ONLY',
        });
      }
      if (blocked) {
        return res.status(403).json({ error: CLUB_BLOCK_MESSAGE[blocked], code: blocked });
      }
    }

    // Friendship + existing-member check can race-safely run outside the txn —
    // friendship status doesn't change between checks, and the (group_id,user_id)
    // PK on group_members blocks duplicates regardless.
    const [friendship, existing] = await Promise.all([
      db.query(
        `SELECT 1 FROM friendships
         WHERE ((requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1))
         AND status = 'accepted'`,
        [req.userId, friendId]
      ),
      // group_members has a composite PK and NO id column — selecting one 42703s
      db.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [id, friendId]),
    ]);
    if (friendship.rows.length === 0) return res.status(403).json({ error: 'Nur Freunde können eingeladen werden' });
    if (existing.rows.length) return res.status(400).json({ error: 'Already a member' });

    // Invited friend must have a profile photo too (Tobi/Tina 2026-08-27).
    // inviteMember inserts membership directly with no accept step, so the
    // invitee never passes the joinGroup avatar gate — this was the last
    // self-service way to become an avatar-less member. Now the universal rule
    // holds for invites as well; the owner is told to ask the friend for a photo.
    if (!(await creatorHasAvatar(friendId))) {
      return res.status(422).json({
        error: 'Dieser Freund hat noch kein Profilbild und kann noch nicht eingeladen werden.',
        requiresAvatar: true,
      });
    }

    // Capacity check + insert inside a transaction with FOR UPDATE so two
    // concurrent invites cannot both pass the count check and both insert,
    // pushing the group over max_members. Mirrors joinGroup / handleJoinRequest.
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        'SELECT members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (locked.rows[0].max_members && locked.rows[0].members_count >= locked.rows[0].max_members) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Group is full' });
      }
      await client.query(
        'INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, friendId, 'member']
      );
      // An invite is the owner saying "I want this person in" — so it clears
      // any spent attempt budget, exactly like accepting a request does. This
      // is also the owner's only recovery path once the undo toast is gone:
      // without the reset, an invited member who later leaves would find
      // themselves barred by a rejection the owner already took back.
      await client.query(
        `UPDATE group_join_requests
            SET status = 'accepted', rejected_count = 0, updated_at = CURRENT_TIMESTAMP
          WHERE group_id = $1 AND user_id = $2`,
        [id, friendId]
      );
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    await db.query(
      `INSERT INTO notifications (user_id, sender_id, type, title, message, reference_type, reference_id)
       VALUES ($1, $2, 'group_invite', $3, $4, 'group', $5)`,
      [friendId, req.userId, `Einladung: ${g.name}`, `Du wurdest zur Gruppe "${g.name}" eingeladen!`, id]
    );
    // Batch 3: the invitee gets a device push too (they're a member already —
    // inviteMember has no accept step — but only learned by opening the app).
    sendPushToUser(friendId, pushTexts('groupInvite', { groupName: g.name }), null, `/group/${id}`);

    res.json({ success: true });
  } catch (err) {
    console.error('Error inviting member:', err);
    res.status(500).json({ error: 'Einladung fehlgeschlagen' });
  }
};

// ── Push helpers (fire-and-forget) ──────────────────────────────────────────
// `deepLink` defaults to the per-group requests page (owner flow). Club
// co-managers are NOT the owner, so getJoinRequests would 403 them there —
// clubController passes '/chats?tab=anfragen' (the aggregated swipe deck) for
// them (Batch 3; plain '/chats' opened the Chats tab until 16.11.2026).
export async function notifyJoinRequest(requesterUserId, recipientUserId, groupName, groupId, deepLink = `/group/${groupId}/requests`) {
  try {
    // Requester name + RECIPIENT's app language in one round trip — the push must
    // read in the recipient's locale, and it should feel like a small win
    // ("leute müssen geil drauf werden, anfragen zu bekommen" — Tobi 2026-07-30).
    const { rows } = await db.query(
      `SELECT r.name AS requester_name, o.locale AS owner_locale
       FROM users r LEFT JOIN users o ON o.id = $2
       WHERE r.id = $1`,
      [requesterUserId, recipientUserId]
    );
    const { title, body } = joinRequestText(rows[0]?.owner_locale, {
      requesterName: rows[0]?.requester_name,
      groupName,
    });
    sendPushToUser(recipientUserId, title, body, deepLink);
  } catch { /* non-critical */ }
}

// Atomically promote the next person off a group/club waitlist when a seat
// frees up (leave or kick). Runs in its own transaction: FOR UPDATE on the
// group row serialises concurrent departures, and the CTE claims exactly one
// 'waiting' row with FOR UPDATE SKIP LOCKED so two parallel promotions pick
// DIFFERENT people and nobody is notified twice. Only promotes when a seat is
// genuinely free (members_count already reflects the departure, which happened
// before this is called). Returns { userId, groupName } or null.
export async function promoteFromWaitlist(groupId) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const g = await client.query(
      'SELECT name, members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
      [groupId]
    );
    if (g.rows.length === 0) { await client.query('ROLLBACK'); return null; }
    const { name, members_count, max_members } = g.rows[0];
    if (max_members && members_count >= max_members) { await client.query('ROLLBACK'); return null; }

    const claim = await client.query(
      `WITH next AS (
         SELECT user_id FROM group_waitlist
         WHERE group_id = $1 AND status = 'waiting'
         ORDER BY position ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE group_waitlist w
       SET status = 'notified', notified_at = CURRENT_TIMESTAMP
       FROM next
       WHERE w.group_id = $1 AND w.user_id = next.user_id
       RETURNING w.user_id`,
      [groupId]
    );
    if (claim.rows.length === 0) { await client.query('ROLLBACK'); return null; }
    const userId = claim.rows[0].user_id;

    await client.query(
      `INSERT INTO notifications (user_id, type, title, message, reference_type, reference_id)
       VALUES ($1, 'waitlist_opening', 'Platz frei!', 'Ein Platz ist in deiner Warteliste-Gruppe frei geworden.', 'group', $2)`,
      [userId, groupId]
    );
    await client.query('COMMIT');
    return { userId, groupName: name || '' };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Wall-clock formatter for lifecycle-edit pushes (Batch 2). groups.date is a
// naive Vienna wall-clock TIMESTAMP; node-postgres builds the JS Date in the
// process-local zone, so getHours()/getDate() read back exactly the stored
// wall-clock regardless of the server zone (Railway=UTC) — the same one-CET
// approximation the reminder cron documents. "12.09. 19:00" for a timed event,
// "12.09." for an all-day one, null for no/invalid date.
export function formatEventWhen(value) {
  if (!value) return null;
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.`;
  const timed = d.getHours() !== 0 || d.getMinutes() !== 0;
  return timed ? `${datePart} ${pad(d.getHours())}:${pad(d.getMinutes())}` : datePart;
}

// True when an incoming date payload names the date a group already stores
// (same wall-clock reading as formatEventWhen): a date-only 'YYYY-MM-DD' on
// the stored day, or a timed value at the stored instant.
export function isSameStoredDate(incoming, stored) {
  if (!stored || incoming === undefined || incoming === null || incoming === '') return false;
  const d = new Date(stored);
  if (isNaN(d.getTime())) return false;
  if (typeof incoming === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(incoming)) {
    const pad = (n) => String(n).padStart(2, '0');
    return incoming === `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  const t = new Date(incoming).getTime();
  return !isNaN(t) && t === d.getTime();
}

// Raising max_members on a full group/club/event frees seats → notify the next
// waiters, exactly ONE per freed seat (never over-notify). promoteFromWaitlist
// only flips waiting→notified (members_count is unchanged until the waiter taps
// join), so the loop is capped at the seat delta. Fire-and-forget from the
// update controllers; basePath deep-links to /group|/club/:id.
export async function promoteWaitlistSeats(groupId, seats, basePath = 'group') {
  let promoted = 0;
  const cap = Math.min(Number(seats) || 0, 100); // guard a pathological raise
  for (let i = 0; i < cap; i++) {
    const p = await promoteFromWaitlist(groupId);
    if (!p) break;
    sendPushToUser(p.userId, pushTexts('slotFreed', { groupName: p.groupName }), null, `/${basePath}/${groupId}`);
    promoted++;
  }
  return promoted;
}

// Force a user's live sockets out of a chat room (used on kick). Room
// membership is otherwise only validated at join time, so without this a
// kicked member keeps receiving every broadcast until they disconnect. Also
// emits `removed_from_group` so the client can leave the chat UI. Best-effort.
export async function evictFromRoom(io, userId, groupId) {
  if (!io) return;
  try {
    const sockets = await io.in(`user_${userId}`).fetchSockets();
    for (const s of sockets) {
      s.leave(String(groupId));
      s.emit('removed_from_group', { groupId: Number(groupId) });
    }
  } catch { /* best-effort */ }
}

// Exported: clubController reuses this for public club joins (basePath 'club'
// deep-links to /club/:id instead of /group/:id).
export async function notifyGroupJoin(joinerUserId, ownerUserId, groupName, groupId, basePath = 'group') {
  try {
    const { rows } = await db.query('SELECT name FROM users WHERE id = $1', [joinerUserId]);
    const name = rows[0]?.name || 'Jemand';
    // Link to the group itself — '/my-groups' is not a real route (the SW
    // opened it on tap and the owner landed on the 404 page).
    sendPushToUser(ownerUserId, pushTexts('newMember', { name, groupName }), null, groupId ? `/${basePath}/${groupId}` : '/chats');
  } catch { /* non-critical */ }
}

// ==========================================
// GET CATEGORIES — 1-hour in-memory cache (categories change rarely)
// ==========================================
let _categoriesCache = null;
let _categoriesCacheExp = 0;

export const getCategories = async (_req, res) => {
  try {
    if (_categoriesCache && Date.now() < _categoriesCacheExp) {
      return res.json(_categoriesCache);
    }
    const result = await db.query('SELECT * FROM categories ORDER BY name ASC');
    _categoriesCache = result.rows;
    _categoriesCacheExp = Date.now() + 60 * 60 * 1000;
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching categories:', err);
    res.status(500).json({ error: 'Kategorien konnten nicht geladen werden' });
  }
};