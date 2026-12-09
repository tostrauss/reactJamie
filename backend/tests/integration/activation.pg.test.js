import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// B09 (Tobi, 09.12.2026): die Trichter-SQL gegen echtes Postgres — GROUPING SETS,
// Median, D7-Fenster. Läuft nur mit SMOKE_DATABASE_URL (wie write-endpoints.pg.test.js).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SMOKE_URL = process.env.SMOKE_DATABASE_URL;
if (SMOKE_URL) {
  process.env.DATABASE_URL = SMOKE_URL;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET ||= 'smoke-test-secret';
}
const suite = SMOKE_URL ? describe : describe.skip;

suite('Aktivierungs-Rollup gegen Postgres (B09)', () => {
  let db, runActivationRollup;
  beforeAll(async () => {
    db = (await import('../../src/config/database.js')).default;
    const { runStartupMigrations } = await import('../../src/config/migrations.js');
    await db.query(fs.readFileSync(path.join(__dirname, '../../src/config/schema.sql'), 'utf8'));
    await runStartupMigrations();
    ({ runActivationRollup } = await import('../../src/jobs/activationRollup.js'));
  }, 120000);
  afterAll(async () => { await db?.pool?.end?.(); });

  it('zählt Schritte je Quelle und gesamt; D7 nur für reife Nutzer', async () => {
    const mk = async (email, source, daysAgo, avatar) => (await db.query(
      `INSERT INTO users (email, name, date_of_birth, gender, avatar_url, onboarding_completed, auth_provider, signup_source, created_at)
       VALUES ($1,'T','1995-03-03','female',$2,TRUE,'email',$3, NOW() - ($4 || ' days')::interval) RETURNING id`,
      [email, avatar, source, String(daysAgo)])).rows[0].id;
    const owner = await mk('own@x.com', null, 40, null);
    const a = await mk('a@x.com', 'instagram', 20, 'https://x/a.webp'); // reif (> 14 Tage)
    await mk('b@x.com', 'instagram', 20, null);
    const c = await mk('c@x.com', null, 1, null);                       // unbekannt, nicht reif
    const g = (await db.query(`INSERT INTO groups (name, type, owner_id, category, location, max_members)
      VALUES ('G','group',$1,'Sport','Wien',10) RETURNING id`, [owner])).rows[0].id;
    await db.query(`INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES
      ($1,$2,'member', NOW() - INTERVAL '19 days 20 hours'), ($1,$3,'owner', NOW())`, [g, a, c]);
    await db.query(`INSERT INTO messages (group_id, user_id, content, created_at) VALUES ($1,$2,'hi', NOW() - INTERVAL '19 days')`, [g, a]);
    // a ist an Tag 8 nach Registrierung wieder aktiv (Nachricht), b nie
    await db.query(`INSERT INTO messages (group_id, user_id, content, created_at) VALUES ($1,$2,'again', NOW() - INTERVAL '12 days')`, [g, a]);

    await runActivationRollup();
    const { rows } = await db.query(`SELECT * FROM activation_cohorts WHERE source IN ('instagram','*') ORDER BY source`);
    const ig = rows.filter((r) => r.source === 'instagram').reduce((n, r) => n + r.signups, 0);
    expect(ig).toBe(2);
    const row = rows.find((r) => r.source === 'instagram');
    expect(row).toMatchObject({ onboarded: 2, photo: 1, joined: 1, messaged: 1, attended: 0, d7_eligible: 2, d7: 1 });
    expect(Number(row.median_h_joined)).toBeGreaterThan(0);
    const all = rows.filter((r) => r.source === '*').reduce((n, r) => n + r.signups, 0);
    expect(all).toBeGreaterThanOrEqual(3);
    // Nicht reifer Nutzer c zählt nicht in d7_eligible
    const unk = (await db.query(`SELECT SUM(d7_eligible)::int n FROM activation_cohorts WHERE source='unbekannt'`)).rows[0].n;
    expect(unk).toBe(1); // nur owner (40 Tage)
    // Idempotent: zweiter Lauf ändert die Zeilenzahl nicht
    const n1 = (await db.query(`SELECT COUNT(*)::int n FROM activation_cohorts`)).rows[0].n;
    await runActivationRollup();
    expect((await db.query(`SELECT COUNT(*)::int n FROM activation_cohorts`)).rows[0].n).toBe(n1);
  }, 60000);
});
