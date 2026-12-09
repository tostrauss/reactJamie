/**
 * Aktivierungs-Trichter (B09, Tobi 09.12.2026) — Nacht-Rollup.
 *
 * Je Registrierungswoche (Montag, UTC) und Quelle (users.signup_source, B08;
 * source '*' = alle) zählt der Job, wie viele neue Nutzer jeden Schritt
 * geschafft haben:
 *   Registrierung → Onboarding fertig → Profilfoto → Treffen/Club beigetreten
 *   → erste Nachricht → an einem Treffen teilgenommen → wiedergekommen (D7).
 * Alles aus vorhandenen Tabellen, keine neuen Events. Ergebnis: nur Zahlen in
 * `activation_cohorts`, nichts Personenbezogenes. Läuft nach dem
 * Analytics-Rollup (02:30), also vor dem 03:00-Purge der Events.
 *
 * Definitionen (bewusst einfach, im PR erklärt):
 *  - Onboarding: users.onboarding_completed (kein Zeitstempel → keine Median-Zeit).
 *  - Foto: users.avatar_url gesetzt (kein Zeitstempel).
 *  - Beigetreten: group_members-Zeile mit role <> 'owner' (eigene Gründung zählt nicht).
 *  - Nachricht: Gruppen-Nachricht (ohne System-Zeilen) oder DM.
 *  - Teilgenommen: event_reviews-Zeile über mich mit was_present = true.
 *  - D7 „wiedergekommen“: aktiv (gleiche Definition wie DAU) an Tag 7–13 nach
 *    der Registrierung. Zählt erst, wenn Tag 14 vorbei ist (d7_eligible).
 */
import db from '../config/database.js';

export const WEEKS = 10; // 8 angezeigt + 2 Puffer, bleibt im 90-Tage-Fenster der Events

const addDays = (dateStr, n) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const todayUTC = () => new Date().toISOString().slice(0, 10);
/** Montag der Woche (UTC) als YYYY-MM-DD. */
export const mondayOf = (dateStr) => {
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay(); // 0 = Sonntag
  return addDays(dateStr, -((dow + 6) % 7));
};

// Gleiche Aktivitätsquellen wie jobs/analyticsRollup.js (ACTIVITY_UNION).
// $1 = Start, $2 = Ende (exklusiv).
const ACTIVITY = `
  SELECT user_id, created_at::date AS d FROM analytics_events WHERE user_id IS NOT NULL AND created_at >= $1 AND created_at < $2
  UNION ALL SELECT user_id,   created_at::date FROM messages        WHERE user_id IS NOT NULL AND created_at >= $1 AND created_at < $2
  UNION ALL SELECT sender_id, created_at::date FROM direct_messages WHERE created_at >= $1 AND created_at < $2
  UNION ALL SELECT user_id,   joined_at::date  FROM group_members   WHERE joined_at  >= $1 AND joined_at  < $2
  UNION ALL SELECT owner_id,  created_at::date FROM groups          WHERE created_at >= $1 AND created_at < $2
  UNION ALL SELECT user_id,   created_at::date FROM user_pinnwand   WHERE created_at >= $1 AND created_at < $2
  UNION ALL SELECT requester_id, created_at::date FROM friendships  WHERE created_at >= $1 AND created_at < $2
`;

const cohort = (a, b) => `
  u AS (
    SELECT id, created_at, date_trunc('week', created_at)::date AS wk,
           COALESCE(signup_source, 'unbekannt') AS src
      FROM users WHERE created_at >= $${a} AND created_at < $${b})`;

const GROUP = `GROUP BY GROUPING SETS ((u.wk, u.src), (u.wk))`;
const KEY = `u.wk AS wk, CASE WHEN GROUPING(u.src) = 1 THEN '*' ELSE u.src END AS src`;

