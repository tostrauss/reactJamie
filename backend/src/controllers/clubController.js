import db from '../config/database.js';
import {
  MAX_JOIN_ATTEMPTS, joinAttemptsExhausted, joinBlockedBody,
} from '../utils/joinAttempts.js';
import { clubAliveSql } from '../utils/clubGate.js';
import { resolveCreateLocation, resolveClubEventLocation } from '../utils/geocode.js';
import { checkTextSafety } from '../config/moderation.js';
import { getCached, setCached, invalidatePrefix, deleteCached } from '../utils/cache.js';
import { postSystemMessage, SYSTEM_TEXTS } from '../utils/systemMessage.js';
import { notifyJoinRequest, notifyGroupJoin, evictFromRoom, creatorHasAvatar, promoteFromWaitlist, promoteWaitlistSeats, formatEventWhen } from './groupController.js';
import { isUserPro } from './subscriptionController.js';
import { sendPushToUser, sendPushToUsers, sendPushToAdmins } from './pushController.js';
import { pushTexts } from '../utils/pushLocale.js';
import { normalizeCategories } from '../utils/normalizeCategories.js';
import { checkImageField } from '../utils/safeUrl.js';
import { createEntityWithOwner, notifyCancellationFanout } from '../services/entityLifecycle.js';
import { attachAttendanceTiers } from '../utils/attendanceTiers.js';
import { CLUB_CARD_SELECT } from '../utils/clubCards.js';
import {
  getDealsForEvents, parseClubDealBody, writeEventClubDeal, CLUB_DEAL_REFUSALS, CLUB_DEALS_UNAVAILABLE,
} from './dealController.js';
import { loadClubForQuota, quotaOf, ticketRule, partnerRequired } from '../utils/clubEventQuota.js';
import { enableAutoMessages, setAutoMessages } from '../utils/clubAutoMessages.js';
import { attachJoinRequestState } from '../utils/clubEventJoinState.js';

const CLUBS_TTL = 30_000; // 30 s
const DISCOVER_EVENTS_KEY = 'discover_events';
const DISCOVER_EVENTS_TTL = 60_000; // 60 s — discover feed needn't be real-time

// Helper to ensure we always target clubs
const CLUB_TYPE = 'club';

// Ticket links are rendered as a tappable button on the event page, so only
// http(s) may pass — a `javascript:` or `data:` URL there would be an XSS
// vector. Returns the cleaned absolute URL, or null when absent/invalid.
// A bare "shop.example.com/tickets" is upgraded to https:// rather than
// rejected, since organisers paste links without a scheme all the time.
export const normalizeTicketUrl = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  return parsed.toString();
};

// Anti-churn cap: a user may join any given club at most this many times
// (counted across leaves via group_join_counts) to stop join/leave spam.
const MAX_CLUB_JOINS = 2;

// A community goes live without human review (22.10.2026), so how many one
// person may found per day is all that stands between a spammer and the
// Entdecken list. Tobi 22.10.: three.
const MAX_COMMUNITIES_PER_DAY = 3;

// Shared club management access. A club has ONE owner (groups.owner_id) plus any
// number of co-managers — members with group_members.role = 'admin'. This powers
// the paid "managed club" cooperation: JAMIE staff and the partner co-manage the
// same club (edit profile, create/delete events, handle join requests, remove
// regular members). DESTRUCTIVE / ownership actions (delete or cancel the club,
// assign/revoke managers) stay owner-only — see those handlers.
//
// Owner is checked first so the common case costs no extra query; the membership
// lookup only runs for non-owners.
const userManagesClub = async (clubId, ownerId, userId) => {
  if (ownerId != null && Number(ownerId) === Number(userId)) return true;
  const r = await db.query(
    "SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2 AND role = 'admin' LIMIT 1",
    [clubId, userId]
  );
  return r.rows.length > 0;
};

// ==========================================
// CREATE CLUB
// ==========================================
// (normalizeCategories moved to utils/normalizeCategories.js — one copy for
// groups AND clubs, imported above.)

