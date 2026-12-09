import db from '../config/database.js';

/**
 * B08 (Tobi, 09.12.2026): Herkunft einer Registrierung.
 *
 * Der Client schickt beim Registrieren { source, medium, campaign, referrer }
 * (erste Berührung, nur mit Analytics-Zustimmung). Gespeichert wird nur, was
 * wie ein kurzer Kanalname aussieht — keine IP, keine Geräte-ID, kein Pfad,
 * keine Einladungscodes. `referrer` ist ausschließlich eine Domain.
 */
const SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;
const DOMAIN_RE = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/;

const slug = (v, max) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s && s.length <= max && SLUG_RE.test(s) ? s : null;
};
const domain = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s && s.length <= 80 && DOMAIN_RE.test(s) ? s : null;
};

export function sanitizeSignupSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {
    source: slug(raw.source, 40),
    medium: slug(raw.medium, 40),
    campaign: slug(raw.campaign, 60),
    referrer: domain(raw.referrer),
  };
  return out.source || out.medium || out.campaign || out.referrer ? out : null;
}

// Darf eine Registrierung nie scheitern lassen (Zuordnung ist nur Statistik).
export async function saveSignupSource(userId, raw) {
  const s = sanitizeSignupSource(raw);
  if (!s) return false;
  try {
    await db.query(
      `/* signup:source */ UPDATE users
          SET signup_source = $2, signup_medium = $3, signup_campaign = $4, signup_referrer = $5
        WHERE id = $1`,
      [userId, s.source, s.medium, s.campaign, s.referrer]
    );
    return true;
  } catch (err) {
    console.error('[signup-source]', err.message);
    return false;
  }
}
