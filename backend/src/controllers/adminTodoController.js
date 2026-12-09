// backend/src/controllers/adminTodoController.js
//
// „To-do bis 10.000“ at the top of /admin (Tobi 09.12.2026: „ich möchte auch
// ein Dashboard, wo ich sehen kann, wie alles läuft“ — „nur to-do“ — „mit
// Haken wenn erledigt, aber am neuen Tag nur noch offene To-dos“). Shows the
// open points of `.claude/gehirn/offen.md` (B01…) with priority and section,
// plus the ones finished TODAY with a tick. offen.md stays the one source of
// truth: a finished point is struck through there with its date (see its
// „Pflege“ section) and leaves the dashboard the next day.
//
// The file is read from GitHub at runtime because the Docker image does not
// contain `.claude/` — and so the list is current without a redeploy. The
// repo is public: the API answers without a token, but only 60 requests per
// hour and IP, so the answer is cached for 10 minutes per instance and
// concurrent loads share one fetch. STATUS_GITHUB_TOKEN (optional, read-only,
// Railway env) lifts the limit.
import { parsePlan } from '../utils/planStatus.js';
import { AppError } from '../middleware/errors.js';

const DEFAULT_REPO = 'tostrauss/reactJamie';
const PLAN_PATH = '.claude/gehirn/offen.md';
const CACHE_MS = 10 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 5000;

let cache = null;      // { at, data }
let inflight = null;   // Promise while a refresh runs

// Tests only.
export const __resetTodoCache = () => { cache = null; inflight = null; };

const repoName = () => {
  const r = (process.env.STATUS_GITHUB_REPO || DEFAULT_REPO).trim();
  return /^[\w.-]+\/[\w.-]+$/.test(r) ? r : DEFAULT_REPO;
};

const loadTodo = async () => {
  const repo = repoName();
  const headers = {
    Accept: 'application/vnd.github.raw',
    'User-Agent': 'jamie-admin-todo',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (process.env.STATUS_GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.STATUS_GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${PLAN_PATH}?ref=main`, {
    headers,
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  const plan = parsePlan(await res.text());
  return {
    items: plan.items.map(({ id, title, prio, section, done, doneOn, pr, source }) => ({ id, title, prio, section, done, doneOn, pr, source })),
    url: `https://github.com/${repo}/blob/main/${PLAN_PATH}`,
    fetchedAt: new Date().toISOString(),
  };
};

// „Neuer Tag“ = Vienna's calendar day, not UTC: at 00:30 in Vienna it is
// already the next day for Tobi.
export const todayInVienna = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// Open points, plus the ones finished today (ticked). Done earlier → gone.
// Runs per request on the cached list, so the cut at midnight is exact.
export const visibleTodos = (items, today) =>
  items.filter((i) => !i.done || i.doneOn === today);

export const getTodo = async (_req, res) => {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    if (!inflight) {
      inflight = loadTodo()
        .then((data) => { cache = { at: Date.now(), data }; return data; })
        .catch((err) => {
          // GitHub down or rate-limited: serve the last good list if there is
          // one, otherwise tell the dashboard plainly. The reason stays in
          // the log (no user data in it).
          console.error('[admin-todo] GitHub fetch failed:', err.message);
          // Keep the old list another 10 minutes, so an outage does not turn
          // every dashboard load into one more request against the limit.
          if (cache) { cache.at = Date.now(); return cache.data; }
          return null;
        })
        .finally(() => { inflight = null; });
    }
    const data = await inflight;
    if (!data) throw new AppError(503, 'To-do-Liste gerade nicht erreichbar', 'TODO_UNAVAILABLE');
  }
  const { items, ...rest } = cache.data;
  const visible = visibleTodos(items, todayInVienna());
  res.json({
    ...rest,
    items: visible,
    open: items.filter((i) => !i.done).length,
    doneToday: visible.filter((i) => i.done).length,
    total: items.length,
  });
};
