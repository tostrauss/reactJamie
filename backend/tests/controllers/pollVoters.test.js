import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// „Stimmen ansehen“ (Tobi 30.11.2026): whoever created a poll sees who voted
// how — only on polls created with POLL_VOTERS_VISIBLE on, only the creator,
// only while a member. db.query is routed on the /* poll:… */ tags like in
// poll.test.js; the real-Postgres side (who is named, others) is pinned in
// tests/integration/write-endpoints.pg.test.js.
process.env.JWT_SECRET = 'test-secret-key';
process.env.NODE_ENV = 'test';

const s = {
  ctxCreate: null, createRow: null, createVisibleFails: null, createFails: null,
  ctxVote: null, summary: null, ctxVoters: null, ctxVotersFails: null, voters: null, members: [],
};
const calls = [];

vi.mock('../../src/config/database.js', () => ({
  default: {
    query: vi.fn(async (text, params) => {
      calls.push({ text, params });
      if (text.includes('/* poll:ctx-create */')) return { rows: s.ctxCreate ? [s.ctxCreate] : [] };
      if (text.includes('/* poll:create */')) {
        if (text.includes('voters_visible') && s.createVisibleFails) throw s.createVisibleFails;
        if (s.createFails) throw s.createFails;
        return { rows: s.createRow ? [s.createRow] : [] };
      }
      if (text.includes('/* poll:ctx-vote */')) return { rows: s.ctxVote ? [s.ctxVote] : [] };
      if (text.includes('/* poll:vote */')) return { rows: [{ open: 1 }] };
      if (text.includes('/* poll:summary */')) return { rows: s.summary ? [s.summary] : [] };
      if (text.includes('/* poll:ctx-voters */')) {
        if (s.ctxVotersFails) throw s.ctxVotersFails;
        return { rows: s.ctxVoters ? [s.ctxVoters] : [] };
      }
      if (text.includes('/* poll:voters */')) return { rows: [s.voters] };
      if (text.includes('SELECT user_id, notifications_muted FROM group_members')) return { rows: s.members };
      return { rows: [] };
    }),
    pool: { connect: vi.fn() },
  },
}));
vi.mock('../../src/config/moderation.js', () => ({ checkTextSafety: vi.fn(async () => ({ safe: true })) }));
vi.mock('../../src/controllers/pushController.js', () => ({
  sendPushToUsers: vi.fn(async () => []),
  PUSH_CONVERSATION: Object.freeze({ urgency: 'high', ttl: 86400 }),
}));
vi.mock('../../src/utils/systemMessage.js', async (importOriginal) => ({
  SYSTEM_TEXTS: (await importOriginal()).SYSTEM_TEXTS,
  postSystemMessage: vi.fn(async () => ({ id: 900 })),
}));
vi.mock('../../src/config/sentry.js', () => ({ initSentry: vi.fn(), Sentry: { captureException: vi.fn() } }));
vi.mock('../../src/config/redis.js', () => ({ redisClient: null, redisSubscriber: null }));

const { createPoll, votePoll, getPollVoters } = await import('../../src/controllers/pollController.js');
const { POLL_SQL, readPollVoters } = await import('../../src/utils/polls.js');

const emits = [];
const io = (() => {
  const chain = (room, except = null) => ({
    except: (ex) => chain(room, ex),
    emit: (ev, payload) => { emits.push({ room, except, ev, payload }); },
  });
  return { to: (room) => chain(room), in: () => ({ fetchSockets: async () => [] }) };
})();
const makeRes = () => {
  const res = { headersSent: false };
  res.status = vi.fn((c) => { res.code = c; return res; });
  res.json = vi.fn((b) => { res.body = b; res.headersSent = true; if (res.code == null) res.code = 200; return res; });
  return res;
};
const req = (over) => ({ userId: 7, params: {}, body: {}, headers: {}, app: { get: (k) => (k === 'io' ? io : undefined) }, ...over });
const choiceBody = { kind: 'choice', question: 'Was machen wir?', options: [{ label: 'Bowling' }, { label: 'Kino' }, { label: 'Pizza' }] };

// The creator is user 7. Owner 1, co-manager 2, app admin 3 and member 8 are
// all members of the group too — none of them may see the names.
const CREATOR = 7;
const OTHERS = [['the group owner', 1], ['a co-manager', 2], ['an app admin', 3], ['a plain member', 8]];

