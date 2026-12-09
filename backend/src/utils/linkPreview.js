// Link-Vorschau für geteilte Treffen, Clubs und Deals (B05, Tobi 09.12.2026).
//
// WhatsApp, iMessage, Instagram und Telegram lesen nur das nackte HTML einer
// URL, sie führen kein JavaScript aus. Die SPA lieferte für jeden Pfad dasselbe
// index.html, also zeigte jeder geteilte Link dieselbe (zudem kaputte) Vorschau.
// Hier wird für /group/:id, /club/:id und /deal/:id der Meta-Block des
// index.html pro Eintrag ersetzt.
//
// Datenschutz: nur Titel, Zeit, Bezirk/Stadt und freie Plätze. Nie die Adresse,
// nie Teilnehmernamen (gleiche Regel wie frontend/src/utils/place.js, Tina
// 02.12.2026). Nur öffentlich sichtbare Einträge; alles andere und jeder Fehler
// ergibt das Standard-HTML, niemals einen 500er.
import db from '../config/database.js';
import { getCached, setCached } from './cache.js';

const DEFAULT_IMAGE_PATH = '/og-image.png';
const CACHE_TTL_MS = 5 * 60_000;
const ROUTE = /^\/(group|club|deal)\/(\d{1,9})\/?$/;

export const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const COUNTRY = /^(österreich|austria|deutschland|germany|schweiz|suisse|svizzera|switzerland|italien|italia|italy|frankreich|france|spanien|españa|spain)$/i;

/** Spiegel von placeArea in frontend/src/utils/place.js: nur Bezirk oder Stadt, im Zweifel ''. */
export const placeArea = (location) => {
  const parts = String(location || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  for (const p of parts) {
    const vienna = p.match(/\b1(\d{2})0\s+(?:Wien|Vienna|Vienne|Viena)\b/i);
    if (vienna) {
      const district = Number(vienna[1]);
      if (district >= 1 && district <= 23) return `Wien, ${district}. Bezirk`;
      return 'Wien';
    }
  }
  for (const p of parts) {
    const city = p.match(/^\d{4,5}\s+(\D+?)(?:\s+[A-Z]{2})?$/);
    if (city) return city[1].trim();
  }
  const named = parts.filter((p) => !COUNTRY.test(p));
  if (!named.length) return '';
  const last = named[named.length - 1];
  if (/\d/.test(last)) return '';
  if (named.length === 1 && /\s/.test(last)) return '';
  return last;
};

/** „Sa., 13. Dez., 18:00“ — das Datum ist die Wiener Wanduhr mit UTC-Etikett (utils/recurrence.js). */
export const formatWhen = (date) => {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  const day = d.toLocaleDateString('de-AT', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const hasTime = !(d.getUTCHours() === 0 && d.getUTCMinutes() === 0);
  const time = hasTime ? d.toLocaleTimeString('de-AT', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) : '';
  return [day, time].filter(Boolean).join(', ');
};

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

const absoluteImage = (url, base) => {
  if (typeof url === 'string' && /^https:\/\//i.test(url)) return url;
  if (typeof url === 'string' && url.startsWith('/') && !url.startsWith('//')) return `${base}${url}`;
  return `${base}${DEFAULT_IMAGE_PATH}`;
};

/** Reine Funktion: Datensatz → Meta-Werte. */
export function buildPreview(kind, row, base) {
  const url = `${base}/${kind}/${row.id}`;
  if (kind === 'deal') {
    return {
      title: clip(String(row.name || 'JAMIE'), 90),
      description: clip([row.deal_label, row.category].filter(Boolean).join(' · '), 200),
      image: absoluteImage(Array.isArray(row.photos) ? row.photos[0] : null, base),
      url,
    };
  }
  const free = row.type === 'group' && row.max_members
    ? Math.max(0, Number(row.max_members) - Number(row.members_count || 0))
    : null;
  const parts = [
    formatWhen(row.date),
    placeArea(row.location),
    free === null ? '' : free === 0 ? 'ausgebucht' : `${free} ${free === 1 ? 'Platz' : 'Plätze'} frei`,
  ].filter(Boolean);
  return {
    title: clip(String(row.name || 'JAMIE'), 90),
    description: clip(parts.join(' · ') || 'Mach mit auf JAMIE.', 200),
    image: absoluteImage(row.image_url, base),
    url,
  };
}

/** Setzt og:/twitter:-Tags und <title> im index.html neu; fehlt ein Tag, bleibt er wie er ist. */
export function injectMeta(html, meta) {
  const t = escapeHtml(meta.title);
  const d = escapeHtml(meta.description);
  const i = escapeHtml(meta.image);
  const u = escapeHtml(meta.url);
  const setContent = (src, attr, name, value) =>
    src.replace(
      new RegExp(`(<meta\\s+${attr}="${name}"\\s+content=")[^"]*(")`, 'i'),
      (_m, a, b) => `${a}${value}${b}`,
    );
  let out = html;
  for (const [attr, name, value] of [
    ['property', 'og:title', t], ['property', 'og:description', d],
    ['property', 'og:image', i], ['property', 'og:url', u],
    ['name', 'twitter:title', t], ['name', 'twitter:description', d], ['name', 'twitter:image', i],
  ]) out = setContent(out, attr, name, value);
  return out.replace(/<title>[^<]*<\/title>/i, () => `<title>${t}</title>`);
}

const QUERIES = {
  group: `SELECT id, name, type, date, location, image_url, max_members, members_count FROM groups
          WHERE id = $1 AND type = 'group' AND is_active = TRUE AND deleted_at IS NULL AND is_private = FALSE`,
  club: `SELECT id, name, type, date, location, image_url, max_members, members_count FROM groups
         WHERE id = $1 AND type = 'club' AND is_active = TRUE AND deleted_at IS NULL AND is_private = FALSE
           AND approval_status = 'approved'`,
  deal: `SELECT id, name, category, deal_label, photos FROM deals
         WHERE id = $1 AND is_active = TRUE AND (visible_until IS NULL OR visible_until > NOW())`,
};

/** Liefert das HTML für den Pfad; bei allem Unklaren das unveränderte `html`. */
export async function renderIndexFor(pathname, html, base) {
  const m = ROUTE.exec(pathname);
  if (!m) return html;
  const [, kind, id] = m;
  const key = `og:${kind}:${id}`;
  try {
    const cached = getCached(key);
    if (cached !== null) return cached.miss ? html : injectMeta(html, cached.meta);
    const { rows } = await db.query(QUERIES[kind], [Number(id)]);
    if (!rows.length) {
      setCached(key, { miss: true }, CACHE_TTL_MS);
      return html;
    }
    const meta = buildPreview(kind, rows[0], base);
    setCached(key, { meta }, CACHE_TTL_MS);
    return injectMeta(html, meta);
  } catch (err) {
    console.warn('[link-preview] fallback to default:', err.message);
    return html;
  }
}
