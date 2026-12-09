// Öffentliche Vorschau für Treffen und Clubs ohne Login (B07, Tobi 09.12.2026).
//
// Nicht-Nutzer, die einen geteilten Link öffnen, sollen sehen, was sie
// erwartet, bevor sie ein Konto anlegen. Darum liefert dieser Endpunkt eine
// bewusst kleine Allow-Liste: Titel, Kategorie, Datum/Uhrzeit, Bezirk oder
// Stadt, Titelbild, Teilnehmerzahl und freie Plätze, Club-Name und eine
// gekürzte Beschreibung.
//
// Datenschutz: nie die Adresse (nur Bezirk/Stadt, gleiche Regel wie
// utils/place.js, Tina 02.12.2026), nie Namen oder Fotos von Teilnehmern,
// kein Chat. Private Treffen und nicht freigegebene Clubs verraten nur, dass
// es sie gibt („privat“); Abgesagte nur den Titel.
import db from '../config/database.js';
import { AppError, asyncHandler } from '../middleware/errors.js';
import { getCached, setCached } from '../utils/cache.js';
import { placeArea } from '../utils/linkPreview.js';

const CACHE_TTL_MS = 2 * 60_000;
const DESCRIPTION_MAX = 160;

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Reine Funktion: Datenbankzeile → öffentliche Antwort. Hier liegt die Allow-Liste. */
export function toPublicPreview(kind, row) {
  const base = { kind, id: row.id };
  if (row.is_private || (kind === 'club' && row.approval_status !== 'approved')) {
    return { ...base, private: true };
  }
  const title = clip(String(row.name || ''), 90);
  if (row.is_active === false) return { ...base, cancelled: true, title };
  const max = Number(row.max_members) || null;
  const count = Number(row.members_count) || 0;
  return {
    ...base,
    title,
    category: row.category || null,
    date: row.date ? new Date(row.date).toISOString() : null,
    area: placeArea(row.location) || null,
    image: typeof row.image_url === 'string' && /^(https:\/\/|\/)/.test(row.image_url) && !row.image_url.startsWith('//')
      ? row.image_url : null,
    memberCount: count,
    freeSpots: kind === 'group' && max ? Math.max(0, max - count) : null,
    clubName: row.club_name || null,
    description: row.description ? clip(String(row.description).replace(/\s+/g, ' ').trim(), DESCRIPTION_MAX) : null,
  };
}

const SQL = `/* public:preview */
  SELECT g.id, g.name, g.type, g.category, g.date, g.location, g.image_url, g.description,
         g.max_members, g.members_count, g.is_active, g.is_private, g.approval_status,
         CASE WHEN c.id IS NOT NULL AND c.is_private = FALSE AND c.is_active = TRUE
                   AND c.deleted_at IS NULL AND c.approval_status = 'approved'
              THEN c.name END AS club_name
    FROM groups g
    LEFT JOIN groups c ON c.id = g.parent_club_id AND c.type = 'club'
   WHERE g.id = $1 AND g.type = $2 AND g.deleted_at IS NULL`;

export const getPublicPreview = (kind) => asyncHandler(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) {
    throw new AppError(400, 'Ungültige ID', 'INVALID_ID');
  }
  const key = `public-preview:${kind}:${id}`;
  let body = getCached(key);
  if (body === null) {
    const { rows } = await db.query(SQL, [id, kind]);
    body = rows.length ? toPublicPreview(kind, rows[0]) : { notFound: true };
    setCached(key, body, CACHE_TTL_MS);
  }
  if (body.notFound) throw new AppError(404, 'Dieser Eintrag existiert nicht', 'PUBLIC_NOT_FOUND');
  // Kurz im Browser/CDN halten, aber nie den Login-Zustand mitschneiden.
  res.set('Cache-Control', 'public, max-age=60');
  res.json(body);
});

// sitemap.xml: nur freigegebene, öffentliche, aktive Clubs (Tobi 09.12.2026, B07;
// Treffen sind zeitlich begrenzt und gehören nicht hinein). 1 h im Cache, max.
// 5000 Einträge (Sitemap-Grenze 50.000). Nur IDs, nie Namen.
const SITEMAP_LIMIT = 5000;
export const buildSitemap = (base, ids) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
  + ids.map((id) => `  <url><loc>${base}/club/${id}</loc></url>\n`).join('')
  + '</urlset>\n';

export const getSitemap = (base) => asyncHandler(async (_req, res) => {
  let xml = getCached('public-preview:sitemap');
  if (xml === null) {
    const { rows } = await db.query(
      `/* public:sitemap */ SELECT id FROM groups
        WHERE type = 'club' AND is_active = TRUE AND deleted_at IS NULL
          AND is_private = FALSE AND approval_status = 'approved'
        ORDER BY id LIMIT ${SITEMAP_LIMIT}`,
    );
    xml = buildSitemap(base, rows.map((r) => r.id));
    setCached('public-preview:sitemap', xml, 60 * 60_000);
  }
  res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(xml);
});
