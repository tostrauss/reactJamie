/**
 * B08 (Tobi, 09.12.2026): Woher kommt eine Registrierung?
 *
 * Erste Berührung gewinnt, 30 Tage. Gemerkt werden nur Kanalnamen
 * (utm_source/medium/campaign), der Einladungslink (/r/<code> → „invite“, der
 * Code selbst NICHT) und die Referrer-DOMAIN. Keine IP, keine Geräte-ID, kein
 * Pfad. Datenschutz: Wie alle Analytics (useAnalytics) nur mit Zustimmung —
 * ohne „Ja“ im Banner wird nichts gespeichert und nichts gesendet; die
 * Messung der ersten Berührung bleibt bis dahin nur im Arbeitsspeicher.
 *
 * Eine Berührung ohne Hinweis (kein UTM, kein Einladungslink, kein externer
 * Referrer) wird nicht gespeichert: sie soll eine spätere, informative
 * Berührung innerhalb der 30 Tage nicht blockieren. Beim Senden gilt dann
 * „in_app“ (native App) bzw. „direct“.
 */
import { safeStorage } from './safeStorage';
import { isNative } from './platform';

// Derselbe Schlüssel wie ConsentBanner.CONSENT_KEY — hier als Literal, weil
// ConsentBanner persistFirstTouch() importiert (sonst Importzyklus).
const CONSENT_KEY = 'jamie_analytics_consent';
export const ATTRIBUTION_KEY = 'jamie_first_touch';
export const ATTRIBUTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;
const slug = (v, max) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s && s.length <= max && SLUG_RE.test(s) ? s : '';
};

export const referrerDomain = (referrer, ownHost = '') => {
  try {
    const host = new URL(referrer).hostname.toLowerCase().replace(/^www\./, '');
    const own = String(ownHost).toLowerCase().replace(/^www\./, '');
    if (!host || host === own || host.endsWith('.jamie-app.com') || host === 'jamie-app.com') return '';
    return host.length <= 80 ? host : '';
  } catch { return ''; }
};

// Aus URL + Referrer eine Berührung bauen; null = kein Hinweis.
export function buildTouch({ search = '', pathname = '', referrer = '', host = '' } = {}, now = Date.now()) {
  const q = new URLSearchParams(search);
  let source = slug(q.get('utm_source'), 40);
  const medium = slug(q.get('utm_medium'), 40);
  const campaign = slug(q.get('utm_campaign'), 60);
  const ref = referrerDomain(referrer, host);
  if (!source && /^\/r\/[^/]+/.test(pathname)) source = 'invite';
  if (!source && ref) source = 'referral';
  if (!source && !medium && !campaign && !ref) return null;
  return { source, medium, campaign, referrer: ref, at: now };
}

const hasConsent = () => safeStorage.getItem(CONSENT_KEY) === 'true';

let pending = null; // erste Berührung dieses App-Starts, bis die Zustimmung da ist

const readStored = (now = Date.now()) => {
  const raw = safeStorage.getItem(ATTRIBUTION_KEY);
  if (!raw) return null;
  try {
    const t = JSON.parse(raw);
    if (t && typeof t.at === 'number' && now - t.at <= ATTRIBUTION_TTL_MS) return t;
  } catch { /* kaputt → verwerfen */ }
  safeStorage.removeItem(ATTRIBUTION_KEY);
  return null;
};

export function persistFirstTouch(now = Date.now()) {
  if (!pending || !hasConsent()) return;
  if (!readStored(now)) safeStorage.setItem(ATTRIBUTION_KEY, JSON.stringify(pending));
  pending = null;
}

// Beim App-Start aufrufen (main.jsx). Erste Berührung gewinnt.
export function captureFirstTouch(loc = window.location, referrer = document.referrer, now = Date.now()) {
  const touch = buildTouch({ search: loc.search, pathname: loc.pathname, referrer, host: loc.hostname }, now);
  if (touch && !pending && !readStored(now)) pending = touch;
  persistFirstTouch(now);
}

// Zum Mitsenden bei Registrierung / Erst-Login; null ohne Zustimmung.
export function readAttribution(now = Date.now()) {
  if (!hasConsent()) return null;
  const t = readStored(now) || pending;
  const base = t || { source: isNative() ? 'in_app' : 'direct', medium: '', campaign: '', referrer: '' };
  const out = {};
  for (const k of ['source', 'medium', 'campaign', 'referrer']) if (base[k]) out[k] = base[k];
  return out;
}

export const __resetAttributionForTests = () => { pending = null; };
