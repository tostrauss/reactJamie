import db from '../config/database.js';
import { sendPushToUser } from './pushController.js';
import { pushTexts } from '../utils/pushLocale.js';
import { attachAttendanceTiers } from '../utils/attendanceTiers.js';
import { isUserPro } from './subscriptionController.js';
import {
  freeDailyFriendRequests, dailyFriendRequestState, logFriendRequest,
  dailyFriendLimitBody, limitExempt,
} from '../utils/dailyLimits.js';

// Free accounts: 5 friend requests per Vienna day (Tina, 07.11.2026). Pro and
// app admins are exempt. Checked only once the request would really go out —
// the 400s for "already friends/pending" cost nothing.
async function friendLimitRefusal(userId, targetId) {
  const limit = freeDailyFriendRequests();
  if (limit <= 0) return null;
  const state = await dailyFriendRequestState(db, userId, targetId);
  if (state.alreadyCounted || state.used < limit) return null;
  if (await limitExempt(db, userId, isUserPro)) return null;
  return dailyFriendLimitBody(limit, state.resetsAt);
}

// Live signal for the Anfragen deck on the chat page, which shows incoming
// friend requests next to join requests since Lea's feedback (18.10.2026:
// „Man bemerkt die Freundschaftsanfragen nicht“). Called only AFTER the write
// succeeded. The payload names no one — the deck refetches
// GET /friends/requests/pending, which applies every rule — and a failing
// emit never turns a stored request into an error.
const pingFriendRequests = (req, userId, action) => {
  try {
    req.app?.get('io')?.to(`user_${userId}`).emit('friend_request_update', { action });
  } catch { /* the deck refetches on its next visit anyway */ }
};

