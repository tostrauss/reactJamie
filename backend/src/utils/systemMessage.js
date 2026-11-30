import db from '../config/database.js';

/**
 * The texts of the automatic chat lines — the ONE place to change them.
 *
 * Deliberately a German server constant, not an i18n key: a system message
 * is persisted as a single `content` string that every reader in every
 * language sees as-is, and the shipped clients (iOS 1.4.1 included) render
 * nothing but `content`. A per-language rendering would need structured
 * message data and a client update. Same rule as before the texts lived
 * here (2026-10-26) — only the source moved.
 *
 * Tina's final welcome text is still open (drafts with Tobi): swapping it is
 * a one-line change of welcomeGroup/welcomeClub/welcomeEvent below. Keep it
 * under the 500-character cap of postSystemMessage, which cuts silently.
 */
export const SYSTEM_TEXTS = Object.freeze({
  // A new group's chat — the creator is alone in it, so "dich".
  welcomeGroup: (name) => `Willkommen bei ${name}! Stell dich kurz vor 👋`,
  // A new club or community (createClub, and the legacy club path of
  // createGroup) — members arrive over time, so "euch".
  welcomeClub: (name) => `Willkommen bei ${name}! Stell euch kurz vor 👋`,
  // A new club event (since 2026-10-26). Participants join one by one, so
  // the group wording until Tina wants a text of its own.
  welcomeEvent: (name) => `Willkommen bei ${name}! Stell dich kurz vor 👋`,
  joined: (name) => `${name} ist der Gruppe beigetreten 🎉`,
  left: (name) => `${name} hat die Gruppe verlassen 👋`,
  // Tina's „wenn gar nichts funktioniert, auf lustig" lines (03.11.2026) for a
  // chat nobody has written in yet — jobs/engagementNudges.js picks one.
  silenceEarly: ['Hallooo? Ist hier jemand? 👀', 'Fun Fact: Gruppen, die vorher schreiben, haben mehr Spaß.'],
  silenceEve: ['Morgen ist es so weit! Oder?', 'Hallooo, das Treffen ist bald! Wollt ihr nicht schon mal klären, wo ihr euch findet? 📍'],
  silenceSoon: 'Hallooo, das Treffen ist bald! Wollt ihr nicht schon mal klären, wo ihr euch findet? 📍',
});

/**
 * The kind of an automatic line, stored in messages.system_kind (Video-
 * Befunde 30.11.2026, Tobi: Variante B). Only the two whose preview in the
 * chat list was noise carry one: „… ist der Gruppe beigetreten 🎉“ and
 * „… hat die Gruppe verlassen 👋“. The chat list's preview (getUserGroups)
 * skips them — they neither show as the last message nor move a chat up; in
 * the chat itself they stay. Every other line (welcome, JAMIE's nudges, a
 * poll's result) has NULL and shows as before.
 */
export const SYSTEM_KIND = Object.freeze({ join: 'join', leave: 'leave' });
const KNOWN_KINDS = new Set(Object.values(SYSTEM_KIND));

/**
 * Insert a system message into a group's chat and (optionally) broadcast it
 * over Socket.IO so any room members currently watching the chat see it live.
 *
 * System messages have:
 *   - user_id = NULL     (no real author; ChatPage renders them as centered pills)
 *   - message_type = 'system'
 *   - system_kind = 'join' | 'leave' for the join/leave lines, else NULL
 *
 * The receive_message socket payload mirrors the regular message shape so the
 * ChatPage handler can append it without a special branch — the renderer
 * differentiates by `message_type` alone. It carries system_kind as an extra
 * field; older apps ignore it.
 *
 * @param {number} groupId - group/club ID
 * @param {string} content - the system text (already localized)
 * @param {import('socket.io').Server} [io] - optional Socket.IO instance for live fanout
 * @param {{ kind?: 'join'|'leave' }} [opts] - SYSTEM_KIND of a join/leave line
 */
export async function postSystemMessage(groupId, content, io, { kind } = {}) {
  if (!groupId || typeof content !== 'string' || !content.trim()) return null;

  const trimmed = content.slice(0, 500);
  const systemKind = KNOWN_KINDS.has(kind) ? kind : null;

  const insertPlain = () => db.query(
    `INSERT INTO messages (group_id, user_id, content, message_type)
     VALUES ($1, NULL, $2, 'system')
     RETURNING id, group_id, user_id, content, message_type, created_at`,
    [groupId, trimmed]
  );

  try {
    let result;
    if (!systemKind) {
      result = await insertPlain();
    } else {
      try {
        result = await db.query(
          `INSERT INTO messages (group_id, user_id, content, message_type, system_kind)
           VALUES ($1, NULL, $2, 'system', $3)
           RETURNING id, group_id, user_id, content, message_type, created_at`,
          [groupId, trimmed, systemKind]
        );
      } catch (err) {
        // The column comes with this deploy's migration; in the minutes
        // before it ran the line is written as before (unmarked).
        if (err.code !== '42703') throw err;
        result = await insertPlain();
      }
    }
    const msg = result.rows[0];

    if (io && msg) {
      // Match the shape ChatPage expects from `receive_message`
      io.to(String(groupId)).emit('receive_message', {
        id: msg.id,
        group_id: msg.group_id,
        user_id: null,
        content: msg.content,
        message_type: 'system',
        system_kind: systemKind,
        created_at: msg.created_at,
      });
    }
    return msg;
  } catch (err) {
    // Never let a chat-system-message failure block the join/create flow that
    // called us. Worst case the welcome line is missing — the chat still works.
    console.error('[systemMessage] insert failed:', err.message);
    return null;
  }
}