let gid = 6000;
beforeEach(() => {
  calls.length = 0;
  emits.length = 0;
  gid += 1; // the push cooldown is module-level: one group per test
  s.ctxCreate = { type: 'group', group_name: 'Yoga', owner_id: 1, chat_only_owner: false, deleted_at: null, member_user_id: CREATOR };
  s.createRow = { id: 501, group_id: gid, user_id: CREATOR, content: '📊 Was machen wir? — Bowling · Kino · Pizza', message_type: 'poll',
    reply_to_id: null, duration_ms: null, media_url: null, created_at: '2026-11-30T10:00:00Z', user_name: 'Anna', avatar_url: null, option_count: 3 };
  s.createVisibleFails = null;
  s.createFails = null;
  s.ctxVote = { group_id: gid, multi: false, closed_at: null, option_count: 3, is_member: true };
  s.summary = null;
  s.ctxVoters = { author_id: CREATOR, voters_visible: true, option_count: 3, is_member: true };
  s.ctxVotersFails = null;
  s.voters = {
    others: 2,
    named: [
      { id: 8, name: 'Ben', avatar_url: '/media/uploads/b.webp', age: '29', choices: [1] },
      { id: CREATOR, name: 'Anna', avatar_url: null, age: 31, choices: [0, 1] },
    ],
  };
  s.members = [{ user_id: 8, notifications_muted: false }];
});
afterEach(() => vi.unstubAllEnvs());

const create = async () => {
  const res = makeRes();
  await createPoll(req({ params: { groupId: String(gid) }, body: choiceBody }), res);
  return res;
};
const createCall = () => calls.find((c) => c.text.includes('/* poll:create */'));
const roomCopy = () => emits.find((e) => e.ev === 'receive_message')?.payload;

