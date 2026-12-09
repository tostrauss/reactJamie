import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.JWT_SECRET = 'test-secret-key';
process.env.NODE_ENV = 'test';

// „Freunde einladen“ nach dem ersten Treffen (B18, Tobi 09.12.2026): wer ihn
// bekommt und das einmalige Schließen. Das SQL wird hier festgenagelt; der
// Postgres-Smoke-Test führt es echt aus.
const statements = [];
let dbQueryImpl;

vi.mock('../../src/config/database.js', () => ({
  default: {
    query: vi.fn(async (text, params) => {
      statements.push({ text, params });
      return dbQueryImpl(text, params);
    }),
  },
}));

const { getMyInviteHint, dismissInviteHint, HINT_WINDOW_DAYS } =
  await import('../../src/controllers/inviteHintController.js');

const makeRes = () => {
  const res = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
};
const ME = 4;

beforeEach(() => {
  statements.length = 0;
  dbQueryImpl = async () => ({ rows: [], rowCount: 0 });
  delete process.env.INVITE_HINT;
});
afterEach(() => { delete process.env.INVITE_HINT; vi.restoreAllMocks(); });

describe('getMyInviteHint', () => {
  it('liefert den Code, wenn ein Treffen kürzlich besucht wurde, niemand eingeladen und nie geschlossen', async () => {
    dbQueryImpl = async () => ({ rows: [{ referral_code: 'JAMIE-AB12CD34' }] });
    const res = makeRes();
    await getMyInviteHint({ userId: ME }, res);
    expect(res.json).toHaveBeenCalledWith([{ referral_code: 'JAMIE-AB12CD34' }]);
    const { text, params } = statements[0];
    expect(params).toEqual([ME]);
    expect(HINT_WINDOW_DAYS).toBe(14);
    expect(text).toContain('COALESCE(rc.used_count, 0) = 0');
    expect(text).toContain('invite_hint_dismissals');
    expect(text).toContain('g.did_not_take_place IS NOT TRUE');
    expect(text).toContain('g.is_recurring_weekly IS NOT TRUE');
    expect(text).toContain("(NOW() AT TIME ZONE 'Europe/Vienna')::date - 14");
  });

  it('nichts fällig → []', async () => {
    const res = makeRes();
    await getMyInviteHint({ userId: ME }, res);
    expect(res.json).toHaveBeenCalledWith([]);
  });

  it('Notschalter INVITE_HINT=false: keine Abfrage, []', async () => {
    process.env.INVITE_HINT = 'false';
    const res = makeRes();
    await getMyInviteHint({ userId: ME }, res);
    expect(res.json).toHaveBeenCalledWith([]);
    expect(statements).toHaveLength(0);
  });

  it('Fehler (auch fehlende Tabelle) → nie 5xx, sondern 200 []', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dbQueryImpl = async () => { throw Object.assign(new Error('boom'), { code: '42P01' }); };
    const res = makeRes();
    await getMyInviteHint({ userId: ME }, res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith([]);
  });
});

describe('dismissInviteHint', () => {
  it('schreibt die Zeile idempotent und antwortet success', async () => {
    const res = makeRes();
    await dismissInviteHint({ userId: ME }, res);
    expect(statements[0].text).toContain('INSERT INTO invite_hint_dismissals');
    expect(statements[0].text).toContain('ON CONFLICT DO NOTHING');
    expect(statements[0].params).toEqual([ME]);
    expect(res.json).toHaveBeenCalledWith({ success: true });
  });

  it('fehlende Tabelle → 503 mit code', async () => {
    dbQueryImpl = async () => { throw Object.assign(new Error('x'), { code: '42P01' }); };
    const res = makeRes();
    await dismissInviteHint({ userId: ME }, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json.mock.calls[0][0].code).toBe('INVITE_HINT_UNAVAILABLE');
  });
});
