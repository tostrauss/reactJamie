import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.JWT_SECRET = 'test-secret-key';
process.env.NODE_ENV = 'test';

// ── Chats without a picture (UI-Paket 30.11.2026, Session C) ──────────────
// A club event without its own picture shows its club's (parent_club_image,
// getUserGroups + getGroupById), and a meetup or event without either shows
// up to four members' faces from GET /api/groups/user/joined/previews
// (getJoinedGroupPreviews). The rules live in SQL — the real-Postgres smoke
// suite runs them against real rows (blocked, frozen, foreign groups). Pinned
// here: the statements' contract, that getUserGroups (the footer bar's
// counter path) gains nothing per row but the one club join, the ?ids=
// parsing, the answer's shape, and the 500.
const scenario = { rows: [], fail: null, failWhen: null };
const queries = [];

vi.mock('../../src/config/database.js', () => ({
  default: {
    query: vi.fn(async (text, params) => {
      queries.push({ text, params });
      if (scenario.fail) throw scenario.fail;
      if (scenario.failWhen && scenario.failWhen(text)) {
        throw Object.assign(new Error('column "system_kind" does not exist'), { code: '42703' });
      }
      return { rows: scenario.rows };
    }),
    pool: { connect: vi.fn() },
  },
}));
vi.mock('../../src/config/sentry.js', () => ({ initSentry: vi.fn(), Sentry: { captureException: vi.fn() } }));
vi.mock('../../src/config/redis.js', () => ({ redisClient: null, redisSubscriber: null }));
vi.mock('../../src/controllers/subscriptionController.js', () => ({ isUserPro: vi.fn(async () => false) }));
// The delivery stamp is a detached side job of getUserGroups — not this test's.
vi.mock('../../src/utils/readReceipts.js', async (importOriginal) => ({
  ...(await importOriginal()),
  stampDelivered: vi.fn(async () => {}),
}));

const { getUserGroups, getGroupById, getJoinedGroupPreviews } =
  await import('../../src/controllers/groupController.js');

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.body = o; return res; };
  return res;
};
const run = async (fn, req) => {
  const res = makeRes();
  await fn({ params: {}, query: {}, body: {}, ...req }, res);
  return res;
};
const only = (marker) => {
  const hits = queries.filter((q) => q.text.includes(marker));
  expect(hits).toHaveLength(1);
  return hits[0];
};
// The club join every surface shares: only a club that still lives lends its
// picture.
const CLUB_JOIN = /LEFT JOIN groups pc ON pc\.id = g\.parent_club_id\s+AND pc\.deleted_at IS NULL AND pc\.is_active = TRUE/;

