import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.JWT_SECRET = 'test-secret-key';
process.env.NODE_ENV = 'test';

// Einstellungen → Blockierte Nutzer (rebuild 30.11.2026): every row shows
// „Blockiert am 30.11.“ under the name, the newest block comes first, and a
// frozen account is not listed — as in every other people list. db.query is
// mocked here, so these cases pin the SQL's shape; write-endpoints.pg.test.js
// runs the same query against a real Postgres (order, foreign blocks, frozen).

const scenario = { rows: [], fail: null };

vi.mock('../../src/config/database.js', () => ({
  default: {
    query: vi.fn(async () => {
      if (scenario.fail) throw scenario.fail;
      return { rows: scenario.rows };
    }),
    pool: { connect: vi.fn() },
  },
}));
vi.mock('../../src/config/sentry.js', () => ({
  initSentry: vi.fn(),
  Sentry: { captureException: vi.fn() },
}));
vi.mock('../../src/config/redis.js', () => ({ redisClient: null, redisSubscriber: null }));
vi.mock('../../src/controllers/pushController.js', () => ({ sendPushToUser: vi.fn() }));

const { getBlockedUsers } = await import('../../src/controllers/friendshipController.js');
const { default: db } = await import('../../src/config/database.js');

const makeRes = () => {
  const res = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
};

// The one query, whitespace folded so the checks don't hang on line breaks.
const run = async (userId = 5) => {
  const res = makeRes();
  await getBlockedUsers({ userId, params: {}, body: {} }, res);
  const [text, params] = db.query.mock.calls[0];
  return { res, sql: text.replace(/\s+/g, ' '), params };
};

beforeEach(() => {
  scenario.rows = [];
  scenario.fail = null;
  db.query.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('getBlockedUsers', () => {
  it('selects what a row shows — blocked_at is the moment of the block (updated_at)', async () => {
    const { sql } = await run();
    expect(sql).toContain('f.id as friendship_id');
    expect(sql).toContain('u.id, u.name, u.avatar_url');
    expect(sql).toContain('::int AS age');
    expect(sql).toContain('f.updated_at AS blocked_at');
    expect(sql).not.toContain('f.created_at AS blocked_at');
  });

  it('lists only the caller\'s own blocks, never a block somebody placed on them', async () => {
    const { sql, params } = await run(5);
    expect(sql).toContain("f.status = 'blocked' AND f.requester_id = $1");
    expect(sql).toContain('JOIN users u ON u.id = f.addressee_id');
    expect(sql).not.toMatch(/addressee_id = \$1/);
    expect(params).toEqual([5]);
  });

  it('newest block first, the row id breaks ties', async () => {
    const { sql } = await run();
    expect(sql).toMatch(/ORDER BY f\.updated_at DESC, f\.id DESC/);
  });

  it('leaves frozen accounts out (NULL counts as active, like everywhere else)', async () => {
    const { sql } = await run();
    expect(sql).toContain('u.is_active IS DISTINCT FROM FALSE');
  });

  it('answers the rows as a bare array, in the order the database returned them', async () => {
    scenario.rows = [
      { friendship_id: 12, id: 9, name: 'Anna', avatar_url: null, age: 27, blocked_at: '2026-11-29T18:00:00.000Z' },
      { friendship_id: 7, id: 4, name: 'Ben', avatar_url: '/media/uploads/b.webp', age: 31, blocked_at: '2026-10-02T09:30:00.000Z' },
    ];
    const { res } = await run();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(scenario.rows);
  });

  it('a failing query answers 500 with the usual text', async () => {
    scenario.fail = new Error('connection reset');
    const { res } = await run();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Interner Serverfehler' });
  });
});