// ==========================================
// SEND FRIEND REQUEST
// ==========================================
export const sendFriendRequest = async (req, res) => {
  try {
    const userId = parseInt(req.body.userId, 10);

    if (!userId || isNaN(userId) || userId <= 0) return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    if (userId === req.userId) return res.status(400).json({ error: 'Du kannst dir selbst keine Freundschaftsanfrage schicken' });

    // Target must exist — otherwise the INSERT trips an addressee_id FK violation
    // and falls through to a generic 500. blockUser already does this check.
    const target = await db.query('SELECT 1 FROM users WHERE id = $1', [userId]);
    if (target.rows.length === 0) return res.status(404).json({ error: 'Benutzer nicht gefunden' });

    // Check if friendship already exists (in either direction)
    const existing = await db.query(
      `SELECT id, status, requester_id FROM friendships
       WHERE (requester_id = $1 AND addressee_id = $2)
          OR (requester_id = $2 AND addressee_id = $1)`,
      [req.userId, userId]
    );

    if (existing.rows.length > 0) {
      const f = existing.rows[0];
      if (f.status === 'blocked') {
        // Don't leak whether the OTHER party blocked us — same generic 403 either way.
        return res.status(403).json({ error: 'Diese Anfrage kann nicht gesendet werden' });
      }
      if (f.status === 'accepted') return res.status(400).json({ error: 'Already friends' });
      if (f.status === 'pending') return res.status(400).json({ error: 'Friend request already pending' });
    }

    const refusal = await friendLimitRefusal(req.userId, userId);
    if (refusal) return res.status(403).json(refusal);

    if (existing.rows.length > 0) {
      const f = existing.rows[0];
      // Any other status ('rejected', cron-minted 'expired', future values) →
      // re-request by reusing the row. Falling through to the INSERT instead
      // would collide with uniq_friend_pair (23505) and permanently lock the
      // pair out of friendship, so this branch must catch everything.
      await db.query(
        `UPDATE friendships SET status = 'pending', requester_id = $1, addressee_id = $2,
         updated_at = CURRENT_TIMESTAMP, expires_at = NOW() + INTERVAL '30 days'
         WHERE id = $3`,
        [req.userId, userId, f.id]
      );
      await logFriendRequest(db, req.userId, userId);
      notifyFriendRequest(req.userId, userId).catch(() => {});
      pingFriendRequests(req, userId, 'received');
      return res.json({ message: 'Friend request sent', status: 'pending' });
    }

    // Create new friend request — expires after 30 days
    try {
      await db.query(
        `INSERT INTO friendships (requester_id, addressee_id, status, expires_at)
         VALUES ($1, $2, 'pending', NOW() + INTERVAL '30 days')`,
        [req.userId, userId]
      );
    } catch (e) {
      // 23505 = the uniq_friend_pair index caught a concurrent reverse-direction
      // request landing at the same instant — treat as already pending.
      if (e.code === '23505') {
        return res.status(400).json({ error: 'Friend request already pending' });
      }
      throw e;
    }

    await logFriendRequest(db, req.userId, userId);
    notifyFriendRequest(req.userId, userId).catch(() => {});
    pingFriendRequests(req, userId, 'received');
    res.status(201).json({ message: 'Friend request sent' });
  } catch (error) {
    console.error('Error sending friend request:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// FRIEND SUGGESTIONS — „Von deinen letzten Events"
// ==========================================
// Tina, 07.11.2026: the ⊕ sheet and the empty Friends tab suggest people the
// caller was actually out with — co-members of the caller's own past
// groups/events (last 120 days, newest event first, each person once under
// their most recent shared event). Never suggested: friends, blocks in either
// direction, frozen accounts, and anyone with a REJECTED request between the
// two („wer nicht akzeptiert hat, erscheint vorerst nicht mehr" — the name
// search still finds them, and asking again re-uses the row). An open request
// stays listed with its state, so the sheet can show „Angefragt"/„Annehmen".
export const getFriendSuggestions = async (req, res) => {
  try {
    const result = await db.query(
      `WITH my_events AS (
         SELECT g.id, g.name, g.date
           FROM group_members gm
           JOIN groups g ON g.id = gm.group_id
          WHERE gm.user_id = $1
            AND g.type IN ('group', 'event')
            AND g.deleted_at IS NULL
            AND g.date IS NOT NULL
            AND g.date < NOW()
            AND g.date > NOW() - INTERVAL '120 days'
       ),
       co AS (
         SELECT DISTINCT ON (gm.user_id) gm.user_id, me.name AS event_name, me.date AS event_date
           FROM my_events me
           JOIN group_members gm ON gm.group_id = me.id
          WHERE gm.user_id <> $1
          ORDER BY gm.user_id, me.date DESC
       )
       SELECT u.id, u.name, u.avatar_url,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS age,
              co.event_name,
              CASE WHEN f.status = 'pending' AND f.requester_id = $1 THEN 'pending_out'
                   WHEN f.status = 'pending' THEN 'pending_in'
                   ELSE 'none' END AS friend_status,
              CASE WHEN f.status = 'pending' THEN f.id END AS friendship_id
         FROM co
         JOIN users u ON u.id = co.user_id
         LEFT JOIN friendships f
                ON (f.requester_id = $1 AND f.addressee_id = u.id)
                OR (f.requester_id = u.id AND f.addressee_id = $1)
        WHERE u.is_active IS DISTINCT FROM FALSE
          AND (f.id IS NULL OR f.status NOT IN ('accepted', 'blocked', 'rejected'))
        ORDER BY co.event_date DESC, u.id
        LIMIT 20`,
      [req.userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching friend suggestions:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// RESPOND TO FRIEND REQUEST (accept/reject)
// ==========================================
export const respondFriendRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const { action } = req.body; // 'accept' | 'reject' | 'undo'

    if (!['accept', 'reject', 'undo'].includes(action)) {
      return res.status(400).json({ error: 'Action must be "accept", "reject" or "undo"' });
    }

    // Undo an accidental reject → back to pending (only a currently-rejected
    // request addressed to me; reject has no side effects so this is clean).
    if (action === 'undo') {
      const restored = await db.query(
        `UPDATE friendships SET status = 'pending', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND addressee_id = $2 AND status = 'rejected' RETURNING id`,
        [requestId, req.userId]
      );
      if (restored.rows.length === 0) {
        return res.status(404).json({ error: 'Friend request not found' });
      }
      // The answering side's own room only (here and below): keeps the deck
      // on their other devices in step. The requester is never told — a
      // rejection stays as silent as it always was.
      pingFriendRequests(req, req.userId, 'restored');
      return res.json({ message: 'Friend request restored', status: 'pending' });
    }

    // Get request (must be addressed to current user)
    const request = await db.query(
      `SELECT id, requester_id FROM friendships WHERE id = $1 AND addressee_id = $2 AND status = 'pending'`,
      [requestId, req.userId]
    );

    if (request.rows.length === 0) {
      return res.status(404).json({ error: 'Friend request not found' });
    }

    const newStatus = action === 'accept' ? 'accepted' : 'rejected';

    await db.query(
      `UPDATE friendships SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [newStatus, requestId]
    );

    if (action === 'accept') {
      notifyFriendAccepted(req.userId, request.rows[0].requester_id).catch(() => {});
    }
    pingFriendRequests(req, req.userId, newStatus);

    res.json({ message: `Friend request ${newStatus}`, status: newStatus });
  } catch (error) {
    console.error('Error responding to friend request:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET PENDING FRIEND REQUESTS (incoming)
// ==========================================
// Feeds the Friends page AND, since 18.10.2026, the chat page's Anfragen deck
// (Lea). The deck renders the same RequestCard as for a join request, so the
// row carries the same facts about the person: interests, the trusted seal
// and the Abzeichen-Stufe (requester_attendance_step; _tier is the old
// bundles' scale). updated_at (in f.*) is the deck's dedupe key: a re-sent or
// restored request reuses its row id.
export const getPendingRequests = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT f.*, u.name as requester_name, u.avatar_url as requester_avatar,
              u.bio as requester_bio, u.location as requester_location,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS requester_age,
              u.interests AS requester_interests,
              u.is_trusted_user AS requester_trusted
       FROM friendships f
       JOIN users u ON f.requester_id = u.id
       WHERE f.addressee_id = $1 AND f.status = 'pending'
       ORDER BY f.created_at DESC LIMIT 100`,
      [req.userId]
    );
    // Steps only for the rows this answer returns. Blocks need no extra
    // filter: a pair has ONE friendships row (uniq_friend_pair) and a block
    // overwrites it, so a pending request never coexists with a block in
    // either direction.
    res.json(await attachAttendanceTiers(db, result.rows, { idKey: 'requester_id', field: 'requester_attendance_tier' }));
  } catch (error) {
    console.error('Error fetching friend requests:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET SENT REQUESTS (outgoing)
// ==========================================
export const getSentRequests = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT f.*, u.name as addressee_name, u.avatar_url as addressee_avatar,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS addressee_age
       FROM friendships f
       JOIN users u ON f.addressee_id = u.id
       WHERE f.requester_id = $1 AND f.status = 'pending'
       ORDER BY f.created_at DESC LIMIT 100`,
      [req.userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching sent requests:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET FRIENDS LIST
// ==========================================
export const getFriends = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT 
         f.id as friendship_id,
         f.created_at as friends_since,
         CASE 
           WHEN f.requester_id = $1 THEN f.addressee_id 
           ELSE f.requester_id 
         END as friend_id,
         u.name, u.avatar_url, u.bio, u.location, u.last_seen,
         EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS age
       FROM friendships f
       JOIN users u ON u.id = CASE 
         WHEN f.requester_id = $1 THEN f.addressee_id 
         ELSE f.requester_id 
       END
       WHERE (f.requester_id = $1 OR f.addressee_id = $1)
         AND f.status = 'accepted'
       ORDER BY u.name ASC LIMIT 500`,
      [req.userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching friends:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// REMOVE FRIEND (unfriend)
// ==========================================
export const removeFriend = async (req, res) => {
  try {
    const { friendId } = req.params;

    const result = await db.query(
      `DELETE FROM friendships 
       WHERE ((requester_id = $1 AND addressee_id = $2) 
           OR (requester_id = $2 AND addressee_id = $1)) 
         AND status = 'accepted'`,
      [req.userId, friendId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Friendship not found' });
    }

    res.json({ message: 'Friend removed successfully' });
  } catch (error) {
    console.error('Error removing friend:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// CHECK FRIENDSHIP STATUS
// ==========================================
export const checkFriendship = async (req, res) => {
  try {
    const { userId } = req.params;

    const result = await db.query(
      `SELECT id, status, requester_id FROM friendships
       WHERE (requester_id = $1 AND addressee_id = $2)
          OR (requester_id = $2 AND addressee_id = $1)`,
      [req.userId, userId]
    );

    if (result.rows.length === 0) {
      return res.json({ status: 'none' });
    }

    const f = result.rows[0];
    // For a 'blocked' row the requester_id is always the blocker (see blockUser).
    // We expose only `blocked_by_me` so the UI can show "Blockierung aufheben"
    // but the other side just sees a normal "no relationship" view — they
    // shouldn't know they were blocked.
    if (f.status === 'blocked') {
      if (f.requester_id === req.userId) {
        return res.json({ status: 'blocked', blocked_by_me: true, friendship_id: f.id });
      }
      return res.json({ status: 'none' });
    }
    res.json({
      status: f.status,
      friendship_id: f.id,
      is_requester: f.requester_id === req.userId
    });
  } catch (error) {
    console.error('Error checking friendship:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// BLOCK USER
// ==========================================
// A block is stored in the friendships table as status='blocked'. The row is
// owned by the blocker (requester_id = blocker, addressee_id = blockee) so we
// can tell who initiated it. Any existing row between the two users is replaced
// — blocking unfriends as a side-effect, which is the expected UX.
export const blockUser = async (req, res) => {
  try {
    const targetId = parseInt(req.body.userId, 10);

    if (!targetId || isNaN(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }
    if (targetId === req.userId) {
      return res.status(400).json({ error: 'Du kannst dich nicht selbst blockieren' });
    }

    // Make sure the user exists at all
    const exists = await db.query('SELECT 1 FROM users WHERE id = $1', [targetId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    const existing = await db.query(
      `SELECT id, status, requester_id FROM friendships
       WHERE (requester_id = $1 AND addressee_id = $2)
          OR (requester_id = $2 AND addressee_id = $1)`,
      [req.userId, targetId]
    );

    if (existing.rows.length > 0) {
      // Take over the row so requester_id is the blocker — EXCEPT when the
      // other side has already blocked us. Taking over their block let a
      // blocked user "block back", then unblock (which deletes the row), and
      // then send a request + push to the person who blocked them (release
      // audit 2026-09-04). Their block stays theirs; from our side the effect
      // (no contact) is identical, so we still answer 200.
      await db.query(
        `UPDATE friendships
           SET status = 'blocked',
               requester_id = $1,
               addressee_id = $2,
               updated_at = CURRENT_TIMESTAMP,
               expires_at = NULL
         WHERE id = $3
           AND NOT (status = 'blocked' AND requester_id = $2)`,
        [req.userId, targetId, existing.rows[0].id]
      );
    } else {
      await db.query(
        `INSERT INTO friendships (requester_id, addressee_id, status)
         VALUES ($1, $2, 'blocked')`,
        [req.userId, targetId]
      );
    }

    res.json({ message: 'Nutzer blockiert', status: 'blocked' });
  } catch (error) {
    console.error('Error blocking user:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// UNBLOCK USER
// ==========================================
// Only the original blocker can unblock — deletes the row entirely so the two
// users return to the 'none' relationship and can re-add each other.
export const unblockUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const targetId = parseInt(userId, 10);

    if (!targetId || isNaN(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    }

    const result = await db.query(
      `DELETE FROM friendships
       WHERE status = 'blocked'
         AND requester_id = $1
         AND addressee_id = $2`,
      [req.userId, targetId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Blockierung nicht gefunden' });
    }

    res.json({ message: 'Blockierung aufgehoben', status: 'none' });
  } catch (error) {
    console.error('Error unblocking user:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ==========================================
// GET BLOCKED USERS (Einstellungen → Blockierte Nutzer)
// ==========================================
// Only the caller's OWN blocks (requester_id = blocker, see blockUser), never
// a block somebody else placed on them. blocked_at is the row's updated_at:
// blockUser stamps it when it takes an existing row over, an INSERT gets the
// column default — either way the moment of this block (page rebuild
// 30.11.2026: „Blockiert am 30.11.“). Frozen accounts (is_active = FALSE) are
// left out as in every other people list; the block itself stays and the
// person is listed again once the account is unfrozen. Newest block first,
// the row id breaks ties so the order never wobbles between two loads.
export const getBlockedUsers = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT f.id as friendship_id,
              u.id, u.name, u.avatar_url,
              EXTRACT(YEAR FROM AGE(u.date_of_birth))::int AS age,
              f.updated_at AS blocked_at
       FROM friendships f
       JOIN users u ON u.id = f.addressee_id
       WHERE f.status = 'blocked' AND f.requester_id = $1
         AND u.is_active IS DISTINCT FROM FALSE
       ORDER BY f.updated_at DESC, f.id DESC
       LIMIT 200`,
      [req.userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching blocked users:', error);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};

// ── Push helpers (fire-and-forget) ──────────────────────────────────────────
async function notifyFriendRequest(fromUserId, toUserId) {
  try {
    const { rows } = await db.query('SELECT name FROM users WHERE id = $1', [fromUserId]);
    const name = rows[0]?.name || 'Jemand';
    // Deep-link straight to the requester's profile — UserProfile shows the
    // Accept/Reject buttons for an incoming pending request, so the recipient
    // can act on it in one tap. (Was '/friends', which only opened the default
    // "Freunde" tab and never surfaced the request or the sender's profile.)
    sendPushToUser(toUserId, pushTexts('friendRequest', { name }), null, `/user/${fromUserId}`);
  } catch { /* non-critical */ }
}

async function notifyFriendAccepted(fromUserId, toUserId) {
  try {
    const { rows } = await db.query('SELECT name FROM users WHERE id = $1', [fromUserId]);
    const name = rows[0]?.name || 'Jemand';
    // Open the profile of the person who accepted (now a friend) — from there
    // the recipient can message them directly.
    sendPushToUser(toUserId, pushTexts('friendAccepted', { name }), null, `/user/${fromUserId}`);
  } catch { /* non-critical */ }
}