describe('createPoll — the switch POLL_VOTERS_VISIBLE', () => {
  // undefined = not set at all (stubEnv deletes it), the default on Railway.
  it.each([[undefined], [''], ['false'], ['TRUE'], ['1'], ['yes']])('%j → off: the plain statement, the poll stays anonymous', async (value) => {
    vi.stubEnv('POLL_VOTERS_VISIBLE', value);
    const res = await create();
    expect(res.code).toBe(201);
    expect(createCall().text).toBe(POLL_SQL.create);
    expect(createCall().text).not.toContain('voters_visible');
    expect(res.body.poll.voters_visible).toBe(false);
    expect(roomCopy().poll.voters_visible).toBe(false);
  });

  it('"true" → the poll is stored visible; creator and room learn it, without a single name', async () => {
    vi.stubEnv('POLL_VOTERS_VISIBLE', 'true');
    const res = await create();
    expect(res.code).toBe(201);
    expect(createCall().text).toBe(POLL_SQL.createVisible);
    expect(POLL_SQL.createVisible).toMatch(/INSERT INTO message_polls \(message_id, kind, question, multi, voters_visible\)\s+SELECT m\.id, \$4::text, \$5::text, \$6::boolean, TRUE FROM m/);
    expect(res.body.poll).toMatchObject({ voters_visible: true, voter_count: 0, my_votes: [] });
    const room = roomCopy();
    expect(room.poll.voters_visible).toBe(true);
    expect(room.poll).not.toHaveProperty('voters');
    // The content line for old iPhones is exactly what it was.
    expect(createCall().params[2]).toBe('📊 Was machen wir? — Bowling · Kino · Pizza');
  });

  it('"true" but the column is missing (boot window): created anonymous instead of failing', async () => {
    vi.stubEnv('POLL_VOTERS_VISIBLE', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    s.createVisibleFails = Object.assign(new Error('column "voters_visible" does not exist'), { code: '42703' });
    const res = await create();
    expect(res.code).toBe(201);
    const creates = calls.filter((c) => c.text.includes('/* poll:create */'));
    expect(creates.map((c) => c.text)).toEqual([POLL_SQL.createVisible, POLL_SQL.create]);
    expect(creates[1].params).toEqual(creates[0].params);
    expect(res.body.poll.voters_visible).toBe(false);
    expect(roomCopy().poll.voters_visible).toBe(false);
  });

  it('"true" and the poll tables are missing: still 503 POLLS_UNAVAILABLE, no second try', async () => {
    vi.stubEnv('POLL_VOTERS_VISIBLE', 'true');
    s.createVisibleFails = Object.assign(new Error('relation "message_polls" does not exist'), { code: '42P01' });
    const res = await create();
    expect(res.code).toBe(503);
    expect(res.body.code).toBe('POLLS_UNAVAILABLE');
    expect(calls.filter((c) => c.text.includes('/* poll:create */'))).toHaveLength(1);
    expect(emits).toHaveLength(0);
  });
});

describe('getPollVoters — GET /api/messages/:groupId/polls/:messageId/voters', () => {
  const voters = async (over = {}) => {
    const res = makeRes();
    await getPollVoters(req({ params: { groupId: String(gid), messageId: '501' }, ...over }), res);
    return res;
  };
  const ranVotersQuery = () => calls.some((c) => c.text.includes('/* poll:voters */'));

  it('400 for a temp or malformed id — no SQL', async () => {
    for (const params of [{ groupId: 'abc', messageId: '501' }, { groupId: String(gid), messageId: 'temp-1' }, { groupId: '0', messageId: '501' }]) {
      const res = await voters({ params });
      expect(res.code).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it('the creator, still a member: every option with its names, oldest first, and ONE others total', async () => {
    const res = await voters();
    expect(res.code).toBe(200);
    expect(res.body).toEqual({
      options: [
        { pos: 0, voters: [{ id: CREATOR, name: 'Anna', avatar_url: null, age: 31 }] },
        { pos: 1, voters: [
          { id: 8, name: 'Ben', avatar_url: '/media/uploads/b.webp', age: 29 },
          { id: CREATOR, name: 'Anna', avatar_url: null, age: 31 },
        ] },
        { pos: 2, voters: [] },
      ],
      others: 2,
    });
    // The group comes from the URL and is part of the lookup; the names are
    // filtered against the CREATOR's blocks.
    expect(calls.find((c) => c.text.includes('/* poll:ctx-voters */')).params).toEqual([501, CREATOR, gid]);
    expect(calls.find((c) => c.text.includes('/* poll:voters */')).params).toEqual([501, CREATOR]);
  });

  it.each(OTHERS)('403 for %s (user %i) — only the creator, no moderator bypass', async (_who, userId) => {
    const res = await voters({ userId });
    expect(res.code).toBe(403);
    expect(res.body).toMatchObject({ error: 'Keine Berechtigung', code: 'POLL_VOTERS_FORBIDDEN' });
    expect(ranVotersQuery()).toBe(false);
  });

  it('the permission lookup does not even read owner, role or admin flags', () => {
    expect(POLL_SQL.ctxVoters).not.toMatch(/owner_id|role|is_admin/);
  });

  it('403 for the creator after leaving the group', async () => {
    s.ctxVoters.is_member = false;
    const res = await voters();
    expect(res.code).toBe(403);
    expect(ranVotersQuery()).toBe(false);
  });

  it('403 for a poll created before the switch (voters_visible FALSE) — for its creator too, for good', async () => {
    s.ctxVoters.voters_visible = false;
    const res = await voters();
    expect(res.code).toBe(403);
    expect(ranVotersQuery()).toBe(false);
  });

  it('403 when the creator account is gone (author_id NULL)', async () => {
    s.ctxVoters.author_id = null;
    expect((await voters()).code).toBe(403);
  });

  it('404 for an unknown, deleted or other-group poll', async () => {
    s.ctxVoters = null;
    const res = await voters();
    expect(res.code).toBe(404);
    expect(ranVotersQuery()).toBe(false);
  });

  it('the lookup only finds live poll rows of live groups', () => {
    expect(POLL_SQL.ctxVoters).toContain('m.group_id = $3::int');
    expect(POLL_SQL.ctxVoters).toContain('m.is_deleted = FALSE');
    expect(POLL_SQL.ctxVoters).toContain("m.message_type = 'poll'");
    expect(POLL_SQL.ctxVoters).toContain('g.deleted_at IS NULL');
  });

  it('503 while the column or tables are missing, 500 otherwise', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    s.ctxVotersFails = Object.assign(new Error('column p.voters_visible does not exist'), { code: '42703' });
    const missing = await voters();
    expect(missing.code).toBe(503);
    expect(missing.body.code).toBe('POLLS_UNAVAILABLE');
    s.ctxVotersFails = new Error('boom');
    expect((await voters()).code).toBe(500);
  });
});

describe('readPollVoters', () => {
  const db = (row) => ({ query: vi.fn(async () => ({ rows: row ? [row] : [] })) });

  it('nobody named: every option is listed with an empty list; others counts the rest', async () => {
    expect(await readPollVoters(db({ others: '3', named: [] }), 5, 7, 2)).toEqual({
      options: [{ pos: 0, voters: [] }, { pos: 1, voters: [] }], others: 3,
    });
  });

  it('never hands out the raw ballot (choices) and keeps the SQL order', async () => {
    const out = await readPollVoters(db({ others: 0, named: [
      { id: '4', name: 'Cem', avatar_url: null, age: null, choices: [0] },
      { id: 2, name: 'Dora', avatar_url: 'x', age: 40, choices: ['0', 1] },
    ] }), 5, 7, 2);
    expect(out.options[0].voters).toEqual([
      { id: 4, name: 'Cem', avatar_url: null, age: null },
      { id: 2, name: 'Dora', avatar_url: 'x', age: 40 },
    ]);
    expect(out.options[1].voters.map((v) => v.id)).toEqual([2]);
    expect(JSON.stringify(out)).not.toContain('choices');
  });

  it('no row at all → no names, others 0', async () => {
    expect(await readPollVoters(db(null), 5, 7, 2)).toEqual({ options: [{ pos: 0, voters: [] }, { pos: 1, voters: [] }], others: 0 });
  });
});

describe('who gets a name (POLL_SQL.voters)', () => {
  it('only current members of the poll group, never frozen accounts, never a block with the creator in either direction', () => {
    expect(POLL_SQL.voters).toContain('FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = v.user_id');
    expect(POLL_SQL.voters).toContain('u.is_active IS DISTINCT FROM FALSE');
    expect(POLL_SQL.voters).toContain("f.status = 'blocked'");
    expect(POLL_SQL.voters).toContain('f.requester_id = $2::int AND f.addressee_id = v.user_id');
    expect(POLL_SQL.voters).toContain('f.requester_id = v.user_id AND f.addressee_id = $2::int');
  });

  it('everybody else is ONE total for the whole poll, never a count per option', () => {
    expect(POLL_SQL.voters).toMatch(/SELECT \(SELECT COUNT\(\*\)::int FROM b WHERE NOT b\.named\) AS others/);
    expect(POLL_SQL.voters).not.toMatch(/message_poll_options/);
  });

  it('oldest ballot first', () => {
    expect(POLL_SQL.voters).toContain('ORDER BY b.created_at, b.user_id');
  });
});

describe('names never travel with the summary', () => {
  it('the summary reads voters_visible without naming the column and selects nothing about users', () => {
    expect(POLL_SQL.summary).toContain("COALESCE((to_jsonb(p) ->> 'voters_visible')::boolean, FALSE) AS voters_visible");
    expect(POLL_SQL.summary).not.toMatch(/p\.voters_visible|users|\.name\b|avatar/);
  });

  it('votePoll: the room copy of poll_update carries the flag — and no names', async () => {
    s.summary = {
      message_id: 501, kind: 'choice', question: 'Was machen wir?', multi: false, voters_visible: true, closed: false, version: 2, voter_count: 1,
      options: [{ pos: 0, label: 'Bowling', date: null, time: null, votes: 1 }, { pos: 1, label: 'Kino', date: null, time: null, votes: 0 }],
      my_votes: [0],
    };
    const res = makeRes();
    await votePoll(req({ userId: 8, params: { messageId: '501' }, body: { choices: [0] } }), res);
    expect(res.body.poll.voters_visible).toBe(true);
    const room = emits.find((e) => e.ev === 'poll_update' && e.room === String(gid));
    expect(room.payload.poll.voters_visible).toBe(true);
    expect(room.payload.poll).not.toHaveProperty('my_votes');
    expect(JSON.stringify(room.payload)).not.toMatch(/"voters"|"name"|avatar/);
  });

  it('a summary row without the flag (column not there yet) reads as anonymous', async () => {
    s.summary = {
      message_id: 501, kind: 'choice', question: 'q', multi: false, closed: false, version: 1, voter_count: 0,
      options: [{ pos: 0, label: 'A', votes: 0 }, { pos: 1, label: 'B', votes: 0 }], my_votes: null,
    };
    const res = makeRes();
    await votePoll(req({ userId: 8, params: { messageId: '501' }, body: { choices: [0] } }), res);
    expect(res.body.poll.voters_visible).toBe(false);
  });
});