export const createClub = async (req, res) => {
  const {
    name,
    description,
    category,
    categories,
    date,
    time,
    location,
    image_url,
    max_members,
    is_private,
    skill_level,
    events_owner_only,
    chat_only_owner,
    club_type
  } = req.body;
  const userId = req.userId;
  // Community vs official club (Tina 22.10.2026). EXPLICIT is load-bearing:
  // only a client that names the type gets the new approval rule. A POST
  // without club_type is an OLD BUNDLE (iOS 1.4.1), whose single "Club
  // gründen" form carries no such choice — it keeps today's behaviour
  // (pending + admin review) instead of silently losing the moderation gate.
  // The row itself is still stored as a community, which is what that form
  // actually creates ("Starte eine dauerhafte Community").
  const explicitClubType = club_type === 'official' || club_type === 'community' ? club_type : null;
  const clubTypeValue = explicitClubType || 'community';
  // Multi-category: `categories` is the full set (max 3, deduped); `category`
  // stays the PRIMARY (= categories[0]) for all single-category code paths.
  const catList = normalizeCategories(categories, category);
  const primaryCategory = catList[0] || category || null;

  if (!userId) return res.status(401).json({ error: 'Nicht autorisiert' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name ist erforderlich' });
  if (name.length > 100) return res.status(400).json({ error: 'Name darf maximal 100 Zeichen lang sein' });
  // Name must contain at least one letter or digit. Tina's call: "ned emoji" —
  // emoji-only names are unreadable in chat lists and unsearchable.
  if (!/[\p{L}\p{N}]/u.test(name)) {
    return res.status(400).json({ error: 'Club-Name muss mindestens einen Buchstaben oder eine Zahl enthalten' });
  }
  if (description && description.length > 2000) return res.status(400).json({ error: 'Beschreibung darf maximal 2.000 Zeichen lang sein' });
  // See utils/safeUrl.js — this field renders to every viewer and had no check.
  {
    const bad = checkImageField(image_url);
    if (bad) return res.status(400).json({ error: bad });
  }

  try {
    // Profile-photo gate (Tina 2026-08-03) — same rule as createGroup.
    if (!(await creatorHasAvatar(userId))) {
      return res.status(403).json({
        error: 'Bitte lade zuerst ein Profilbild hoch, um einen Club zu gründen.',
        requiresAvatar: true,
      });
    }

    // Approval workflow: clubs created by admins are auto-approved.
    // Everyone else lands in the moderation queue until a human approves.
    // Since 22.10.2026 a COMMUNITY goes live at once — "Nur Clubs müssen
    // freigegeben werden" (Tina). What still guards it: the avatar gate above,
    // checkTextSafety, checkImageField, the region gate, the report flow and
    // rejectClub (which takes an already-approved club down together with its
    // events). Moderation moves from before to after publication.
    //
    // Decided HERE, above the moderation call, so the daily cap below can
    // refuse a spammer before we spend a text-moderation request on them.
    const adminCheck = await db.query('SELECT is_admin FROM users WHERE id = $1', [userId]);
    const isAdminOwner = !!adminCheck.rows[0]?.is_admin;
    const approval = (isAdminOwner || explicitClubType === 'community') ? 'approved' : 'pending';

    // Spam brake for the auto-live path: a community skips human review, so
    // founding one needs a ceiling. DELIBERATELY its own, narrower counter
    // instead of createGroup's 10/24h — that one counts EVERY groups row the
    // owner created, club events included, so a promoter running ten events a
    // day could not found a single community while a spammer still got ten
    // unmoderated ones. An official club is not capped here: it waits for an
    // admin anyway.
    if (approval === 'approved' && !isAdminOwner && clubTypeValue === 'community') {
      const recent = await db.query(
        `SELECT COUNT(*)::int AS n FROM groups
          WHERE owner_id = $1 AND type = $2
            AND club_type IS DISTINCT FROM 'official'
            AND created_at > NOW() - INTERVAL '24 hours'`,
        [userId, CLUB_TYPE]
      ).catch((err) => {
        // Pre-migration (42703): count clubs of any type rather than let the
        // cap silently disappear.
        if (err.code !== '42703') throw err;
        return db.query(
          `SELECT COUNT(*)::int AS n FROM groups
            WHERE owner_id = $1 AND type = $2 AND created_at > NOW() - INTERVAL '24 hours'`,
          [userId, CLUB_TYPE]
        );
      });
      if ((recent.rows[0]?.n || 0) >= MAX_COMMUNITIES_PER_DAY) {
        return res.status(429).json({
          error: `Du kannst maximal ${MAX_COMMUNITIES_PER_DAY} Communities pro Tag gründen.`,
          code: 'COMMUNITY_DAILY_LIMIT',
        });
      }
    }

    const textToCheck = [name, description].filter(Boolean).join('\n');
    const { safe, reason } = await checkTextSafety(textToCheck);
    if (!safe) return res.status(422).json({ error: reason });

    // Optional: allow a "next meetup" date for clubs
    let dateTime = date || null;
    if (date && time) {
      dateTime = `${date}T${time}`;
    }

    // Region gate: resolve coords only inside the launch markets, and REJECT a
    // location that resolves OUTSIDE them (see createGroup for the rationale).
    // Unresolvable location → club still created, just without a map pin.
    const geo = await resolveCreateLocation(location);
    if (!geo.ok) {
      return res.status(400).json({ error: 'Dieser Ort liegt außerhalb der verfügbaren Regionen (Österreich, Deutschland, Schweiz, Italien, Frankreich, Spanien).' });
    }
    const coords = geo.coords;

    // Club row + owner membership in ONE transaction (audit risk #10) —
    // shared core in services/entityLifecycle.js.
    const newClub = await createEntityWithOwner(
      `INSERT INTO groups (
        name,
        description,
        type,
        category,
        categories,
        date,
        location,
        image_url,
        max_members,
        is_private,
        skill_level,
        owner_id,
        lat,
        lng,
        approval_status,
        events_owner_only,
        club_type,
        chat_only_owner
      )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [
        name,
        description,
        CLUB_TYPE,
        primaryCategory,
        catList.length ? catList : null,
        dateTime,
        location,
        image_url,
        max_members || 100, // Clubs are larger communities by default
        is_private || false,
        skill_level,
        userId,
        coords?.lat ?? null,
        coords?.lng ?? null,
        approval,
        events_owner_only || false,
        clubTypeValue,
        // The create form has offered „Chat-Schreibrechte“ all along, but the
        // value was dropped here — it only took effect from the edit screen
        // (found 02.12.2026).
        chat_only_owner === true
      ],
      userId
    );

    // Welcome system message — no live broadcast (chat is empty on creation).
    postSystemMessage(newClub.id, SYSTEM_TEXTS.welcomeClub(newClub.name)).catch(() => {});

    // Notify admins a new club is waiting for review — email (existing) AND a
    // device push (Batch 3): the team isn't always in the inbox. Both name
    // the type, like the queue does (Tina 16.11.2026): an official club, or a
    // community from an old bundle (stored 'community', still pending).
    if (approval === 'pending') {
      import('../utils/email.js')
        .then(({ sendAdminClubPendingEmail }) => sendAdminClubPendingEmail?.(newClub, req.userId))
        .catch(() => {});
      sendPushToAdmins(pushTexts('clubPendingAdmin', {
        groupName: newClub.name || '',
        isCommunity: newClub.club_type !== 'official',
      }), null, '/admin');
    }

    invalidatePrefix('clubs:');
    invalidatePrefix('map:');
    res.status(201).json(newClub);
  } catch (err) {
    console.error('Error creating club:', err);
    res.status(500).json({ error: 'Club konnte nicht erstellt werden' });
  }
};

// A club owner must keep seeing their own club while it waits for approval —
// that used to be the reason getClubs keyed its cache per user, at the cost of
// one full cached page per caller (finding 2). Fetching those few rows
// separately is cheap (indexed on owner_id) and uncached, so the big page can
// be shared by everyone.
//
// Prepended rather than spliced into the page: a pending club is the caller's
// own and belongs at the top, and appending inside a LIMIT-ed page would have
// pushed a legitimately-ranked club off the end.
async function withOwnPendingClubs(rows, callerId, callerIsAdmin, clubType = null) {
  if (!callerId || callerIsAdmin) return rows;   // admins already see everything
  try {
    // Must respect the segment, or the owner's pending CLUB turns up in the
    // Communities list. Since 22.10. only an 'official' club can be pending at
    // all, so the community segment legitimately prepends nothing.
    const segment = clubType === 'official'
      ? `AND g.club_type = 'official'`
      : clubType === 'community'
        ? `AND g.club_type IS DISTINCT FROM 'official'`
        : '';
    const { rows: mine } = await db.query(
      `SELECT g.*, u.name AS owner_name, u.avatar_url AS owner_avatar,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS owner_age,
              '[]'::json AS member_previews, FALSE AS is_boosted
         FROM groups g
         LEFT JOIN users u ON u.id = g.owner_id
        WHERE g.owner_id = $1
          AND g.type = 'club'
          AND g.is_active = TRUE
          AND g.approval_status <> 'approved'
          ${segment}
        ORDER BY g.created_at DESC
        LIMIT 20`,
      [callerId]
    );
    if (!mine.length) return rows;
    const seen = new Set(rows.map((r) => r.id));
    return [...mine.filter((m) => !seen.has(m.id)), ...rows];
  } catch (err) {
    // Never fail the listing over the owner's own extra rows.
    console.error('withOwnPendingClubs failed:', err.message);
    return rows;
  }
}

// ==========================================
// GET ALL CLUBS (with filters)
// ==========================================
export const getClubs = async (req, res) => {
  try {
    const { search, category, location, featured, limit, offset } = req.query;
    // Community / Club segment (Tina 22.10.2026). A MISSING param means the
    // caller is an old bundle (iOS 1.4.1) whose single Clubs tab must keep
    // listing both kinds — so no filter at all, exactly as before.
    const clubType = req.query.club_type === 'official' || req.query.club_type === 'community'
      ? req.query.club_type
      : null;

    // Approval gate: non-admin callers only see approved clubs (or their own).
    // A separate /api/admin/clubs/pending lists everything pending for the
    // moderation queue.
    const callerId = req.userId || 0;
    const callerIsAdmin = await db.query('SELECT is_admin FROM users WHERE id = $1', [callerId])
      .then(r => !!r.rows[0]?.is_admin)
      .catch(() => false);

    // Clamp BEFORE building the cache key (audit 2026-09-15, finding 2): the
    // key used the RAW query strings, so `?limit=20`, `?limit=20x`, `?limit=2e1`
    // and `?limit=20%20` were four separate cache entries holding the identical
    // result — 2000 requests/15min per user of free cache-filling.
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

    // The key no longer carries the caller's id. It used to, which meant ONE
    // CACHE ENTRY PER USER per filter combination — each up to 100 rows of
    // `SELECT g.*` plus an 8-person member_previews blob, in a Map with no size
    // cap swept only every 5 minutes. 30k people opening the Clubs tab after a
    // TV spot parked well over a gigabyte that nothing could reclaim in time.
    //
    // Only TWO row sets exist: what an admin sees, and the approved-only set
    // everyone else sees. A caller's own not-yet-approved clubs are merged in
    // separately below, so they are not what forced per-user keying — and they
    // must NOT be cached, because they differ per caller.
    // club_type is part of the key — without it the Communities segment would
    // be served the Clubs segment's cached page (and vice versa).
    const cacheKey = !search && !location
      ? `clubs:${category || ''}:${featured || ''}:${clubType || ''}:${safeLimit}:${safeOffset}:adm${callerIsAdmin ? 1 : 0}`
      : null;
    if (cacheKey) {
      const cached = getCached(cacheKey);
      if (cached) return res.json(await withOwnPendingClubs(cached, callerId, callerIsAdmin, clubType));
    }

    // Built as a function so the whole listing can be retried WITHOUT the
    // pieces that depend on the 22.10.2026 migration (`withSplit`). The server
    // takes traffic before startup migrations finish and a failed step stays
    // failed until the next boot — on this surface that must degrade to the old
    // list, not to a 500 on the Clubs tab.
    const buildQuery = (withSplit) => {
      // Card columns shared with the onboarding club list (utils/clubCards.js).
      let query = CLUB_CARD_SELECT;
      if (withSplit) {
        // "N anstehende Events" on the club row. Walks idx_groups_parent_club.
        query += `,
             (
               SELECT COUNT(*) FROM groups e
                WHERE e.parent_club_id = g.id
                  AND e.type = 'event'
                  AND e.is_active = TRUE
                  AND e.deleted_at IS NULL
                  -- EXACTLY getDiscoverEvents' rule (CURRENT_DATE, and a
                  -- date-less event counts). The row says "3 anstehende
                  -- Events" and its button opens that list: the two must
                  -- never disagree.
                  AND (e.date IS NULL OR e.date >= CURRENT_DATE)
             )::int AS upcoming_events_count,
             f.position AS featured_position`;
      }
      query += `
      FROM groups g
      LEFT JOIN users u ON g.owner_id = u.id`;
      // The admin-curated order (featured_clubs, AdminFeaturedClubsSection) is
      // the first sort key — Tina 13.10.2026: "die Reihenfolge stimmt nicht".
      if (withSplit) query += `
      LEFT JOIN featured_clubs f ON f.club_id = g.id`;
      query += `
      WHERE g.is_active = TRUE
        AND g.type = $1
        ${callerIsAdmin ? '' : "AND g.approval_status = 'approved'"}
    `;
      const params = [CLUB_TYPE];
      let paramIndex = 2;

      if (withSplit && clubType === 'official') {
        query += ` AND g.club_type = 'official'`;
      } else if (withSplit && clubType === 'community') {
        // IS DISTINCT FROM is NULL-safe: a club the backfill has not reached
        // yet (or one an old replica inserted mid-deploy) still counts as a
        // community — the fail-open side of the nullable column.
        query += ` AND g.club_type IS DISTINCT FROM 'official'`;
      }
      if (search) {
        query += ` AND (g.name ILIKE $${paramIndex} OR g.description ILIKE $${paramIndex})`;
        params.push(`%${search}%`);
        paramIndex++;
      }
      if (category) {
        // OR-match: a club appears under any of its categories (multi-category),
        // falling back to the primary `category` for rows without an array.
        query += ` AND (g.category ILIKE $${paramIndex} OR $${paramIndex} = ANY(g.categories))`;
        params.push(category);
        paramIndex++;
      }
      if (location) {
        query += ` AND g.location ILIKE $${paramIndex++}`;
        params.push(`%${location}%`);
      }
      if (featured === 'true') {
        query += ` AND g.is_featured = TRUE`;
      }

      // Boosted clubs stay at position 1 — Pro SELLS that spot as "Immer ganz
      // oben in der Entdecken-Liste" (pro.features.topPlacementDesc), so the
      // admin's curation ranks BELOW it, not above. Then featured_clubs in the
      // order an admin saved (Tina 13.10.2026: "die Reihenfolge stimmt nicht"),
      // then the liveliest, then newest. `g.id DESC` is not cosmetic: without a
      // total order, LIMIT/OFFSET paging can repeat or skip a row across page
      // boundaries (same fix as the Gruppen feed).
      query += withSplit
        ? ` ORDER BY is_boosted DESC, (f.position IS NULL), f.position ASC,
                     g.members_count DESC NULLS LAST, g.created_at DESC, g.id DESC`
        : ` ORDER BY is_boosted DESC, g.created_at DESC`;

      query += ` LIMIT $${paramIndex++}`;
      params.push(safeLimit);
      if (safeOffset > 0) {
        query += ` OFFSET $${paramIndex++}`;
        params.push(safeOffset);
      }
      return { query, params };
    };

    let result;
    let fellBack = false;
    try {
      const { query, params } = buildQuery(true);
      result = await db.query(query, params);
    } catch (err) {
      // 42P01 undefined table / 42703 undefined column = the migration has not
      // run on this database yet. Anything else is a real error.
      if (err.code !== '42P01' && err.code !== '42703') throw err;
      console.warn('[clubs] club_type/featured_clubs not available yet — serving the unsplit list:', err.message);
      fellBack = true;
      const { query, params } = buildQuery(false);
      result = await db.query(query, params);
    }
    // Cache the SHARED set, then merge the caller's own pending clubs on top.
    // Merging after the cache write is what keeps the entry caller-independent.
    // A fallback page is NEVER cached: it ignores club_type, so caching it
    // under the segment's key would pin the wrong list for a full TTL.
    if (cacheKey && !fellBack) setCached(cacheKey, result.rows, CLUBS_TTL);
    // `fellBack` means club_type does not exist yet — the segment filter in
    // withOwnPendingClubs would throw on it, so ask for the unsegmented set.
    res.json(await withOwnPendingClubs(result.rows, callerId, callerIsAdmin, fellBack ? null : clubType));
  } catch (err) {
    console.error('Error fetching clubs:', err);
    res.status(500).json({ error: 'Clubs konnten nicht geladen werden' });
  }
};

// ==========================================
// GET SINGLE CLUB BY ID
// ==========================================
export const getClubById = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(
      `SELECT g.*, u.name as owner_name, u.avatar_url as owner_avatar,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS owner_age
       FROM groups g
       LEFT JOIN users u ON g.owner_id = u.id
       WHERE g.id = $1 AND g.type = $2`,
      [id, CLUB_TYPE]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Club not found' });
    }

    const club = result.rows[0];

    // Visibility gate (22.10.2026). This endpoint filtered on NOTHING but the
    // id, so a club awaiting review — or one a moderator had rejected, or soft-
    // deleted — was fully readable by anyone holding the link, guests included.
    // Who may still see a non-approved club: its owner, its members (someone
    // who joined before a takedown keeps read access rather than having the
    // page vanish mid-conversation) and app admins moderating it.
    // Everyone else, and every guest, gets the same 404 as a club that is not
    // there. deleted_at is absolute: a deleted club is gone for everyone.
    const isLive = club.deleted_at === null
      && club.is_active === true
      && club.approval_status === 'approved';
    if (!isLive) {
      if (!req.userId || club.deleted_at !== null) {
        return res.status(404).json({ error: 'Club not found' });
      }
      const [own, mem, adm] = await Promise.all([
        Promise.resolve(Number(club.owner_id) === Number(req.userId)),
        db.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2 LIMIT 1', [id, req.userId])
          .then((r) => r.rows.length > 0).catch(() => false),
        db.query('SELECT is_admin FROM users WHERE id = $1', [req.userId])
          .then((r) => !!r.rows[0]?.is_admin).catch(() => false),
      ]);
      if (!own && !mem && !adm) {
        return res.status(404).json({ error: 'Club not found' });
      }
    }

    if (req.userId) {
      const [memberCheck, favCheck, requestCheck, waitlistCheck] = await Promise.all([
        db.query('SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2', [id, req.userId]),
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
      club.is_member = memberCheck.rows.length > 0;
      // Co-manager flag: owner OR a member promoted to role='admin'. The client
      // uses this to show the manage gear + edit access to managers, not just
      // the owner. (owner_id comes from the SELECT g.* above.)
      club.my_role = memberCheck.rows[0]?.role || null;
      club.is_manager = Number(club.owner_id) === Number(req.userId) || memberCheck.rows[0]?.role === 'admin';
      club.is_favorite = favCheck.rows.length > 0;
      club.join_request_status = requestCheck.rows[0]?.status || null;
      // Same scope as joinClub gate: only a PRIVATE club has an attempt budget,
      // so a club flipped public must not keep a dead disabled button.
      club.join_request_blocked = !!club.is_private
        && joinAttemptsExhausted(requestCheck.rows[0]);
      club.waitlist_status = waitlistCheck.rows[0]?.status || null;
      club.waitlist_position = waitlistCheck.rows[0]?.position || null;
    }

    res.json(club);
  } catch (err) {
    console.error('Error fetching club:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// UPDATE CLUB (owner only)
// ==========================================
export const updateClub = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name,
      description,
      category,
      categories,
      date,
      location,
      image_url,
      max_members,
      is_private,
      skill_level,
      events_owner_only,
      chat_only_owner,
      category_label
    } = req.body;
    // Multi-category: catList = full set; category column tracks the primary.
    // Empty (neither sent) → null params → COALESCE keeps existing values.
    const catList = normalizeCategories(categories, category);

    if (name !== undefined && name.length > 100) return res.status(400).json({ error: 'Name darf maximal 100 Zeichen lang sein' });
    if (name !== undefined && !/[\p{L}\p{N}]/u.test(name)) {
      return res.status(400).json({ error: 'Club-Name muss mindestens einen Buchstaben oder eine Zahl enthalten' });
    }
    if (description !== undefined && description.length > 2000) return res.status(400).json({ error: 'Beschreibung darf maximal 2.000 Zeichen lang sein' });
    // Free-text category line shown in the Clubs list ("Sport · Laufclub").
    // Short on purpose: it has to fit one line next to the club name.
    if (category_label !== undefined && category_label !== null
        && (typeof category_label !== 'string' || category_label.length > 60)) {
      return res.status(400).json({ error: 'Kategorie darf maximal 60 Zeichen lang sein' });
    }
    {
      const bad = checkImageField(image_url);
      if (bad) return res.status(400).json({ error: bad });
    }

    // Normalize empty-string date to null. Frontend sends "" when the club has
    // no date set, but Postgres `''::timestamp` throws invalid-input — we want
    // null so COALESCE keeps the existing column value untouched.
    const dateValue = date === '' ? null : date;

    const club = await db.query(
      'SELECT owner_id, max_members, date, location, name FROM groups WHERE id = $1 AND type = $2',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    // Owner OR co-manager (role='admin') may edit the club profile. userManagesClub
    // casts to Number internally (req.userId from JWT may be a string).
    if (!(await userManagesClub(id, club.rows[0].owner_id, req.userId))) {
      return res.status(403).json({ error: 'Keine Berechtigung' });
    }

    const textToCheck = [name, description, category_label].filter(Boolean).join('\n');
    if (textToCheck) {
      const { safe, reason } = await checkTextSafety(textToCheck);
      if (!safe) return res.status(422).json({ error: reason });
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

    const result = await db.query(
      `UPDATE groups
       SET name = COALESCE($1, name),
           description = COALESCE($2, description),
           category = COALESCE($3, category),
           categories = COALESCE($16, categories),
           date = COALESCE($4, date),
           location = COALESCE($5, location),
           image_url = COALESCE($6, image_url),
           max_members = COALESCE($7, max_members),
           is_private = COALESCE($8, is_private),
           skill_level = COALESCE($9, skill_level),
           events_owner_only = COALESCE($14, events_owner_only),
           chat_only_owner = COALESCE($15, chat_only_owner),
           -- '' clears the line, NULL (field not sent) keeps it. Appended as
           -- the LAST placeholder so none of the existing $n pins move, and
           -- cast explicitly: a param used only inside a CASE otherwise fails
           -- with "could not determine data type" (the 30.09. ticket_url bug).
           category_label = CASE WHEN $17::text IS NULL THEN category_label
                                 WHEN btrim($17::text) = '' THEN NULL
                                 ELSE btrim($17::text) END,
           lat = CASE WHEN $5 IS NOT NULL THEN $12 ELSE lat END,
           lng = CASE WHEN $5 IS NOT NULL THEN $13 ELSE lng END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $10 AND type = $11
       RETURNING *`,
      [
        name,
        description,
        catList.length ? catList[0] : null,
        dateValue,
        location,
        image_url,
        max_members,
        is_private,
        skill_level,
        id,
        CLUB_TYPE,
        latUpdate,
        lngUpdate,
        events_owner_only ?? null,
        chat_only_owner ?? null,
        catList.length ? catList : null,
        category_label ?? null
      ]
    );

    invalidatePrefix('clubs:');
    invalidatePrefix('map:');
    // The Discover-events feed embeds each event's club_name + is_private — a
    // club rename or privacy flip must bust it too, or the events feed shows the
    // stale club name/visibility for up to 60s.
    invalidatePrefix(DISCOVER_EVENTS_KEY);
    invalidatePrefix('groups:'); // clubs also appear in the public groups feed

    // Batch 2: cap raised → free seats → promote that many waiters (fire-and-forget).
    const beforeMax = club.rows[0].max_members;
    const afterMax = result.rows[0]?.max_members;
    if (afterMax && beforeMax && Number(afterMax) > Number(beforeMax)) {
      promoteWaitlistSeats(id, Number(afterMax) - Number(beforeMax), 'club')
        .catch(err => console.error('waitlist promote failed:', err.message));
    }

    // Batch 3: next-meetup date or location moved → tell members (mirrors the
    // updateGroup edit-notify). Clubs aren't weekly-recurring, so a date here is
    // the next meetup. Fire-and-forget.
    const cBefore = club.rows[0];
    const cAfter = result.rows[0];
    const cts = (d) => (d ? new Date(d).getTime() : null);
    const cDateChanged = cts(cBefore.date) !== cts(cAfter?.date);
    const cLocChanged = (cBefore.location || '') !== (cAfter?.location || '');
    if (cAfter && (cLocChanged || cDateChanged)) {
      (async () => {
        const mem = await db.query('SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2', [id, req.userId]);
        const ids = mem.rows.map(r => r.user_id);
        if (!ids.length) return;
        const build = pushTexts('eventEdited', {
          groupName: cAfter.name,
          when: cDateChanged ? formatEventWhen(cAfter.date) : null,
          location: cLocChanged ? cAfter.location : null,
        });
        const de = build('de');
        await notifyCancellationFanout({
          memberIds: ids, senderId: req.userId, type: 'club_updated',
          referenceType: 'club', referenceId: id, title: de.title, body: de.body,
          io: req.app?.get('io'), pushBuilder: build, pushUrl: `/club/${id}`,
        });
      })().catch(err => console.error('club-edit notify failed:', err.message));
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error updating club:', err);
    // Log the details server-side only — err.message/err.code expose raw
    // Postgres constraint/column names to the client (no other controller
    // echoes them).
    res.status(500).json({ error: 'Club konnte nicht aktualisiert werden' });
  }
};

// ==========================================
// DELETE CLUB (owner only)
// ==========================================
export const deleteClub = async (req, res) => {
  try {
    const { id } = req.params;

    // Platform admins may delete any club, exactly like deleteGroup — the
    // admin takedown button on the report card and the club page both route
    // here, and without this they would 403 for everyone but the owner.
    //
    // `users.is_admin` is the PLATFORM flag. Deliberately not
    // `group_members.role = 'admin'`, which is a club CO-MANAGER — a different
    // thing wearing the same word. A co-manager may edit and create events;
    // deleting the club stays with its owner and the platform team.
    const club = await db.query(
      `SELECT g.owner_id, g.name,
              (SELECT is_admin FROM users WHERE id = $3) AS caller_is_admin
         FROM groups g WHERE g.id = $1 AND g.type = $2 AND g.deleted_at IS NULL`,
      [id, CLUB_TYPE, req.userId]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    {
      const isOwner = Number(club.rows[0].owner_id) === Number(req.userId);
      const isAdmin = !!club.rows[0].caller_is_admin;
      if (!isOwner && !isAdmin) return res.status(403).json({ error: 'Keine Berechtigung' });
      if (isAdmin && !isOwner) {
        console.log(`[admin] user ${req.userId} deleted club ${id} ("${club.rows[0].name}")`);
      }
    }

    // Members to notify (except the owner), read before the soft-delete.
    const members = await db.query(
      'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2', [id, req.userId]
    );

    // Soft delete — preserves messages, reviews, and member history.
    // Mirrors deleteGroup behaviour so audit trails are recoverable.
    await db.query('UPDATE groups SET deleted_at = NOW(), is_active = FALSE WHERE id = $1', [id]);
    invalidatePrefix('clubs:');
    invalidatePrefix('map:');
    // Chat-list + discover caches: drop the deleted club from every member's
    // "Chats" and from the public Events feed immediately (queries already
    // filter deleted_at — this removes the cache-staleness window).
    invalidatePrefix('user_groups:');
    invalidatePrefix(DISCOVER_EVENTS_KEY);
    // The club itself AND its events sit in the Gruppen feed — the events stay
    // is_active (only the club row is soft-deleted), so the feed's live
    // parent-club check is what removes them and it must not serve a stale page.
    invalidatePrefix('groups:');

    // Batch 2 (2026-09-07): tell members the club is gone (in-app + socket +
    // push) — same class as cancelClub. /notifications, not the 404-ing club.
    if (members.rows.length > 0) {
      const build = pushTexts('clubClosed', { groupName: club.rows[0].name });
      const de = build('de');
      notifyCancellationFanout({
        memberIds: members.rows.map(m => m.user_id),
        senderId: req.userId,
        type: 'club_deleted',
        referenceType: 'club',
        referenceId: id,
        title: de.title,
        body: de.body,
        io: req.app?.get('io'),
        pushBuilder: build,
        pushUrl: '/notifications',
      }).catch(err => console.error('club-delete notify failed:', err.message));
    }

    res.json({ message: 'Club deleted successfully' });
  } catch (err) {
    console.error('Error deleting club:', err);
    res.status(500).json({ error: 'Club konnte nicht gelöscht werden' });
  }
};

// ==========================================
// JOIN CLUB
// ==========================================
export const joinClub = async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body;

    // Reject messages from non-members early
    if (message && (typeof message !== 'string' || message.length > 500)) {
      return res.status(400).json({ error: 'Nachricht darf maximal 500 Zeichen lang sein' });
    }

    // approval_status + is_active belong in the lookup, not after it: this
    // checked deleted_at ONLY, so a club shared by direct link was joinable
    // while it sat in the moderation queue — and stayed joinable after a
    // moderator REJECTED it (rejectClub sets is_active = FALSE and leaves the
    // row). 404, like any other club that is not there for this caller.
    const clubResult = await db.query(
      `SELECT id, is_private, owner_id, name FROM groups
        WHERE id = $1 AND type = $2 AND deleted_at IS NULL
          AND is_active = TRUE AND approval_status = 'approved'`,
      [id, CLUB_TYPE]
    );
    if (clubResult.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    const clubRow = clubResult.rows[0];
    const isPrivate = clubRow.is_private;

    const existing = await db.query(
      'SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );
    // Codes on the refusals below (2026-10): the onboarding club page maps
    // them to its button states, and serverErrorMessage translates them
    // (errors.<CODE>) — 'Already a member' / 'Club is full' were English in
    // every locale. The sentences stay as the fallback for older bundles.
    if (existing.rows.length > 0) return res.status(400).json({ error: 'Already a member', code: 'ALREADY_MEMBER' });

    // Profile-photo gate on JOIN (Tina/Tobi meeting 2026-08-04) — mirrors
    // joinGroup; was UX-only before, now enforced server-side.
    if (!(await creatorHasAvatar(req.userId))) {
      return res.status(403).json({
        error: 'Bitte lade zuerst ein Profilbild hoch, um beizutreten.',
        requiresAvatar: true,
      });
    }

    // Anti-churn: a user may join any given club at most MAX_CLUB_JOINS times.
    // The counter persists across leaves (group_members rows are deleted on
    // leave), so constant join/leave spam — which floods the chat with
    // beigetreten/verlassen system messages — is capped. Checked here so it
    // blocks both a public join and a new private join-request.
    const jc = await db.query(
      'SELECT join_count FROM group_join_counts WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );
    if ((jc.rows[0]?.join_count || 0) >= MAX_CLUB_JOINS) {
      return res.status(403).json({
        error: 'Du bist diesem Club bereits zweimal beigetreten und kannst ihm nicht erneut beitreten.',
        code: 'JOIN_CAP_REACHED',
      });
    }

    if (isPrivate) {
      // Reads the row, not just "is there a pending one". The old query was
      // `SELECT 1 ... AND status = 'pending'`, which pins the status in the
      // WHERE and so could not observe a rejected row at all - the club path
      // was structurally blind to the very state the attempt budget is about,
      // while the group path a few hundred lines away already selected status.
      const existingReq = await db.query(
        `SELECT status, rejected_count FROM group_join_requests
          WHERE group_id = $1 AND user_id = $2`,
        [id, req.userId]
      );
      if (existingReq.rows[0]?.status === 'pending') {
        return res.status(400).json({ error: 'Beitrittsanfrage bereits ausstehend', code: 'JOIN_REQUEST_PENDING' });
      }
      if (joinAttemptsExhausted(existingReq.rows[0])) {
        return res.status(403).json(joinBlockedBody());
      }

      // UPSERT: a prior rejected/withdrawn request leaves a row with the same
      // (group_id, user_id) — a plain INSERT then hits the unique constraint
      // and 500s forever. Reset it to pending instead (mirrors joinGroup).
      const upserted = await db.query(
        `INSERT INTO group_join_requests (group_id, user_id, message)
         VALUES ($1, $2, $3)
         ON CONFLICT (group_id, user_id)
         DO UPDATE SET status = 'pending', message = $3, updated_at = CURRENT_TIMESTAMP
               WHERE group_join_requests.rejected_count < $4`,
        [id, req.userId, message || null, MAX_JOIN_ATTEMPTS]
      );
      // Enforced by the write itself, so a concurrent double-tap cannot race
      // past the check above. `=== 0` and not `!rowCount`: a DB double that
      // returns no rowCount must not read as a refusal.
      if (upserted.rowCount === 0) {
        return res.status(403).json(joinBlockedBody());
      }
      // Notify the club owner about the new request (fire-and-forget)
      if (clubRow.owner_id && Number(clubRow.owner_id) !== Number(req.userId)) {
        notifyJoinRequest(req.userId, clubRow.owner_id, clubRow.name || '', id).catch(() => {});
        // Same badge-staleness fix as joinGroup: bust the OWNER's cached
        // pending_request_count and ping their personal room (2026-08-04).
        deleteCached(`user_groups:${clubRow.owner_id}`);
        req.app.get('io')?.to(`user_${clubRow.owner_id}`).emit('join_request_update', {
          group_id: Number(id),
          group_name: clubRow.name,
        });
      }
      // Batch 3: co-managers (role='admin') review club requests too (the
      // Anfragen tab scopes to owned OR co-managed) — notify them as well, but
      // deep-link to the deck: getJoinRequests 403s a non-owner on the
      // per-group requests page. ?tab=anfragen since 16.11.2026 — plain
      // /chats landed on the Chats tab, one tap short of the request (every
      // bundle since 04.08. knows the tab). Fire-and-forget; their chat-list
      // badge is busted too.
      db.query(`SELECT user_id FROM group_members WHERE group_id = $1 AND role = 'admin' AND user_id != $2`, [id, req.userId])
        .then(r => {
          for (const m of r.rows) {
            notifyJoinRequest(req.userId, m.user_id, clubRow.name || '', id, '/chats?tab=anfragen').catch(() => {});
            deleteCached(`user_groups:${m.user_id}`);
            req.app.get('io')?.to(`user_${m.user_id}`).emit('join_request_update', {
              group_id: Number(id), group_name: clubRow.name,
            });
          }
        })
        .catch(() => {});
      return res.json({ message: 'Join request sent', status: 'pending' });
    }

    // Public join — enforce capacity inside a transaction so concurrent joins
    // can never both pass the members_count check and exceed max_members.
    let didJoin = false;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const cap = await client.query(
        'SELECT members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (cap.rows[0].max_members && cap.rows[0].members_count >= cap.rows[0].max_members) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Club is full', code: 'CLUB_FULL' });
      }
      const memberIns = await client.query(
        'INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, req.userId, 'member']
      );
      // Bump the persistent join counter ONLY on a real insert. A concurrent
      // double-tap's second request no-ops here (ON CONFLICT DO NOTHING) but
      // would otherwise still bump the counter — double-counting one join and,
      // with MAX_CLUB_JOINS=2, locking the user out after a single later leave.
      if (memberIns.rowCount > 0) {
        await client.query(
          `INSERT INTO group_join_counts (group_id, user_id, join_count)
           VALUES ($1, $2, 1)
           ON CONFLICT (group_id, user_id)
           DO UPDATE SET join_count = group_join_counts.join_count + 1`,
          [id, req.userId]
        );
      }
      didJoin = memberIns.rowCount > 0;
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    // Notify the club owner about the new member (fire-and-forget) — mirrors
    // the public group join; before this, only PRIVATE club join-requests ever
    // pushed and a public join was silent (Tina 2026-08-02). Gated on a real
    // join so a double-tap doesn't double-notify the owner.
    if (didJoin && clubRow.owner_id && Number(clubRow.owner_id) !== Number(req.userId)) {
      notifyGroupJoin(req.userId, clubRow.owner_id, clubRow.name || '', id, 'club').catch(() => {});
    }

    res.json({ message: 'Joined club successfully', status: 'joined' });
  } catch (err) {
    console.error('Error joining club:', err);
    res.status(500).json({ error: 'Beitritt fehlgeschlagen' });
  }
};

// ==========================================
// LEAVE CLUB
// ==========================================
export const leaveClub = async (req, res) => {
  try {
    const { id } = req.params;

    const club = await db.query(
      'SELECT owner_id FROM groups WHERE id = $1 AND type = $2',
      [id, CLUB_TYPE]
    );
    if (club.rows.length > 0 && Number(club.rows[0].owner_id) === Number(req.userId)) {
      return res.status(400).json({
        error: 'Als Ersteller kannst du den Club nicht verlassen – lösche ihn stattdessen.'
      });
    }

    const result = await db.query(
      'DELETE FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );

    if (result.rowCount === 0) {
      return res.status(400).json({ error: 'Not a member of this club' });
    }

    // A seat just opened — clubs have waitlists too (getClubById serves
    // waitlist_status/position), but only the GROUP leave/kick handlers ever
    // promoted; club-side departures left waiters at "waiting" forever.
    promoteFromWaitlist(id).then(promoted => {
      if (promoted) {
        sendPushToUser(promoted.userId, pushTexts('slotFreed', { groupName: promoted.groupName }), null, `/club/${id}`);
      }
    }).catch(() => {});
    deleteCached('user_groups:' + req.userId);

    res.json({ message: 'Left club successfully' });
  } catch (err) {
    console.error('Error leaving club:', err);
    res.status(500).json({ error: 'Verlassen fehlgeschlagen' });
  }
};

// ==========================================
// TOGGLE CLUB FAVORITE
// ==========================================
export const toggleClubFavorite = async (req, res) => {
  try {
    const { id } = req.params;

    // Ensure the club exists and is a club
    const club = await db.query(
      'SELECT id FROM groups WHERE id = $1 AND type = $2',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) {
      return res.status(404).json({ error: 'Club not found' });
    }

    const existing = await db.query(
      'SELECT * FROM group_favorites WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );

    if (existing.rows.length > 0) {
      await db.query(
        'DELETE FROM group_favorites WHERE group_id = $1 AND user_id = $2',
        [id, req.userId]
      );
      return res.json({ favorited: false, message: 'Removed from favorites' });
    }

    // ON CONFLICT: double-tap race — the loser used to 500 on the PK.
    await db.query(
      'INSERT INTO group_favorites (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [id, req.userId]
    );
    res.json({ favorited: true, message: 'Added to favorites' });
  } catch (err) {
    console.error('Error toggling club favorite:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET USER FAVORITE CLUBS
// ==========================================
export const getUserFavoriteClubs = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT g.*, u.name as owner_name, u.avatar_url as owner_avatar
       FROM group_favorites gf
       JOIN groups g ON gf.group_id = g.id
       LEFT JOIN users u ON g.owner_id = u.id
       WHERE gf.user_id = $1 AND g.type = $2
         AND g.deleted_at IS NULL
         AND g.is_active = TRUE
       ORDER BY gf.created_at DESC`,
      [req.userId, CLUB_TYPE]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching favorite clubs:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET CLUB MEMBERS
// ==========================================
export const getClubMembers = async (req, res) => {
  try {
    const { id } = req.params;

    // Ensure this is a club AND read is_private together — saves a round trip.
    const club = await db.query(
      'SELECT id, is_private, owner_id FROM groups WHERE id = $1 AND type = $2 AND deleted_at IS NULL',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) {
      return res.status(404).json({ error: 'Club not found' });
    }

    // Privacy gate: roster of a private club is hidden from non-members.
    // Public clubs (the default) let any authenticated user see the roster
    // so the ClubDetail page works while browsing before joining.
    if (club.rows[0].is_private) {
      const member = await db.query(
        'SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2',
        [id, req.userId]
      );
      if (member.rows.length === 0) return res.status(403).json({ error: 'Keine Berechtigung' });
    }

    const result = await db.query(
      `SELECT u.id, u.name, u.avatar_url, u.bio, u.location, u.is_trusted_user,
              gm.role, gm.joined_at,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS age
       FROM group_members gm
       JOIN users u ON gm.user_id = u.id
       WHERE gm.group_id = $1
         -- Hide blocked users from each other (bidirectional).
         AND u.id NOT IN (
           SELECT CASE WHEN requester_id = $2 THEN addressee_id ELSE requester_id END
           FROM friendships
           WHERE status = 'blocked' AND (requester_id = $2 OR addressee_id = $2)
         )
       ORDER BY CASE WHEN gm.role = 'owner' THEN 0 ELSE 1 END, gm.joined_at ASC`,
      [id, req.userId]
    );
    const total = result.rows.length;

    // Pro gate — mirrors getGroupMembers: the full roster BEFORE joining is a
    // PRO FEATURE. A non-member without Pro gets the first 3 + total + gated
    // flag (the frontend renders the rest as a locked Pro upsell). Never
    // gated: every MEMBER (Tobi, 2026-10-22 — reverses the 2026-09-21 rule
    // that gated members too), the club OWNER, CO-MANAGERS (role='admin') and
    // platform admins. Privacy (private club → 403 for outsiders) was handled
    // above, so on a private club everyone who gets this far sees everyone.
    const memberRow = (await db.query(
      'SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    )).rows[0];
    const callerIsMember = !!memberRow;
    const callerIsOwner = req.userId != null &&
      Number(club.rows[0].owner_id) === Number(req.userId);
    const callerIsManager = memberRow?.role === 'admin';
    const callerIsPro = req.userId ? await isUserPro(req.userId) : false;
    const gateApplies = !callerIsPro && !callerIsOwner && !callerIsManager && !callerIsMember;
    let callerIsAdmin = false;
    if (gateApplies && req.userId) {
      const adm = await db.query('SELECT is_admin FROM users WHERE id = $1', [req.userId]);
      callerIsAdmin = !!adm.rows[0]?.is_admin;
    }
    if (gateApplies && !callerIsAdmin) {
      const preview = result.rows.slice(0, 3).map(m => ({
        id: m.id,
        name: m.name,
        avatar_url: m.avatar_url,
        age: m.age,
        is_trusted_user: m.is_trusted_user,
      }));
      // Abzeichen-Stufe: whitelist first, then attach (see getGroupMembers).
      await attachAttendanceTiers(db, preview);
      return res.json({
        members: preview,
        total_count: total,
        gated: true,
      });
    }
    res.json({ members: await attachAttendanceTiers(db, result.rows), total_count: total, gated: false });
  } catch (err) {
    console.error('Error fetching club members:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET USER'S CLUBS
// ==========================================
// Home's „Meine Clubs/Meine Communities“ — and, since 16.11.2026, the
// profile's „Clubs & Communities“ bubbles (Tina, PR2/PR3). For the bubbles
// only ADDITIVE fields; Home and old bundles read g.* + role, and the order
// stays newest-first (the profile sorts on the client):
//   is_own                 the caller owns it → always left, never sorted
//   joined_at              newest-first among the never-sorted
//   profile_position       the caller's own order (setMyClubOrder), NULL = never sorted
//   pending_request_count  open requests, own clubs only → the coral counter
// Rejected or closed clubs still come along (g.approval_status / is_active),
// as Home always had them; the profile filters them itself.
// Before the migration (42703) profile_position reads as NULL.
const userClubsSql = (withPosition) => `
      SELECT g.*, u.name as owner_name, gm.role,
             gm.joined_at,
             ${withPosition ? 'gm.profile_position' : 'NULL::smallint AS profile_position'},
             (g.owner_id = $1) AS is_own,
             CASE WHEN g.owner_id = $1
                  THEN (SELECT COUNT(*)::int FROM group_join_requests jr
                         WHERE jr.group_id = g.id AND jr.status = 'pending')
                  ELSE 0 END AS pending_request_count
       FROM group_members gm
       JOIN groups g ON gm.group_id = g.id
       LEFT JOIN users u ON g.owner_id = u.id
       WHERE gm.user_id = $1 AND g.type = $2
         AND g.deleted_at IS NULL
       ORDER BY gm.joined_at DESC`;

export const getUserClubs = async (req, res) => {
  try {
    const result = await db.query(userClubsSql(true), [req.userId, CLUB_TYPE]).catch((err) => {
      if (err.code !== '42703') throw err;
      return db.query(userClubsSql(false), [req.userId, CLUB_TYPE]);
    });
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching user clubs:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// PUT /api/users/me/clubs/order  body: { clubIds: number[] }
// ==========================================
// „Sortieren“ in the own profile (Tina 16.11.2026, PR3): the clubs the caller
// JOINED, in the order the bubbles show them. The array IS the order and
// replaces the old one; [] forgets it. Own clubs stay fixed on the left and
// ids of clubs the caller is not in change nothing — both are skipped
// silently, so the client may send its whole bubble row. Gaps that leaves in
// the numbering are harmless: only the order counts. ONE transaction, answered
// with the list exactly as GET /clubs/user/joined returns it, read back before
// the commit. Two devices saving at once: the last save wins.
export const MAX_PROFILE_CLUB_ORDER = 200;
// Postgres INTEGER bound: a larger id would fail the int[] cast as a 500.
const PG_INT_MAX = 2147483647;

/**
 * Like featuredClubController.parseClubIds, with the profile's own ceiling:
 * an array of at most MAX_PROFILE_CLUB_ORDER positive integer ids (numbers or
 * digit strings), no duplicates. The ids as numbers in the order sent, or
 * null when anything is off — the order is the point, so nothing is "fixed".
 */
export function parseProfileClubOrder(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_PROFILE_CLUB_ORDER) return null;
  const ids = raw.map((v) => {
    let n = null;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\d+$/.test(v)) n = Number(v);
    return Number.isInteger(n) && n > 0 && n <= PG_INT_MAX ? n : null;
  });
  if (ids.some((id) => id === null)) return null;
  if (new Set(ids).size !== ids.length) return null;
  return ids;
}

export const setMyClubOrder = async (req, res) => {
  const ids = parseProfileClubOrder(req.body?.clubIds);
  if (!ids) {
    return res.status(400).json({
      error: `Ungültige Reihenfolge (höchstens ${MAX_PROFILE_CLUB_ORDER} verschiedene Clubs).`,
      code: 'CLUB_ORDER_INVALID',
    });
  }
  let client;
  try {
    client = await db.pool.connect();
    await client.query('BEGIN');
    // Only clubs ever carry a position, so this forgets exactly the old order.
    await client.query(
      'UPDATE group_members SET profile_position = NULL WHERE user_id = $1 AND profile_position IS NOT NULL',
      [req.userId]
    );
    if (ids.length) {
      // position = 1-based index in the array (WITH ORDINALITY); the join on
      // groups keeps it to clubs the caller is in but does not own.
      await client.query(
        `UPDATE group_members gm
            SET profile_position = v.ord
           FROM unnest($2::int[]) WITH ORDINALITY AS v(id, ord), groups g
          WHERE gm.user_id = $1
            AND gm.group_id = v.id
            AND g.id = v.id
            AND g.type = 'club'
            AND g.owner_id <> $1`,
        [req.userId, ids]
      );
    }
    const { rows } = await client.query(userClubsSql(true), [req.userId, CLUB_TYPE]);
    await client.query('COMMIT');
    res.json(rows);
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    if (err.code === '42703') {
      // Boot window: group_members.profile_position is not there yet.
      return res.status(503).json({
        error: 'Das Sortieren ist gleich wieder verfügbar. Bitte versuche es in einer Minute erneut.',
        code: 'CLUB_ORDER_UNAVAILABLE',
      });
    }
    console.error('Error saving club order:', err);
    res.status(500).json({ error: 'Reihenfolge konnte nicht gespeichert werden' });
  } finally {
    client?.release();
  }
};

// ==========================================
// GET JOIN REQUESTS (owner only)
// ==========================================
export const getClubJoinRequests = async (req, res) => {
  try {
    const { id } = req.params;

    const club = await db.query(
      'SELECT owner_id FROM groups WHERE id = $1 AND type = $2',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    if (!(await userManagesClub(id, club.rows[0].owner_id, req.userId))) return res.status(403).json({ error: 'Keine Berechtigung' });

    const result = await db.query(
      `SELECT jr.*, u.name as user_name, u.avatar_url as user_avatar, u.bio as user_bio,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS user_age
       FROM group_join_requests jr
       JOIN users u ON jr.user_id = u.id
       WHERE jr.group_id = $1 AND jr.status = 'pending'
       ORDER BY jr.created_at DESC`,
      [id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching club join requests:', err);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// HANDLE JOIN REQUEST (accept/reject)
// ==========================================
export const handleClubJoinRequest = async (req, res) => {
  try {
    const { id, requestId } = req.params;
    const { action } = req.body;

    // is_live: a closed (cancelClub / rejectClub → is_active FALSE) or deleted
    // club takes nobody in any more (16.11.2026) — mirrors
    // groupController.handleJoinRequest, and the deck no longer lists those.
    const club = await db.query(
      `SELECT owner_id, name, (deleted_at IS NULL AND is_active IS TRUE) AS is_live
         FROM groups WHERE id = $1 AND type = $2`,
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    if (!(await userManagesClub(id, club.rows[0].owner_id, req.userId))) return res.status(403).json({ error: 'Keine Berechtigung' });

    const request = await db.query(
      'SELECT * FROM group_join_requests WHERE id = $1 AND group_id = $2',
      [requestId, id]
    );
    if (request.rows.length === 0) return res.status(404).json({ error: 'Request not found' });

    const joinReq = request.rows[0];

    // The badge counts against the OWNER's chat list (a co-manager may be the
    // one processing) — bust the owner's cached pending_request_count for every
    // action, plus the processor's own if they differ.
    deleteCached(`user_groups:${club.rows[0].owner_id}`);
    deleteCached(`user_groups:${req.userId}`);

    if (action === 'accept') {
      // Strict `=== false`: a row shape without the column keeps the old path.
      if (club.rows[0].is_live === false) {
        return res.status(410).json({
          error: 'Dieser Club existiert nicht mehr. Die Anfrage kann nicht mehr angenommen werden.',
          code: 'GROUP_GONE',
        });
      }
      // Re-verify the applicant still has a profile photo at acceptance time —
      // mirrors groupController.handleJoinRequest. The joinClub gate only runs
      // at REQUEST time, so this closes the TOCTOU hole (request with a photo,
      // clear it, then get accepted) and blocks legacy pre-2026-08-04 requests.
      if (!(await creatorHasAvatar(joinReq.user_id))) {
        return res.status(422).json({
          error: 'Dieser Nutzer hat noch kein Profilbild und kann noch nicht aufgenommen werden.',
          requiresAvatar: true,
        });
      }
      // Enforce capacity inside a transaction so two concurrent accepts
      // can't both push the club over max_members. Mirror of the same
      // fix in groupController.handleJoinRequest.
      let didAccept = false;
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'SELECT members_count, max_members FROM groups WHERE id = $1 FOR UPDATE',
          [id]
        );
        // Status guard FIRST: a double-click on "Annehmen" (or re-accepting an
        // old request) must be a no-op — otherwise the second pass re-adds the
        // member and re-bumps the churn counter, and if the club filled in
        // between it would 400 "full" on what is really an already-accepted
        // request. Only a real pending→accepted transition proceeds.
        const upd = await client.query(
          // Mirrors the group handler: 'rejected' is accepted too and the
          // budget is cleared. Taking somebody in is the clearest statement
          // that you want them, so it must not leave a spent counter that bars
          // them the day they leave - and pending-only made "reject by
          // accident, then accept" a 200 that did nothing at all.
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
          return res.status(400).json({ error: 'Club ist bereits voll. Anfrage kann nicht angenommen werden.' });
        }
        const memberIns = await client.query(
          'INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [id, joinReq.user_id, 'member']
        );
        // Bump the churn counter only on a real insert (see joinClub note).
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

      // Notify the requester they're in (parity with group join-accept).
      if (didAccept) {
        sendPushToUser(joinReq.user_id, pushTexts('joinAccepted', { name: club.rows[0].name || '' }), null, `/club/${id}`);
      }

      res.json({ message: 'Request accepted', status: 'accepted' });
    } else if (action === 'reject') {
      // `AND status = 'pending'` - accept and undo have always been guarded,
      // reject was not, so a stale second surface could flip an ACCEPTED row to
      // 'rejected' and burn an attempt nobody spent deliberately. On clubs this
      // matters more than on groups: any co-manager can reject.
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
      // Same cleanup as the group handler: a blocked applicant left sitting on
      // the waitlist would be promoted into a join the server refuses.
      if (rej.rows[0].rejected_count >= MAX_JOIN_ATTEMPTS) {
        await db.query(
          'DELETE FROM group_waitlist WHERE group_id = $1 AND user_id = $2',
          [id, joinReq.user_id]
        ).catch(err => console.error('waitlist cleanup after block failed:', err.message));
      }
      res.json({
        message: 'Request rejected',
        status: 'rejected',
        attempts_left: Math.max(0, MAX_JOIN_ATTEMPTS - rej.rows[0].rejected_count),
      });
    } else if (action === 'undo') {
      // Undo an accidental reject → back to pending (mirrors the group handler;
      // the unified Anfragen swipe deck offers undo for both entity types).
      // Only touches a currently-rejected row — never resurrects an accepted one.
      // Refund the attempt the reject spent - the undo toast is the only
      // place a rejected row is ever reachable again, so a mis-swipe must not
      // silently cost the applicant one of their two tries.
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
      res.status(400).json({ error: 'Invalid action. Use "accept" or "reject".' });
    }
  } catch (err) {
    console.error('Error handling club join request:', err);
    res.status(500).json({ error: 'Anfrage konnte nicht verarbeitet werden' });
  }
};

// ==========================================
// KICK/REMOVE MEMBER (owner only)
// ==========================================
export const kickClubMember = async (req, res) => {
  try {
    const { id, userId } = req.params;

    const club = await db.query(
      'SELECT owner_id FROM groups WHERE id = $1 AND type = $2',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    if (!(await userManagesClub(id, club.rows[0].owner_id, req.userId))) return res.status(403).json({ error: 'Keine Berechtigung' });

    if (parseInt(userId, 10) === req.userId) {
      return res.status(400).json({
        error: 'Du kannst dich nicht selbst entfernen. Lösche den Club stattdessen.'
      });
    }

    // Only regular members can be kicked — never the owner or a co-manager
    // (role='admin'). Managers are removed via the dedicated demote endpoint, so
    // a co-manager can't kick the owner or another manager out from under them.
    const result = await db.query(
      "DELETE FROM group_members WHERE group_id = $1 AND user_id = $2 AND role = 'member'",
      [id, userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'User is not a member of this club' });
    }

    // Evict the removed member's live sockets from the chat room (see kickMember).
    await evictFromRoom(req.app.get('io'), userId, id);

    // Freed seat → promote the next waiter (mirrors leaveClub/kickMember).
    promoteFromWaitlist(id).then(promoted => {
      if (promoted) {
        sendPushToUser(promoted.userId, pushTexts('slotFreed', { groupName: promoted.groupName }), null, `/club/${id}`);
      }
    }).catch(() => {});
    deleteCached('user_groups:' + userId);

    res.json({ message: 'Member removed successfully' });
  } catch (err) {
    console.error('Error kicking club member:', err);
    res.status(500).json({ error: 'Mitglied konnte nicht entfernt werden' });
  }
};

// ==========================================
// ADD CO-MANAGER (owner only) — promote an existing member to role='admin'.
// Powers the paid "managed club" cooperation: the owner grants a second party
// (JAMIE staff or the partner) shared management of the club. The target must
// already be a member, so the flow is: they join → owner promotes them here.
// ==========================================
export const addClubManager = async (req, res) => {
  try {
    const { id } = req.params;
    const targetUserId = parseInt(req.body.userId, 10);
    if (!targetUserId || targetUserId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }

    const club = await db.query(
      'SELECT owner_id, name FROM groups WHERE id = $1 AND type = $2 AND deleted_at IS NULL',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    // Only the OWNER assigns/revokes managers — co-managers cannot mint more.
    if (Number(club.rows[0].owner_id) !== Number(req.userId)) {
      return res.status(403).json({ error: 'Nur der Eigentümer kann Manager verwalten' });
    }
    if (targetUserId === Number(club.rows[0].owner_id)) {
      return res.status(400).json({ error: 'Der Eigentümer ist bereits Manager' });
    }

    // Promote member → admin. The role filter makes this idempotent-safe and
    // ensures the target is genuinely a normal member (not already a manager).
    const upd = await db.query(
      "UPDATE group_members SET role = 'admin' WHERE group_id = $1 AND user_id = $2 AND role = 'member' RETURNING user_id",
      [id, targetUserId]
    );
    if (upd.rows.length === 0) {
      return res.status(404).json({ error: 'Nutzer ist kein normales Mitglied dieses Clubs' });
    }

    invalidatePrefix('clubs:');
    // Batch 3: the new co-manager gets a (positive) push. A demotion is
    // deliberately NOT pushed (removeClubManager) — no "you were demoted" ping.
    sendPushToUser(targetUserId, pushTexts('managerAdded', { groupName: club.rows[0].name || '' }), null, `/club/${id}`);
    res.json({ message: 'Manager hinzugefügt', userId: targetUserId });
  } catch (err) {
    console.error('Error adding club manager:', err);
    res.status(500).json({ error: 'Manager konnte nicht hinzugefügt werden' });
  }
};

// ==========================================
// REMOVE CO-MANAGER (owner only) — demote role='admin' back to 'member'.
// Keeps their club membership; only revokes management rights.
// ==========================================
export const removeClubManager = async (req, res) => {
  try {
    const { id, userId } = req.params;
    const targetUserId = parseInt(userId, 10);

    const club = await db.query(
      'SELECT owner_id FROM groups WHERE id = $1 AND type = $2 AND deleted_at IS NULL',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    if (Number(club.rows[0].owner_id) !== Number(req.userId)) {
      return res.status(403).json({ error: 'Nur der Eigentümer kann Manager verwalten' });
    }

    const upd = await db.query(
      "UPDATE group_members SET role = 'member' WHERE group_id = $1 AND user_id = $2 AND role = 'admin' RETURNING user_id",
      [id, targetUserId]
    );
    if (upd.rows.length === 0) {
      return res.status(404).json({ error: 'Nutzer ist kein Manager dieses Clubs' });
    }

    invalidatePrefix('clubs:');
    res.json({ message: 'Manager entfernt', userId: targetUserId });
  } catch (err) {
    console.error('Error removing club manager:', err);
    res.status(500).json({ error: 'Manager konnte nicht entfernt werden' });
  }
};

// ==========================================
// CANCEL CLUB (soft delete + notify)
// ==========================================
export const cancelClub = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    // Fetch club info + members in parallel
    const [club, members] = await Promise.all([
      db.query('SELECT owner_id, name FROM groups WHERE id = $1 AND type = $2', [id, CLUB_TYPE]),
      db.query('SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2', [id, req.userId]),
    ]);
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club not found' });
    if (Number(club.rows[0].owner_id) !== Number(req.userId)) return res.status(403).json({ error: 'Keine Berechtigung' });

    await db.query(
      'UPDATE groups SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
      [id]
    );
    invalidatePrefix('clubs:');
    invalidatePrefix('map:');
    invalidatePrefix('user_groups:');     // reflect closure in chat lists now
    invalidatePrefix(DISCOVER_EVENTS_KEY); // and drop its events from discovery

    const clubName = club.rows[0].name;
    const io = req.app?.get('io');

    let notified = 0;
    if (members.rows.length > 0) {
      // Chunked + live-emitting fan-out — shared core (services/
      // entityLifecycle.js). The old inline copy here was UNCHUNKED: a club
      // past ~13k members would have blown Postgres' bind-parameter limit
      // and notified nobody.
      // Batch 2: now also PUSHES (localised). de() = the same German string
      // this shipped before, so the in-app row is unchanged.
      const build = pushTexts('clubClosed', { groupName: clubName, reason });
      const de = build('de');
      notified = await notifyCancellationFanout({
        memberIds: members.rows.map(m => m.user_id),
        senderId: req.userId,
        type: 'club_cancelled',
        referenceType: 'club',
        referenceId: id,
        title: de.title,
        body: de.body,
        io,
        pushBuilder: build,
        pushUrl: `/club/${id}`,
      });
    }

    // Report what was actually INSERTED, not the member count — one source of truth.
    res.json({ message: 'Club cancelled and members notified', notified });
  } catch (err) {
    console.error('Error cancelling club:', err);
    res.status(500).json({ error: 'Club konnte nicht deaktiviert werden' });
  }
};

// ==========================================
// GET EVENTS FOR A CLUB
// ==========================================
export const getClubEvents = async (req, res) => {
  try {
    const { id } = req.params;
    const { past } = req.query;

    const club = await db.query(
      'SELECT id, owner_id, is_private FROM groups WHERE id = $1 AND type = $2',
      [id, CLUB_TYPE]
    );
    if (club.rows.length === 0) return res.status(404).json({ error: 'Club nicht gefunden' });

    // Events are members-only. Non-authenticated callers and non-members get 403
    // so the frontend can render a locked state (rather than showing 0 events
    // and confusing the user about whether the club is just empty).
    if (!req.userId) return res.status(403).json({ error: 'Login erforderlich', code: 'NOT_MEMBER' });
    const membership = await db.query(
      'SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, req.userId]
    );
    if (membership.rows.length === 0 && Number(club.rows[0].owner_id) !== Number(req.userId)) {
      return res.status(403).json({ error: 'Nur für Clubmitglieder sichtbar', code: 'NOT_MEMBER' });
    }

    const isPast = past === 'true';
    // Split upcoming/past by DAY (CURRENT_DATE), NOT by exact moment (NOW()).
    // getDiscoverEvents already does this on purpose ("so an event happening
    // later today isn't dropped at midnight"). When this list used NOW() while
    // Discover used CURRENT_DATE, an event earlier today — or nudged just past
    // NOW() by the naive-timestamp club-event time offset — showed up under
    // "Club Events entdecken" but was invisible to the club owner in their own
    // club view (the exact bug reported 2026-07-23). Same granularity → the
    // owner sees exactly what Discover shows.
    const result = await db.query(
      `SELECT g.*, u.name as owner_name, u.avatar_url as owner_avatar
       FROM groups g
       LEFT JOIN users u ON g.owner_id = u.id
       WHERE g.parent_club_id = $1
         AND g.is_active = TRUE
         AND g.deleted_at IS NULL
         AND ($2 = TRUE  AND g.date < CURRENT_DATE
              OR $2 = FALSE AND (g.date IS NULL OR g.date >= CURRENT_DATE))
       ORDER BY g.date ASC NULLS LAST`,
      [id, isPast]
    );

    // Attach is_member for authenticated users
    if (req.userId && result.rows.length > 0) {
      const eventIds = result.rows.map(e => e.id);
      const memberRows = await db.query(
        `SELECT group_id FROM group_members WHERE user_id = $1 AND group_id = ANY($2)`,
        [req.userId, eventIds]
      );
      const memberSet = new Set(memberRows.rows.map(r => r.group_id));
      for (const event of result.rows) {
        event.is_member = memberSet.has(event.id);
      }
    }

    // The deal an admin hung on each event (P4 v1, 16.11.2026) — ONE batch
    // lookup for the whole list, null where none is visible. Backend only for
    // now: the club page shows it once Tina's design for it is in.
    if (result.rows.length > 0) {
      const deals = await getDealsForEvents(result.rows.map(e => e.id));
      for (const event of result.rows) {
        event.deal = deals.get(event.id) || null;
      }
    }

    // Join state per event (audit ziel-d-privat-events, contract V-14): does it
    // take requests, has the caller asked, are they out of attempts. The list's
    // button reads it („Beitritt anfragen“ / „Anfrage ausstehend…“). Extra
    // information only — it never turns the list into a 500: without the
    // fields the button reads „Beitreten“ exactly as before.
    try {
      await attachJoinRequestState(db, {
        userId: req.userId,
        clubIsPrivate: club.rows[0].is_private,
        events: result.rows
      });
    } catch (err) {
      console.error('getClubEvents join state failed:', err.message);
    }

    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching club events:', err);
    res.status(500).json({ error: 'Veranstaltungen konnten nicht geladen werden' });
  }
};

// ==========================================
// DISCOVER EVENTS — upcoming events from PUBLIC clubs
// ==========================================
// Powers the "Events für dich" row + the standalone Events page. Unlike
// getClubEvents (members-only), this is open discovery, but deliberately
// limited to events whose parent club is public (is_private = FALSE) so we
// never leak a private club's agenda.
export const getDiscoverEvents = async (req, res) => {
  try {
    // Robert (2026-06-17): the Events page ("Club Events entdecken") shows EVERY
    // upcoming club event — from PUBLIC *and* PRIVATE clubs — to everyone. This
    // is an explicit product decision that reverses the earlier public-only
    // privacy gate (a private club's event titles are now discoverable).
    //
    // Same list for everyone → cached; createClubEvent/deleteClubEvent bust the
    // cache so new/removed events appear instantly. Date compares by DAY
    // (CURRENT_DATE) so an event happening later today isn't dropped at midnight.
    // Category + time ("today"/"this week") filtering is done client-side on the
    // Events page off this single feed.
    const cached = getCached(DISCOVER_EVENTS_KEY);
    if (cached) return res.json(cached);

    const result = await db.query(
      // NB: groups has NO `time` column — date+time live in `date` (TIMESTAMP).
      // Selecting e.time threw "column does not exist" → 500 → the Events page
      // silently showed "Noch keine Events" even when events existed. Fixed.
      `SELECT e.id, e.name, e.date, e.location,
              e.category, e.max_members, e.is_recurring_weekly, e.image_url,
              c.id AS club_id, c.name AS club_name, c.image_url AS club_image, c.is_private
       FROM groups e
       JOIN groups c ON e.parent_club_id = c.id
       WHERE e.type = 'event'
         AND e.is_active = TRUE
         AND e.deleted_at IS NULL
         AND (e.date IS NULL OR e.date >= CURRENT_DATE)
         -- Gate on the LIVE parent club, not on the event row's own columns:
         -- those are a creation-time snapshot (approval_status inherits the
         -- 'approved' column default). Without this, an event created under a
         -- still-pending club was served — name, image and address — to every
         -- visitor of the public Events page within 60 s, while the club
         -- itself sat correctly invisible in the moderation queue; and a
         -- REJECTED club's events stayed public forever. Cancelled clubs
         -- (is_active = FALSE, deleted_at untouched) likewise, which finally
         -- makes cancelClub's own "drop its events from discovery" comment
         -- true. Audit 2026-09-15, findings 3 + 10.
         --
         -- NOT gated on is_private: Robert 2026-06-17 deliberately shows
         -- private clubs' events here, and the row returns c.is_private for
         -- the badge. The map does gate on it — see utils/clubGate.js.
         AND ${clubAliveSql('c')}
       ORDER BY e.date ASC NULLS LAST
       LIMIT 200`,
      []
    );
    setCached(DISCOVER_EVENTS_KEY, result.rows, DISCOVER_EVENTS_TTL);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching discover events:', err);
    res.status(500).json({ error: 'Veranstaltungen konnten nicht geladen werden' });
  }
};

// ==========================================
// CREATE EVENT UNDER A CLUB (members only)
// ==========================================
export const createClubEvent = async (req, res) => {
  const { id } = req.params;
  const { name, description, date, time, location, max_members, is_recurring_weekly, ticket_url, is_private, deal, auto_messages } = req.body;
  const userId = req.userId;

  if (!userId) return res.status(401).json({ error: 'Nicht autorisiert' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name ist erforderlich' });
  if (!date) return res.status(400).json({ error: 'Datum ist erforderlich' });

  // „Deal anlegen“ in the event form (Tina 17.11.2026): the event may arrive
  // with ONE deal — an object with the deal fields. Old bundles never send
  // it. Its columns once checked (below); outside the try so the catch can
  // tell a deal-table error from an event error.
  const wantsDeal = deal !== undefined && deal !== null;
  if (wantsDeal && (typeof deal !== 'object' || Array.isArray(deal))) {
    return res.status(400).json({ error: 'Ungültiger Deal' });
  }
  let dealFields = null;

  // The ticket link's FORMAT is checked here; WHO may set one is decided once
  // the club is loaded (below): since 17.11.2026 that depends on the club —
  // a JAMIE partner, or JAMIE Pro as before (Tina/Tobi 2026-09-03). The
  // frontend gates the toggle, but that's bypassable with a direct API call.
  const ticketUrl = normalizeTicketUrl(ticket_url);
  if (ticket_url && !ticketUrl) {
    return res.status(400).json({ error: 'Ungültiger Ticket-Link (nur http/https)' });
  }
  // Participant limit: 2–500 like the create form and updateClubEvent; unset → 20.
  let createMax = 20;
  if (max_members !== undefined && max_members !== null && max_members !== '') {
    createMax = Number.parseInt(max_members, 10);
    if (Number.isNaN(createMax) || createMax < 2 || createMax > 500) {
      return res.status(400).json({ error: 'Maximale Teilnehmerzahl muss zwischen 2 und 500 liegen' });
    }
  }

  try {
    // The club, with what the free tier needs to know about it and the caller
    // (utils/clubEventQuota.js) — one query, like the plain SELECT before.
    const club = await loadClubForQuota(db, id, userId);
    if (!club) return res.status(404).json({ error: 'Club nicht gefunden' });

    const membership = await db.query(
      'SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2',
      [id, userId]
    );
    if (membership.rows.length === 0) {
      return res.status(403).json({ error: 'Nur Mitglieder können Events erstellen' });
    }

    // Owner-only gate: when the club founder restricted event creation, only
    // the founder (owner) OR a co-manager (role='admin') may add events — regular
    // members still just see them. Reuses the role already fetched above.
    const canManageEvents =
      Number(club.owner_id) === Number(userId) || membership.rows[0]?.role === 'admin';
    if (club.events_owner_only && !canManageEvents) {
      return res.status(403).json({ error: 'Nur Gründer oder Manager dürfen Events erstellen' });
    }

    // ── The free tier of official clubs (Tina 17.11.2026, decided by Tobi) ──
    // 2 free events per club, 1 at a time; ticket events only as a JAMIE
    // partner. Paying partners, the JAMIE team (app admins) and communities
    // are never limited — the rules and the counting are in
    // utils/clubEventQuota.js. Every refusal is a 403 with code
    // PARTNER_REQUIRED for the new surface (it shows Tina's partner message)
    // AND a German `error` sentence, which is all an old bundle shows.
    const quota = await quotaOf(db, club);

    // Who may set a ticket link: in a limited official club nobody — that is
    // what the partnership is for, JAMIE Pro does not buy it; a club that is
    // not limited needs no Pro (the partner pays); everywhere else (a
    // community, and every club while the free tier is off) Pro as before.
    if (ticketUrl) {
      const rule = ticketRule(quota);
      if (rule === 'partner') return res.status(403).json(partnerRequired('ticket', club.name));
      if (rule === 'pro' && !(await isUserPro(userId))) {
        return res.status(403).json({ error: 'Kostenpflichtige Events sind ein Pro-Feature.', code: 'PRO_REQUIRED' });
      }
    }

    // First look without a lock: a club at its limit is refused BEFORE the
    // moderation and geocoding calls. The count that binds runs again under
    // the lock, together with the INSERT.
    if (quota.block) return res.status(403).json(partnerRequired(quota.block, club.name));

    // A deal with the event: only the people who run the club (owner,
    // co-manager, an app admin), only a live official club — the refusals of
    // the club-deal gate (dealController.clubDealAccess), in its order. No
    // payment check here: an event a limited club may still create is one of
    // its first two, and those carry a deal for free.
    if (wantsDeal) {
      if (!canManageEvents && !club.caller_is_admin) {
        return res.status(403).json({ error: 'Keine Berechtigung', code: 'NOT_CLUB_MANAGER' });
      }
      if (club.club_type !== 'official') return res.status(403).json(CLUB_DEAL_REFUSALS.community);
      if (!club.is_live) return res.status(403).json(CLUB_DEAL_REFUSALS.notLive);
    }

    // „Automatisierte Nachrichten“ (Tina 17.11.2026): the bar under „Deal
    // anlegen“. Only `true` counts, only in an official club, only from the
    // people who run it — anything else is ignored, never an error: an old
    // bundle does not send the field, and the event of a plain member is
    // created as always. What it switches on: utils/clubAutoMessages.js.
    const wantsAuto = auto_messages === true
      && club.club_type === 'official'
      && (canManageEvents || !!club.caller_is_admin);
    let autoMessages = false;

    const { safe, reason } = await checkTextSafety([name, description].filter(Boolean).join('\n'));
    if (!safe) return res.status(422).json({ error: reason });

    const dateTime = date && time ? `${date}T${time}` : date;
    // Ort is optional in the event form — an empty field inherits the CLUB's
    // location (text AND coords). The inherited text must be stored too, not
    // just geocoded: otherwise the event renders without any address line.
    const eventLocation = (location && location.trim()) || club.location || null;
    // Inherited (or identical) location → inherit the club's pin too: no
    // Nominatim call, no drift between club pin and event pin.
    const inheritsClubPin =
      eventLocation != null &&
      eventLocation === club.location &&
      club.lat != null;
    let coords = null;
    if (inheritsClubPin) {
      coords = { lat: club.lat, lng: club.lng };
    } else {
      // A custom location resolves NEAR THE CLUB first, then through the market
      // gate — the old unrestricted lookup sent "6. Bezirk" to Tehran's
      // District 6, and an out-of-market pin hides the event from every
      // logged-in Gruppen feed (same-country box) while anonymous requests
      // still see it (Tina, 05.11.2026).
      const geo = await resolveClubEventLocation(eventLocation, club.lat, club.lng);
      if (!geo.ok) {
        return res.status(400).json({ error: 'Dieser Ort liegt außerhalb der verfügbaren Regionen (Österreich, Deutschland, Schweiz, Italien, Frankreich, Spanien).' });
      }
      coords = geo.coords;
    }

    // An event inherits its parent club's privacy: a PRIVATE club's events are
    // private too, so joinGroup routes joins through owner approval instead of an
    // instant public join (a non-member of a private club must be let in, not
    // walk in). Previously this was hardcoded FALSE, which made every private
    // club's events publicly joinable and marked "Öffentlich".
    //
    // Tina 30.09.2026: in a PUBLIC club the creator may make a single event
    // private (join by request, host approves — see usesJoinRequest in
    // groupController). A private club's events are always private.
    const eventIsPrivate = !!club.is_private || is_private === true;

    // The deal's fields, checked like every club deal (required fields, end
    // date, moderation 422, photo allowlist, region gate 400) — BEFORE
    // anything is written: a deal that does not pass means no event either.
    if (wantsDeal) {
      const parsed = await parseClubDealBody(deal, club, { partial: false });
      if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });
      dealFields = parsed.fields;
    }

    // Event row + owner membership in ONE statement (audit risk #10) —
    // shared core in services/entityLifecycle.js.
    const insertSql = `INSERT INTO groups
         (name, description, type, category, date, location, max_members, owner_id,
          parent_club_id, is_private, lat, lng, is_recurring_weekly, ticket_url)
       VALUES ($1, $2, 'event', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`;
    const insertParams = [
      name.trim(),
      description || null,
      club.category || null,
      dateTime,
      eventLocation,
      createMax,
      userId,
      parseInt(id, 10),
      eventIsPrivate,
      coords?.lat ?? null,
      coords?.lng ?? null,
      !!is_recurring_weekly,
      ticketUrl,
    ];

    let event;
    if (!quota.limited && !dealFields && !wantsAuto) {
      // Not limited (a community, a paying partner, the JAMIE team, the free
      // tier off), no deal and no automated messages with it: exactly the
      // write from before — the pool, one statement.
      event = await createEntityWithOwner(insertSql, insertParams, userId);
    } else {
      // ONE transaction for what belongs together.
      // Limited: count again under a lock on the club's row — so two requests
      // at once (a double tap, a script) count one after the other instead of
      // both passing before either has written (the shape of
      // dealController.writeUnderClubDealLimit). FOR UPDATE holds back other
      // writers of that one row only; no reader waits.
      // A deal: written and hung on with its event, or not at all.
      // Automated messages: the switch, behind a savepoint — if its table is
      // not there yet (boot window) the event is created without it.
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        if (quota.limited) {
          await client.query('SELECT 1 FROM groups WHERE id = $1 FOR UPDATE', [club.id]);
          const again = await quotaOf(client, club);
          if (again.block) {
            await client.query('ROLLBACK');
            return res.status(403).json(partnerRequired(again.block, club.name));
          }
        }
        event = await createEntityWithOwner(insertSql, insertParams, userId, client);
        if (dealFields) {
          await writeEventClubDeal(client, { clubId: club.id, eventId: event.id, userId, fields: dealFields });
        }
        if (wantsAuto) autoMessages = await enableAutoMessages(client, event.id, userId);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err; // → the 500 below, nothing written
      } finally {
        client.release();
      }
    }

    // Welcome line in the new event's chat, like every new group and club
    // (since 2026-10-26, Tina). Fire-and-forget, no live broadcast — only the
    // host is in the chat yet.
    postSystemMessage(event.id, SYSTEM_TEXTS.welcomeEvent(event.name)).catch(() => {});

    invalidatePrefix('clubs:');
    invalidatePrefix(DISCOVER_EVENTS_KEY);
    invalidatePrefix('map:'); // a geocoded event is a new map pin
    // A public club's events are part of the Gruppen feed (include_club_events),
    // so that cache has to drop too or the new event shows up ≤30s late.
    invalidatePrefix('groups:');

    // Notify club members about the new event (fire-and-forget, excludes the
    // creator). Deep-links to the event detail page.
    // Bulk variant: identical payload for every member, so one subscriptions
    // SELECT covers the whole club instead of one per member (a 300-member
    // club otherwise fired 300 round trips behind a single event creation).
    db.query('SELECT user_id FROM group_members WHERE group_id = $1 AND user_id <> $2', [id, userId])
      .then(({ rows }) => {
        const clubName = club.name || 'Club';
        sendPushToUsers(
          rows.map(r => r.user_id),
          pushTexts('clubEvent', { clubName, eventName: name.trim() }),
          null,
          `/group/${event.id}`
        );
      })
      .catch(() => {});

    // The answer is the event row, as always (old bundles read it). New next
    // to it: `deal` — what the event shows right now, in the shape of the
    // event page's deal row, or null (no deal sent, or one that is not
    // visible). Read after the commit; getDealsForEvents never throws.
    // `auto_messages`: whether the switch „Automatisierte Nachrichten“ is on.
    const shownDeal = dealFields ? (await getDealsForEvents([event.id])).get(event.id) || null : null;
    res.status(201).json({ ...event, deal: shownDeal, auto_messages: autoMessages });
  } catch (err) {
    // The deal tables are not there yet (boot window): only a request that
    // brought a deal can meet that, and nothing was written for it.
    if (dealFields && (err?.code === '42P01' || err?.code === '42703')) {
      return res.status(503).json(CLUB_DEALS_UNAVAILABLE);
    }
    console.error('Error creating club event:', err);
    res.status(500).json({ error: 'Veranstaltung konnte nicht erstellt werden' });
  }
};

// ==========================================
// DELETE CLUB EVENT (club owner / co-manager, event owner, or platform admin)
// ==========================================
export const deleteClubEvent = async (req, res) => {
  try {
    const { id, eventId } = req.params;

    const event = await db.query(
      'SELECT owner_id, parent_club_id, name FROM groups WHERE id = $1 AND parent_club_id = $2',
      [eventId, id]
    );
    if (event.rows.length === 0) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });

    const club = await db.query(
      `SELECT g.owner_id,
              (SELECT is_admin FROM users WHERE id = $2) AS caller_is_admin
         FROM groups g WHERE g.id = $1`,
      [id, req.userId]
    );
    const isEventOwner = Number(event.rows[0].owner_id) === Number(req.userId);
    // Club owner / co-manager (role='admin'), or the member who created the event.
    const canManage = await userManagesClub(id, club.rows[0]?.owner_id, req.userId);
    // Platform admins may take down any club event — same rule as deleteClub
    // and deleteGroup. Without this the "Als Admin löschen" button on a club
    // EVENT 403s for every admin who is not the club owner, which is every
    // admin in practice: GroupDetail routes type='event' + parent_club_id
    // here, so the takedown looked available and never worked.
    //
    // `users.is_admin` is the PLATFORM flag, deliberately not
    // group_members.role='admin' (a club CO-MANAGER — a different thing
    // wearing the same word); userManagesClub already covers that case.
    const callerIsAdmin = !!club.rows[0]?.caller_is_admin;

    if (!canManage && !isEventOwner && !callerIsAdmin) {
      return res.status(403).json({ error: 'Keine Berechtigung' });
    }

    // Attendees to notify (except the actor), read before the soft-delete.
    const members = await db.query(
      'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2', [eventId, req.userId]
    );

    await db.query(
      'UPDATE groups SET is_active = FALSE, deleted_at = CURRENT_TIMESTAMP WHERE id = $1',
      [eventId]
    );

    invalidatePrefix('clubs:');
    invalidatePrefix(DISCOVER_EVENTS_KEY);
    invalidatePrefix('map:'); // removed event → drop its map pin
    invalidatePrefix('groups:'); // …and out of the Gruppen feed
    // …and out of every member's Chats now (like deleteGroup/deleteClub), not
    // after the 15 s user_groups TTL: since 08.10.2026 the chat list shows
    // event chats, and a stale row would open a deleted event.
    invalidatePrefix('user_groups:');

    // Batch 2 (2026-09-07): attendees get told the event was removed (was
    // notifying NOBODY). /notifications, not the 404-ing event.
    if (members.rows.length > 0) {
      const build = pushTexts('eventCancelled', { groupName: event.rows[0].name });
      const de = build('de');
      notifyCancellationFanout({
        memberIds: members.rows.map(m => m.user_id),
        senderId: req.userId,
        type: 'event_deleted',
        referenceType: 'group',
        referenceId: eventId,
        title: de.title,
        body: de.body,
        io: req.app?.get('io'),
        pushBuilder: build,
        pushUrl: '/notifications',
      }).catch(err => console.error('club-event-delete notify failed:', err.message));
    }

    res.json({ message: 'Veranstaltung gelöscht' });
  } catch (err) {
    console.error('Error deleting club event:', err);
    res.status(500).json({ error: 'Veranstaltung konnte nicht gelöscht werden' });
  }
};

// ==========================================
// UPDATE CLUB EVENT (club owner/manager or event owner)
// ==========================================
// Partial update — only fields present in the body change (COALESCE keeps the
// rest). Same permission model as deleteClubEvent (club owner/manager OR the
// member who created the event) and the same cache busts so the club page,
// the discover feed, and the map all reflect the edit immediately.
export const updateClubEvent = async (req, res) => {
  const { id, eventId } = req.params;
  const { name, description, date, time, location, max_members, is_recurring_weekly, image_url, ticket_url, is_private, target_age_min, target_age_max, auto_messages } = req.body;
  const userId = req.userId;

  if (!userId) return res.status(401).json({ error: 'Nicht autorisiert' });
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'Name ist erforderlich' });
  if (is_private !== undefined && typeof is_private !== 'boolean') {
    return res.status(400).json({ error: 'is_private muss true oder false sein' });
  }
  // „Automatisierte Nachrichten“ on the edit page of the event (Tina
  // 17.11.2026): a real switch, so only true or false. Old bundles never
  // send it.
  if (auto_messages !== undefined && typeof auto_messages !== 'boolean') {
    return res.status(400).json({ error: 'auto_messages muss true oder false sein' });
  }
  // „Für welches Alter?" on club events (Tina 05.11.2026): the edit form has
  // shown the fields all along, but this endpoint ignored them. Same rules as
  // updateGroup — undefined keeps, ''/null clears, an open „bis" is allowed
  // („ab 18"). 14–99.
  const ageKeep = (v) => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    const n = parseInt(v, 10);
    return Number.isNaN(n) ? NaN : n;
  };
  const ageMinU = ageKeep(target_age_min);
  const ageMaxU = ageKeep(target_age_max);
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
  const ageParam = (v) => (v === undefined ? '__keep__' : (v === null ? '__null__' : String(v)));
  {
    const bad = checkImageField(image_url);
    if (bad) return res.status(400).json({ error: bad });
  }

  // Ticket link: the FORMAT here, WHO may set one once the club is loaded
  // (below — same rule as createClubEvent). An explicit empty string clears
  // it — that's "back to a free event" and needs no check at all.
  let ticketUrl = null;
  if (ticket_url !== undefined) {
    const isClearing = typeof ticket_url === 'string' && !ticket_url.trim();
    ticketUrl = isClearing ? '' : normalizeTicketUrl(ticket_url);
    if (!isClearing && !ticketUrl) {
      return res.status(400).json({ error: 'Ungültiger Ticket-Link (nur http/https)' });
    }
  }

  try {
    const event = await db.query(
      `SELECT owner_id, parent_club_id, date, location, max_members, name, is_recurring_weekly
         FROM groups WHERE id = $1 AND parent_club_id = $2 AND type = 'event'`,
      [eventId, id]
    );
    if (event.rows.length === 0) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });

    const club = await db.query('SELECT owner_id, location, is_private, lat, lng FROM groups WHERE id = $1', [id]);
    const isEventOwner = Number(event.rows[0].owner_id) === Number(userId);
    const canManage = await userManagesClub(id, club.rows[0]?.owner_id, userId);
    if (!canManage && !isEventOwner) {
      return res.status(403).json({ error: 'Keine Berechtigung' });
    }

    // Setting a ticket link follows createClubEvent's rule (17.11.2026): in a
    // limited official club only as a JAMIE partner (403 PARTNER_REQUIRED,
    // with Pro too), in a club that is not limited without Pro, everywhere
    // else JAMIE Pro as before. Only when a link is being SET — every other
    // edit of the event stays free of this. Switching „wöchentlich
    // wiederholen“ on or off is deliberately not checked (Tobi 17.11.2026:
    // series run on).
    if (ticketUrl) {
      const quotaClub = await loadClubForQuota(db, id, userId);
      const rule = ticketRule(quotaClub ? await quotaOf(db, quotaClub) : null);
      if (rule === 'partner') return res.status(403).json(partnerRequired('ticket', quotaClub.name));
      if (rule === 'pro' && !(await isUserPro(userId))) {
        return res.status(403).json({ error: 'Kostenpflichtige Events sind ein Pro-Feature.', code: 'PRO_REQUIRED' });
      }
    }

    // Teilnehmerlimit nachträglich ändern (Tina 10.10.2026): 2–500 like the
    // create form, and never below the people already in. Only a CHANGED value
    // is checked — GroupEdit always re-sends max_members, so an untouched
    // legacy value (or an old iOS bundle's) must never make the event
    // unsaveable. Raising it notifies the waitlist below (promoteWaitlistSeats).
    let maxParam = null;
    if (max_members !== undefined && max_members !== null && max_members !== '') {
      const parsedMax = Number.parseInt(max_members, 10);
      const storedMax = Number(event.rows[0].max_members);
      if (parsedMax !== storedMax) {
        const upper = Math.max(500, storedMax || 0);
        if (Number.isNaN(parsedMax) || parsedMax < 2 || parsedMax > upper) {
          return res.status(400).json({ error: `Maximale Teilnehmerzahl muss zwischen 2 und ${upper} liegen` });
        }
        const cnt = await db.query('SELECT COUNT(*)::int AS c FROM group_members WHERE group_id = $1', [eventId]);
        const current = cnt.rows[0]?.c ?? 0;
        if (parsedMax < current) {
          return res.status(400).json({
            error: `Es sind bereits ${current} Teilnehmer dabei – die maximale Teilnehmerzahl darf nicht darunter liegen.`,
          });
        }
        maxParam = parsedMax;
      }
    }

    const textToCheck = [name, description].filter(Boolean).join('\n');
    if (textToCheck) {
      const { safe, reason } = await checkTextSafety(textToCheck);
      if (!safe) return res.status(422).json({ error: reason });
    }

    // date/time only rebuilt when a date is supplied (mirrors createClubEvent).
    // `date || null`: an empty string must mean "keep existing" (COALESCE) —
    // ''::timestamp is a 500, not a no-op.
    const dateTime = date !== undefined ? (date && time ? `${date}T${time}` : (date || null)) : null;

    // Re-geocode only when location changes. Empty string inherits the club's
    // location (text + coords) — same fallback as createClubEvent.
    let eventLocation = null;
    let coords = null;
    if (location !== undefined) {
      eventLocation = (location && location.trim()) || club.rows[0]?.location || null;
      // Near-club-first + market gate, same as createClubEvent (Tina, 05.11.2026).
      const geo = await resolveClubEventLocation(eventLocation, club.rows[0]?.lat, club.rows[0]?.lng);
      if (!geo.ok) {
        return res.status(400).json({ error: 'Dieser Ort liegt außerhalb der verfügbaren Regionen (Österreich, Deutschland, Schweiz, Italien, Frankreich, Spanien).' });
      }
      coords = geo.coords;
    }

    const result = await db.query(
      `UPDATE groups
         SET name                = COALESCE($1, name),
             description         = COALESCE($2, description),
             date                = COALESCE($3, date),
             location            = COALESCE($4, location),
             max_members         = COALESCE($5, max_members),
             is_recurring_weekly = COALESCE($6, is_recurring_weekly),
             image_url           = COALESCE($10, image_url),
             is_private          = COALESCE($12::boolean, is_private),
             -- '' clears the link (free event again); NULL leaves it untouched.
             -- ::text is load-bearing: $11 appears ONLY in this CASE, so a NULL
             -- (every save that doesn't touch the link, i.e. every edit from
             -- the edit page) left Postgres unable to infer its type and the
             -- whole UPDATE 500'd ("could not determine data type of parameter
             -- $11", since 0754107 / 03.09.). Found by the real-Postgres smoke
             -- test 30.09.2026.
             ticket_url          = CASE WHEN $11::text IS NULL THEN ticket_url
                                        WHEN $11::text = '' THEN NULL
                                        ELSE $11::text END,
             lat = CASE WHEN $4 IS NOT NULL THEN $7 ELSE lat END,
             lng = CASE WHEN $4 IS NOT NULL THEN $8 ELSE lng END,
             target_age_min = CASE WHEN $13::text = '__keep__' THEN target_age_min ELSE NULLIF($13::text, '__null__')::int END,
             target_age_max = CASE WHEN $14::text = '__keep__' THEN target_age_max ELSE NULLIF($14::text, '__null__')::int END,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $9
       RETURNING *`,
      [
        name !== undefined ? String(name).trim() : null,
        description !== undefined ? (description || null) : null,
        dateTime,
        eventLocation,
        maxParam,
        is_recurring_weekly === undefined ? null : !!is_recurring_weekly,
        coords?.lat ?? null,
        coords?.lng ?? null,
        eventId,
        image_url !== undefined ? (image_url || null) : null,
        ticketUrl,
        // Private club → its events stay private whatever the client sends.
        is_private === undefined ? null : (club.rows[0]?.is_private ? true : is_private),
        ageParam(ageMinU),
        ageParam(ageMaxU),
      ]
    );

    invalidatePrefix('clubs:');
    invalidatePrefix(DISCOVER_EVENTS_KEY);
    invalidatePrefix('map:'); // location/coords may have moved the pin
    invalidatePrefix('groups:'); // …and its card in the Gruppen feed

    // The switch „Automatisierte Nachrichten“, after the edit itself is
    // saved: only from the people who run the club (its owner, a co-manager)
    // — a member editing an event of their own leaves it as it is — and only
    // under an official club (checked in the write). Never fails the edit.
    let autoMessages;
    if (auto_messages !== undefined && canManage) {
      autoMessages = await setAutoMessages({ clubId: id, eventId, userId, enabled: auto_messages });
    }

    // ── Batch 2 (2026-09-07): notify attendees on a when/where move, promote the
    // waitlist on a cap raise. Mirrors updateGroup; fire-and-forget.
    const before = event.rows[0];
    const after = result.rows[0];
    const toTs = (d) => (d ? new Date(d).getTime() : null);
    const dateChanged = toTs(before.date) !== toTs(after.date);
    const locationChanged = (before.location || '') !== (after.location || '');
    const recurring = !!after.is_recurring_weekly;
    if (locationChanged || (dateChanged && !recurring)) {
      (async () => {
        const mem = await db.query(
          'SELECT user_id FROM group_members WHERE group_id = $1 AND user_id != $2',
          [eventId, userId]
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
          memberIds: ids, senderId: userId, type: 'event_updated',
          referenceType: 'group', referenceId: eventId, title: de.title, body: de.body,
          io: req.app?.get('io'), pushBuilder: build, pushUrl: `/group/${eventId}`,
        });
      })().catch(err => console.error('club-event-edit notify failed:', err.message));
    }
    if (after.max_members && before.max_members && Number(after.max_members) > Number(before.max_members)) {
      promoteWaitlistSeats(eventId, Number(after.max_members) - Number(before.max_members), 'group')
        .catch(err => console.error('waitlist promote failed:', err.message));
    }

    // The event row as always; `auto_messages` next to it only when the
    // switch was part of this save.
    res.json(autoMessages === undefined ? result.rows[0] : { ...result.rows[0], auto_messages: autoMessages });
  } catch (err) {
    console.error('Error updating club event:', err);
    res.status(500).json({ error: 'Veranstaltung konnte nicht aktualisiert werden' });
  }
};

// Reuse shared categories endpoint from groups
export { getCategories } from './groupController.js';

