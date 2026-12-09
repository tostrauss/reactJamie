// „Freunde einladen“ — der einmalige Hinweis nach dem ersten besuchten Treffen
// (B18, Tobi 09.12.2026). Baut auf B06 (Einladungslink /r/<code>) auf; die App
// zeigt ihn als letzten Teil der Warteschlange in PostEventPrompts.
//
// WER: wer bei einem Treffen dabei war (Mitglied bis zum Ende des Tages, auch
// als Ersteller), dessen Tag vorbei ist und höchstens HINT_WINDOW_DAYS her ist
// — und wer ihn noch nie geschlossen hat und noch niemanden eingeladen hat
// (used_count = 0). Nicht für ausgefallene, gelöschte oder wöchentliche Events.
//
// EINMALIG: Jedes Schließen (Teilen oder „Nicht mehr zeigen“) schreibt eine
// Zeile in invite_hint_dismissals — serverseitig, damit es auch nach einem
// Gerätewechsel oder Neuinstallieren nicht zurückkommt, nicht nur in safeStorage.
//
// Keine Credits: Einladungen bringen weiterhin nichts außer dem Abzeichen
// (REFERRAL_CREDITS_ENABLED = false, Tina 24.06.2026).
//
// Notschalter INVITE_HINT=false: kein Hinweis (backend/.env.example).
// Nie ein 5xx beim Lesen: api.js wiederholt GETs bei 5xx — jeder Fehler (auch
// 42P01 vor der Migration) wird geloggt und als 200 [] beantwortet.

import db from '../config/database.js';
import { joinedInTimeSql } from '../utils/attendanceTiers.js';
import { parentClubGateSql } from '../utils/clubGate.js';

export const HINT_WINDOW_DAYS = 14;

const hintEnabled = () => process.env.INVITE_HINT !== 'false';

const HINT_SQL = `
  SELECT rc.code AS referral_code
    FROM referral_codes rc
   WHERE rc.user_id = $1
     AND COALESCE(rc.used_count, 0) = 0
     AND NOT EXISTS (SELECT 1 FROM invite_hint_dismissals d WHERE d.user_id = $1)
     AND EXISTS (
       SELECT 1
         FROM group_members me
         JOIN groups g ON g.id = me.group_id
        WHERE me.user_id = $1
          AND ${joinedInTimeSql('me', 'g')}
          AND g.type IN ('group', 'event')
          AND g.date IS NOT NULL
          AND g.is_active IS NOT FALSE
          AND g.deleted_at IS NULL
          AND g.did_not_take_place IS NOT TRUE
          AND g.is_recurring_weekly IS NOT TRUE
          AND ${parentClubGateSql('g')}
          AND g.date::date <  (NOW() AT TIME ZONE 'Europe/Vienna')::date
          AND g.date::date >= (NOW() AT TIME ZONE 'Europe/Vienna')::date - ${HINT_WINDOW_DAYS})`;

// GET /api/users/me/invite-hint → [{ referral_code }] oder []
export const getMyInviteHint = async (req, res) => {
  if (!hintEnabled()) return res.json([]);
  try {
    const { rows } = await db.query(HINT_SQL, [req.userId]);
    res.json(rows.map((r) => ({ referral_code: r.referral_code })));
  } catch (err) {
    if (err?.code !== '42P01' && err?.code !== '42703') console.error('getMyInviteHint error:', err?.message);
    res.json([]);
  }
};

// POST /api/users/me/invite-hint/dismiss — idempotent, schließt für immer.
export const dismissInviteHint = async (req, res) => {
  try {
    await db.query(
      'INSERT INTO invite_hint_dismissals (user_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [req.userId]
    );
    res.json({ success: true });
  } catch (err) {
    if (err?.code === '42P01') {
      return res.status(503).json({
        error: 'Das geht gerade nicht – bitte versuch es gleich noch einmal.', code: 'INVITE_HINT_UNAVAILABLE' });
    }
    console.error('dismissInviteHint error:', err?.message);
    res.status(500).json({ error: 'Interner Serverfehler' });
  }
};
