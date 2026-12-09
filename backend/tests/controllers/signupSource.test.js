import { describe, it, expect, vi, beforeEach } from 'vitest';

// B08 (Tobi, 09.12.2026): Herkunft der Registrierung — Bereinigung, Speichern, Admin-Zählung.
process.env.JWT_SECRET = 'test-secret-key';
process.env.NODE_ENV = 'test';

vi.mock('../../src/config/database.js', () => ({ default: { query: vi.fn() } }));
vi.mock('../../src/config/sentry.js', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));
vi.mock('../../src/socket.js', () => ({ revokeUserSessions: vi.fn() }));
vi.mock('../../src/jobs/backup.js', () => ({
  isBackupConfigured: () => false, missingBackupEnv: () => [], listBackupObjects: vi.fn(), DB_BACKUP_PREFIX: 'db/',
}));
vi.mock('geoip-lite', () => ({ default: { lookup: () => null } }));

const db = (await import('../../src/config/database.js')).default;
const { sanitizeSignupSource, saveSignupSource } = await import('../../src/utils/signupSource.js');
const { getSignupSources } = await import('../../src/controllers/adminController.js');

beforeEach(() => { vi.mocked(db.query).mockReset(); });

describe('sanitizeSignupSource', () => {
  it('nimmt Kanalnamen, normalisiert auf Kleinbuchstaben', () => {
    expect(sanitizeSignupSource({ source: 'Flyer', medium: 'print', campaign: 'liberi-beerpong', referrer: 'Instagram.com' }))
      .toEqual({ source: 'flyer', medium: 'print', campaign: 'liberi-beerpong', referrer: 'instagram.com' });
  });
  it('verwirft Sonderzeichen, Zu-Langes, URLs und Nicht-Objekte', () => {
    expect(sanitizeSignupSource({ source: '<b>x</b>', referrer: 'https://a.com/pfad?x=1' })).toBeNull();
    expect(sanitizeSignupSource({ source: 'a'.repeat(41) })).toBeNull();
    expect(sanitizeSignupSource('flyer')).toBeNull();
    expect(sanitizeSignupSource(null)).toBeNull();
  });
  it('behält gültige Felder, wenn andere ungültig sind', () => {
    expect(sanitizeSignupSource({ source: 'tv', campaign: 'a b' })).toEqual({ source: 'tv', medium: null, campaign: null, referrer: null });
  });
});

describe('saveSignupSource', () => {
  it('schreibt parametrisiert in users', async () => {
    vi.mocked(db.query).mockResolvedValue({ rows: [] });
    expect(await saveSignupSource(7, { source: 'flyer', medium: 'print', campaign: 'x' })).toBe(true);
    const [sql, params] = vi.mocked(db.query).mock.calls[0];
    expect(sql).toMatch(/signup:source/);
    expect(params).toEqual([7, 'flyer', 'print', 'x', null]);
  });
  it('ohne gültige Daten keine Abfrage', async () => {
    expect(await saveSignupSource(7, undefined)).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });
  it('ein DB-Fehler lässt die Registrierung nicht scheitern', async () => {
    vi.mocked(db.query).mockImplementation(async () => { throw new Error('column does not exist'); });
    expect(await saveSignupSource(7, { source: 'tv' })).toBe(false);
  });
});

describe('getSignupSources', () => {
  const run = async (query) => {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (o) => { res.body = o; return res; };
    await getSignupSources({ query }, res);
    return res;
  };
  it('zählt je Quelle/Kampagne; nur 7/30/90 Tage erlaubt', async () => {
    vi.mocked(db.query).mockResolvedValue({ rows: [{ source: 'flyer', medium: 'print', campaign: 'x', signups: 4 }] });
    const res = await run({ days: '7' });
    expect(res.body).toEqual({ days: 7, rows: [{ source: 'flyer', medium: 'print', campaign: 'x', signups: 4 }] });
    expect(vi.mocked(db.query).mock.calls[0][1]).toEqual([7]);
    await run({ days: '9999' });
    expect(vi.mocked(db.query).mock.calls[1][1]).toEqual([30]);
  });
  it('liefert bei DB-Fehler 500 statt zu crashen', async () => {
    vi.mocked(db.query).mockImplementation(async () => { throw new Error('x'); });
    expect((await run({})).statusCode).toBe(500);
  });
});