/** Schritte 1–6 + Median-Stunden. $3/$4 = Kohortenfenster (Registrierung). */
const STEPS_SQL = `
  WITH ${cohort(1, 2)},
  j AS (SELECT gm.user_id, MIN(gm.joined_at) AS t FROM group_members gm JOIN u ON u.id = gm.user_id
         WHERE gm.role <> 'owner' GROUP BY 1),
  m AS (SELECT user_id, MIN(t) AS t FROM (
          SELECT ms.user_id, ms.created_at AS t FROM messages ms JOIN u ON u.id = ms.user_id WHERE ms.system_kind IS NULL
          UNION ALL SELECT dm.sender_id, dm.created_at FROM direct_messages dm JOIN u ON u.id = dm.sender_id) x
         GROUP BY 1),
  a AS (SELECT er.reviewed_user_id AS user_id, MIN(er.created_at) AS t FROM event_reviews er JOIN u ON u.id = er.reviewed_user_id
         WHERE er.was_present GROUP BY 1)
  SELECT ${KEY},
         COUNT(*)::int AS signups,
         COUNT(*) FILTER (WHERE x.onboarding_completed)::int AS onboarded,
         COUNT(*) FILTER (WHERE x.avatar_url IS NOT NULL AND x.avatar_url <> '')::int AS photo,
         COUNT(j.t)::int AS joined,
         COUNT(m.t)::int AS messaged,
         COUNT(a.t)::int AS attended,
         ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (j.t - u.created_at)) / 3600))::numeric, 1) AS median_h_joined,
         ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (m.t - u.created_at)) / 3600))::numeric, 1) AS median_h_messaged,
         ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (a.t - u.created_at)) / 3600))::numeric, 1) AS median_h_attended
    FROM u
    JOIN users x ON x.id = u.id
    LEFT JOIN j ON j.user_id = u.id
    LEFT JOIN m ON m.user_id = u.id
    LEFT JOIN a ON a.user_id = u.id
   ${GROUP}`;

/** D7: aktiv an Tag 7–13 nach Registrierung; nur Nutzer, deren Tag 14 vorbei ist. */
const D7_SQL = `
  WITH ${cohort(3, 4)},
  act AS (SELECT DISTINCT user_id, d FROM (${ACTIVITY}) y WHERE user_id IS NOT NULL)
  SELECT ${KEY},
         COUNT(*) FILTER (WHERE u.created_at::date + 14 <= CURRENT_DATE)::int AS d7_eligible,
         COUNT(*) FILTER (WHERE u.created_at::date + 14 <= CURRENT_DATE AND EXISTS (
           SELECT 1 FROM act WHERE act.user_id = u.id
              AND act.d >= u.created_at::date + 7 AND act.d < u.created_at::date + 14))::int AS d7
    FROM u
   ${GROUP}`;

const keyOf = (r) => `${String(r.wk).slice(0, 10)}|${r.src}`;

/** Berechnet und schreibt die letzten WEEKS Kohorten (idempotent, überschreibt). */
export async function runActivationRollup() {
  const today = todayUTC();
  const from = addDays(mondayOf(today), -7 * (WEEKS - 1));
  const to = addDays(today, 1);
  // D7: $1/$2 = Aktivitätsfenster, $3/$4 = Registrierungsfenster.
  const actFrom = addDays(from, 7);
  const actTo = addDays(to, 14);
  const steps = await db.query(STEPS_SQL, [from, to]);
  const d7 = await db.query(D7_SQL, [actFrom, actTo, from, to]);
  const d7By = new Map(d7.rows.map((r) => [keyOf(r), r]));

  let written = 0;
  for (const r of steps.rows) {
    const e = d7By.get(keyOf(r)) || { d7_eligible: 0, d7: 0 };
    await db.query(
      `INSERT INTO activation_cohorts
         (cohort_week, source, signups, onboarded, photo, joined, messaged, attended,
          d7_eligible, d7, median_h_joined, median_h_messaged, median_h_attended, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, CURRENT_TIMESTAMP)
       ON CONFLICT (cohort_week, source) DO UPDATE SET
         signups=EXCLUDED.signups, onboarded=EXCLUDED.onboarded, photo=EXCLUDED.photo,
         joined=EXCLUDED.joined, messaged=EXCLUDED.messaged, attended=EXCLUDED.attended,
         d7_eligible=EXCLUDED.d7_eligible, d7=EXCLUDED.d7,
         median_h_joined=EXCLUDED.median_h_joined, median_h_messaged=EXCLUDED.median_h_messaged,
         median_h_attended=EXCLUDED.median_h_attended, updated_at=CURRENT_TIMESTAMP`,
      [String(r.wk).slice(0, 10), r.src, r.signups, r.onboarded, r.photo, r.joined, r.messaged, r.attended,
       e.d7_eligible, e.d7, r.median_h_joined, r.median_h_messaged, r.median_h_attended]
    );
    written++;
  }
  console.log(`[activation-rollup] ${written} Kohortenzeilen`);
  return { written };
}

/** Beim Boot: Tabelle leer → einmal füllen, damit die Karte nicht bis 02:30 leer bleibt. */
export async function activationBackfillIfEmpty() {
  try {
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM activation_cohorts');
    if (rows[0].n === 0) await runActivationRollup();
  } catch (err) {
    console.error('[activation-rollup] backfill failed:', err.message);
  }
}
