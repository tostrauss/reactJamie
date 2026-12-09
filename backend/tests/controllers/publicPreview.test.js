import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

process.env.NODE_ENV = 'test';

// B07 (Tobi, 09.12.2026): öffentliche Vorschau ohne Login. Die Tests pinnen
// die Allow-Liste (nie Adresse, nie Namen), privat, abgesagt und unbekannt.
const query = vi.fn();
vi.mock('../../src/config/database.js', () => ({ default: { query: (...a) => query(...a) } }));
vi.mock('../../src/config/redis.js', () => ({ redisClient: null, redisSubscriber: null }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({
  publicPreviewLimiter: (_req, _res, next) => next(),
}));

import publicRoutes from '../../src/routes/publicRoutes.js';
import { toPublicPreview, buildSitemap, getSitemap } from '../../src/controllers/publicPreviewController.js';
import { finalErrorHandler } from '../../src/middleware/errors.js';
import { invalidatePrefix } from '../../src/utils/cache.js';

const app = express();
app.use('/api/public', publicRoutes);
app.get('/sitemap.xml', getSitemap('https://app.test'));
app.use(finalErrorHandler);

let nextId = 100;
const row = (over = {}) => ({
  id: nextId++, name: 'Brettspielabend', type: 'group', category: 'Spiele',
  date: new Date('2026-12-13T18:00:00Z'), location: 'Café Kriemhild, Mariahilfer Straße 5, 1060 Wien',
  image_url: 'https://cdn.example/x.jpg', description: 'Wir spielen Catan.',
  max_members: 8, members_count: 5, is_active: true, is_private: false,
  approval_status: 'approved', club_name: null, ...over,
});

beforeEach(() => { query.mockReset(); invalidatePrefix('public-preview:'); });

describe('toPublicPreview: Allow-Liste', () => {
  it('liefert Bezirk statt Adresse, Zahlen statt Namen', () => {
    const out = toPublicPreview('group', row({ id: 1, club_name: 'Spielclub' }));
    expect(out).toMatchObject({
      kind: 'group', title: 'Brettspielabend', area: 'Wien, 6. Bezirk',
      memberCount: 5, freeSpots: 3, clubName: 'Spielclub', category: 'Spiele',
    });
    const json = JSON.stringify(out);
    expect(json).not.toMatch(/Kriemhild|Mariahilfer/);
    expect(Object.keys(out)).not.toEqual(expect.arrayContaining(['location', 'members', 'owner_id']));
  });

  it('kürzt die Beschreibung und fängt unsichere Bild-URLs ab', () => {
    const out = toPublicPreview('group', row({ description: 'x'.repeat(500), image_url: '//evil.test/a.jpg' }));
    expect(out.description.length).toBeLessThanOrEqual(160);
    expect(out.image).toBeNull();
  });

  it('Clubs haben keine freien Plätze', () => {
    expect(toPublicPreview('club', row({ type: 'club' })).freeSpots).toBeNull();
  });

  it('privat: nur „privat“, kein Titel', () => {
    expect(toPublicPreview('group', row({ id: 2, is_private: true }))).toEqual({ kind: 'group', id: 2, private: true });
  });

  it('nicht freigegebener Club ist privat', () => {
    expect(toPublicPreview('club', row({ id: 3, approval_status: 'pending' }))).toEqual({ kind: 'club', id: 3, private: true });
  });

  it('abgesagt: nur Titel und Flag', () => {
    expect(toPublicPreview('group', row({ id: 4, is_active: false }))).toEqual({
      kind: 'group', id: 4, cancelled: true, title: 'Brettspielabend',
    });
  });
});

describe('GET /api/public/…', () => {
  it('Treffen ohne Login: 200 mit Cache-Header', async () => {
    query.mockResolvedValue({ rows: [row({ id: 10 })] });
    const res = await request(app).get('/api/public/groups/10');
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Brettspielabend');
    expect(res.headers['cache-control']).toMatch(/public/);
    expect(query.mock.calls[0][1]).toEqual([10, 'group']);
  });

  it('Club fragt type club ab', async () => {
    query.mockResolvedValue({ rows: [row({ id: 11, type: 'club' })] });
    await request(app).get('/api/public/clubs/11');
    expect(query.mock.calls[0][1]).toEqual([11, 'club']);
  });

  it('zweite Anfrage kommt aus dem Cache', async () => {
    query.mockResolvedValue({ rows: [row({ id: 12 })] });
    await request(app).get('/api/public/groups/12');
    await request(app).get('/api/public/groups/12');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('privat: 200 ohne Titel', async () => {
    query.mockResolvedValue({ rows: [row({ id: 13, is_private: true })] });
    const res = await request(app).get('/api/public/groups/13');
    expect(res.body).toEqual({ kind: 'group', id: 13, private: true });
  });

  it('unbekannt: 404 mit code', async () => {
    query.mockResolvedValue({ rows: [] });
    const res = await request(app).get('/api/public/groups/14');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('PUBLIC_NOT_FOUND');
  });

  it('ungültige ID: 400 ohne DB', async () => {
    const res = await request(app).get('/api/public/groups/abc');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_ID');
    expect(query).not.toHaveBeenCalled();
  });
});

describe('sitemap.xml', () => {
  it('listet nur Club-Adressen, nur IDs', async () => {
    query.mockResolvedValue({ rows: [{ id: 5 }, { id: 9 }] });
    const res = await request(app).get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/xml/);
    expect(res.text).toContain('<loc>https://app.test/club/5</loc>');
    expect(res.text).toContain('<loc>https://app.test/club/9</loc>');
    expect(query.mock.calls[0][0]).toMatch(/is_private = FALSE/);
    expect(query.mock.calls[0][0]).toMatch(/approval_status = 'approved'/);
  });

  it('leere Liste ergibt gültiges XML', () => {
    expect(buildSitemap('https://x', [])).toContain('</urlset>');
  });
});
