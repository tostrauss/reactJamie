import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// GET /api/admin/todo — the „To-do bis 10.000“ card (Tobi 09.12.2026: „mit
// Haken wenn erledigt, aber am neuen Tag nur noch offene To-dos“).
const {
  getTodo, visibleTodos, todayInVienna, __resetTodoCache,
} = await import('../../src/controllers/adminTodoController.js');

const MD = `## P0 — Fundament
| ID | Was | Warum | Beleg | Aufwand |
|---|---|---|---|---|
| [B01](b.md) | CI wieder grün: Lint | … | ✅ | S |
| ~~B02~~ | ~~Sicherheitslücken~~ (PR 40, 09.12.2026) | … | ✅ | M |
| ~~B03~~ | ~~Betrieb prüfen~~ (PR 39, 08.12.2026) | … | ✅ | S |
`;

const run = async () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.body = o; return res; };
  let error = null;
  try { await getTodo({}, res); } catch (e) { error = e; }
  return { res, error };
};

const okFetch = () => vi.fn(async () => ({ ok: true, text: async () => MD }));

beforeEach(() => {
  __resetTodoCache();
  vi.useFakeTimers({ toFake: ['Date'] });
  // 09.12.2026, 10:00 in Vienna
  vi.setSystemTime(new Date('2026-12-09T09:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('visibleTodos / todayInVienna', () => {
  it('keeps open points and those done today, drops those done earlier or undated', () => {
    const items = [
      { id: 'B01', done: false, doneOn: null },
      { id: 'B02', done: true, doneOn: '2026-12-09' },
      { id: 'B03', done: true, doneOn: '2026-12-08' },
      { id: 'B04', done: true, doneOn: null },
    ];
    expect(visibleTodos(items, '2026-12-09').map((i) => i.id)).toEqual(['B01', 'B02']);
  });

  it('the day turns at midnight in Vienna, not UTC', () => {
    expect(todayInVienna(new Date('2026-12-09T22:59:00Z'))).toBe('2026-12-09');
    expect(todayInVienna(new Date('2026-12-09T23:01:00Z'))).toBe('2026-12-10');
  });
});

describe('getTodo', () => {
  it('reads offen.md from main and answers open + today-done points with counts', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { res } = await run();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repos/tostrauss/reactJamie/contents/.claude/gehirn/offen.md?ref=main');
    expect(res.body.items.map((i) => [i.id, i.done])).toEqual([['B01', false], ['B02', true]]);
    expect(res.body).toMatchObject({ open: 1, doneToday: 1, total: 3 });
    expect(res.body.url).toBe('https://github.com/tostrauss/reactJamie/blob/main/.claude/gehirn/offen.md');
  });

  it('next day in Vienna: only open points remain', async () => {
    vi.stubGlobal('fetch', okFetch());
    vi.setSystemTime(new Date('2026-12-09T23:30:00Z'));
    const { res } = await run();
    expect(res.body.items.map((i) => i.id)).toEqual(['B01']);
    expect(res.body.doneToday).toBe(0);
  });

  it('caches for 10 minutes — one GitHub call for repeated loads', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    await run();
    await run();
    vi.setSystemTime(new Date('2026-12-09T09:09:00Z'));
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-09T09:11:00Z'));
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('GitHub down without an earlier list → AppError 503 TODO_UNAVAILABLE', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403 })));
    const { error } = await run();
    expect(error).toMatchObject({ name: 'AppError', status: 503, code: 'TODO_UNAVAILABLE' });
  });

  it('GitHub down after a good load → serves the last good list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', okFetch());
    await run();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('timeout'); }));
    vi.setSystemTime(new Date('2026-12-09T09:20:00Z'));
    const { res, error } = await run();
    expect(error).toBeNull();
    expect(res.body.items.map((i) => i.id)).toEqual(['B01', 'B02']);
  });
});