beforeEach(() => {
  scenario.rows = [];
  scenario.fail = null;
  scenario.failWhen = null;
  queries.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/groups/user/joined (getUserGroups) — the club picture', () => {
  it('one LEFT JOIN on the live club, its picture as parent_club_image, passed through', async () => {
    scenario.rows = [{ id: 451, type: 'event', image_url: null, parent_club_id: 420, parent_club_image: '/media/uploads/club.webp' }];
    const res = await run(getUserGroups, { userId: 7, query: { fresh: '1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body[0].parent_club_image).toBe('/media/uploads/club.webp');
    const { text } = only('FROM group_members gm');
    expect(text).toContain('pc.image_url AS parent_club_image');
    expect(text).toMatch(CLUB_JOIN);
  });

  it('the counter path gains no work per row: no faces, no aggregate, no extra subquery', async () => {
    await run(getUserGroups, { userId: 8, query: { fresh: '1' } });
    const { text } = only('FROM group_members gm');
    expect(text).not.toMatch(/json_agg|avatar_url|member_previews/);
    // The two counters it always had are still its only subqueries.
    expect(text.match(/\(SELECT COUNT\(\*\)::int/g)).toHaveLength(2);
    // Still no LIMIT: every joined chat is listed, the statement ends on its
    // ORDER BY — since 30.11.2026 the later of the last shown message and
    // the caller's joining (see the join/leave tests below).
    expect(text.trim()).toMatch(/ORDER BY GREATEST\(lm\.created_at, gm\.joined_at\) DESC NULLS LAST, gm\.joined_at DESC$/);
  });
});

// Video-Befunde 30.11.2026 (Tobi: Variante B): „Jenny hat die Gruppe
// verlassen 👋“ was the chat list's preview and moved the chat up. The
// preview skips the join/leave lines (messages.system_kind); every other line
// stays. unread_count is untouched — it never counted a system line.
describe('GET /api/groups/user/joined (getUserGroups) — no join/leave lines in the preview', () => {
  it('the last-message lookup skips system_kind join/leave and nothing else; joined_at comes along', async () => {
    await run(getUserGroups, { userId: 7, query: { fresh: '1' } });
    const { text } = only('FROM group_members gm');
    const lateral = text.slice(text.indexOf('LEFT JOIN LATERAL'), text.indexOf(') lm ON TRUE'));
    expect(lateral).toContain(`AND (m.system_kind IS NULL OR m.system_kind NOT IN ('join', 'leave'))`);
    expect(lateral).toContain('AND m.is_deleted = FALSE');
    expect(text).toMatch(/g\.parent_club_id, gm\.joined_at,/);
    // The unread counter is the one it always was.
    expect(text).toContain(`AND m2.message_type IS DISTINCT FROM 'system'`);
    expect(text.slice(text.indexOf('AS unread_count') - 900, text.indexOf('AS unread_count'))).not.toContain('system_kind');
  });

  it('before the migration added the column (42703): the old preview, never a 500', async () => {
    scenario.failWhen = (sql) => sql.includes('system_kind');
    scenario.rows = [{ id: 3, last_message: 'Jenny hat die Gruppe verlassen 👋' }];
    const res = await run(getUserGroups, { userId: 9, query: { fresh: '1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(scenario.rows);
    const tries = queries.filter((q) => q.text.includes('FROM group_members gm'));
    expect(tries).toHaveLength(2);
    expect(tries[0].text).toContain('system_kind');
    expect(tries[1].text).not.toContain('system_kind');
  });

  it('any other failure is still the 500 it was', async () => {
    scenario.fail = Object.assign(new Error('boom'), { code: '57014' });
    const res = await run(getUserGroups, { userId: 9, query: { fresh: '1' } });
    expect(res.statusCode).toBe(500);
  });
});

describe('GET /api/groups/:id (getGroupById) — the chat header', () => {
  it('carries parent_club_image from the same live-club join', async () => {
    scenario.rows = [{ id: 451, type: 'club', image_url: null, parent_club_image: null }];
    const res = await run(getGroupById, { params: { id: '451' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('parent_club_image', null);
    const { text } = only('LEFT JOIN users u ON g.owner_id = u.id');
    expect(text).toContain('pc.image_url AS parent_club_image');
    expect(text).toMatch(CLUB_JOIN);
    // The row stays g.* — every field older bundles read is still there.
    expect(text).toMatch(/SELECT g\.\*/);
  });
});

describe('GET /api/groups/user/joined/previews (getJoinedGroupPreviews)', () => {
  it('one query for the caller\'s OWN memberships — nothing the client could widen', async () => {
    const res = await run(getJoinedGroupPreviews, { userId: 7 });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({});
    const q = only('groups:joined-previews');
    expect(q.params).toEqual([7]);
    expect(q.text).toMatch(/FROM group_members gm\s+JOIN groups g ON g\.id = gm\.group_id/);
    expect(q.text).toMatch(/WHERE gm\.user_id = \$1/);
    expect(q.text).not.toContain('ANY($2');
  });

  it('only the chats that need faces: no picture, no picture of a live club, never a club', async () => {
    await run(getJoinedGroupPreviews, { userId: 7 });
    const { text } = only('groups:joined-previews');
    expect(text).toContain('g.deleted_at IS NULL');
    expect(text).toContain("g.type IS DISTINCT FROM 'club'");
    expect(text).toContain("COALESCE(g.image_url, '') = ''");
    expect(text).toContain("COALESCE(pc.image_url, '') = ''");
    expect(text).toMatch(CLUB_JOIN);
  });

  it('the faces: up to four with a picture, creator first then join order, never blocked or frozen', async () => {
    await run(getJoinedGroupPreviews, { userId: 7 });
    const { text } = only('groups:joined-previews');
    expect(text).toMatch(/LIMIT 4/);
    expect(text).toMatch(/ORDER BY CASE WHEN m\.role = 'owner' THEN 0 ELSE 1 END, m\.joined_at ASC/);
    expect(text).toContain("u.avatar_url IS NOT NULL AND u.avatar_url <> ''");
    expect(text).toContain('u.is_active IS DISTINCT FROM FALSE');
    // Blocked either way: the caller blocked them, or they blocked the caller.
    expect(text).toMatch(/f\.status = 'blocked'/);
    expect(text).toMatch(/f\.requester_id = \$1 OR f\.addressee_id = \$1/);
    expect(text).toContain('u.id NOT IN (SELECT user_id FROM blocked)');
  });

  it('the answer: every candidate group by id — an empty or missing face list is []', async () => {
    scenario.rows = [
      { id: 3, members: [{ id: 1, avatar_url: '/media/uploads/a.webp' }, { id: 2, avatar_url: '/media/uploads/b.webp' }] },
      { id: 5, members: [] },
      { id: 9, members: null },
    ];
    const res = await run(getJoinedGroupPreviews, { userId: 7 });
    expect(res.body).toEqual({
      3: [{ id: 1, avatar_url: '/media/uploads/a.webp' }, { id: 2, avatar_url: '/media/uploads/b.webp' }],
      5: [],
      9: [],
    });
  });

  it('?ids= narrows the caller\'s memberships: whole positive numbers only, each once', async () => {
    await run(getJoinedGroupPreviews, { userId: 7, query: { ids: '3, 5,abc,5,-1,0,2.5,9999999999' } });
    const q = only('groups:joined-previews');
    expect(q.params).toEqual([7, [3, 5]]);
    expect(q.text).toMatch(/WHERE gm\.user_id = \$1/);
    expect(q.text).toContain('AND g.id = ANY($2::int[])');
  });

  it('?ids= with nothing usable answers {} without asking the database', async () => {
    const res = await run(getJoinedGroupPreviews, { userId: 7, query: { ids: 'x,,-4' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({});
    expect(queries.filter((q) => q.text.includes('groups:joined-previews'))).toHaveLength(0);
  });

  it('at most 100 ids are bound', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => i + 1).join(',');
    await run(getJoinedGroupPreviews, { userId: 7, query: { ids } });
    expect(only('groups:joined-previews').params[1]).toHaveLength(100);
  });

  it('a database error is a 500 with a German sentence', async () => {
    scenario.fail = new Error('boom');
    const res = await run(getJoinedGroupPreviews, { userId: 7 });
    expect(res.statusCode).toBe(500);
    expect(res.body.error).toBe('Vorschaubilder konnten nicht geladen werden');
  });
});
