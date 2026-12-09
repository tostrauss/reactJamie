import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
vi.mock('../../src/config/database.js', () => ({ default: { query } }));

const { runActivationRollup, activationBackfillIfEmpty, mondayOf, WEEKS } =
  await import('../../src/jobs/activationRollup.js');

const stepRow = (src, o = {}) => ({
  wk: '2026-11-30', src, signups: 10, onboarded: 8, photo: 6, joined: 4, messaged: 3, attended: 1,
  median_h_joined: '2.5', median_h_messaged: '9.0', median_h_attended: null, ...o,
});

describe('Aktivierungs-Rollup (B09)', () => {
  beforeEach(() => { query.mockReset(); });

  it('mondayOf: Montag der UTC-Woche', () => {
    expect(mondayOf('2026-12-09')).toBe('2026-12-07'); // Mittwoch
    expect(mondayOf('2026-12-07')).toBe('2026-12-07'); // Montag
    expect(mondayOf('2026-12-13')).toBe('2026-12-07'); // Sonntag
  });

  it('schreibt je Woche×Quelle eine Zeile samt D7 und Gesamtzeile "*"', async () => {
    query.mockImplementation(async (sql) => {
      if (sql.includes('GROUPING SETS') && sql.includes('d7_eligible'))
        return { rows: [{ wk: '2026-11-30', src: 'instagram', d7_eligible: 10, d7: 2 }, { wk: '2026-11-30', src: '*', d7_eligible: 10, d7: 2 }] };
      if (sql.includes('GROUPING SETS')) return { rows: [stepRow('instagram'), stepRow('*')] };
      return { rows: [] };
    });
    const r = await runActivationRollup();
    expect(r.written).toBe(2);
    const inserts = query.mock.calls.filter(([s]) => s.includes('INSERT INTO activation_cohorts'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0][1]).toEqual(['2026-11-30', 'instagram', 10, 8, 6, 4, 3, 1, 10, 2, '2.5', '9.0', null]);
    expect(inserts[1][1][1]).toBe('*');
    // idempotent: Upsert statt Insert-only
    expect(inserts[0][0]).toContain('ON CONFLICT (cohort_week, source) DO UPDATE');
  });

  it('Kohorte ohne D7-Zeile bekommt 0/0 statt Abbruch', async () => {
    query.mockImplementation(async (sql) =>
      sql.includes('GROUPING SETS') && !sql.includes('d7_eligible') ? { rows: [stepRow('*')] } : { rows: [] });
    await runActivationRollup();
    const ins = query.mock.calls.find(([s]) => s.includes('INSERT INTO activation_cohorts'));
    expect(ins[1].slice(8, 10)).toEqual([0, 0]);
  });

  it('Schritt-Query nutzt nur zwei Parameter, D7 vier; Fenster = WEEKS Wochen', async () => {
    query.mockResolvedValue({ rows: [] });
    await runActivationRollup();
    const [stepsSql, stepsParams] = query.mock.calls[0];
    const [, d7Params] = query.mock.calls[1];
    expect(stepsSql).not.toContain('$3');
    expect(stepsParams).toHaveLength(2);
    expect(d7Params).toHaveLength(4);
    const days = (new Date(stepsParams[1]) - new Date(stepsParams[0])) / 864e5;
    expect(days).toBeGreaterThanOrEqual(7 * (WEEKS - 1) + 1);
  });

  it('Backfill läuft nur bei leerer Tabelle', async () => {
    query.mockResolvedValueOnce({ rows: [{ n: 5 }] });
    await activationBackfillIfEmpty();
    expect(query).toHaveBeenCalledTimes(1);
    query.mockReset();
    query.mockResolvedValue({ rows: [{ n: 0 }] });
    await activationBackfillIfEmpty();
    expect(query.mock.calls.length).toBeGreaterThan(1);
  });
});
