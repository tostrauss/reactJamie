// backend/src/utils/planStatus.js
//
// Reads the build plan in `.claude/gehirn/offen.md` (the B01…B16 list of what
// is still missing for 10.000 users) into rows the admin „Lagebild“ can show
// (Tobi 09.12.2026: „ein Dashboard, wo ich sehen kann, wie alles läuft“).
// offen.md stays the ONE source of truth: a finished point is marked there the
// way its „Pflege“ section says — the row struck through and a PR link added —
// and the dashboard follows without a second list to keep in step.
//
// Accepted row shapes (first cell = ID, second cell = „Was“):
//   | [B01](bausessions/B01-ci-gruen.md) | CI wieder grün: … | … |
//   | ~~B01~~ | ~~CI wieder grün: …~~ ([PR 40](https://github.com/o/r/pull/40)) | … |
//   | ~~[B01](bausessions/B01-ci-gruen.md)~~ | … |
// A row counts as done when its ID cell or its „Was“ cell is struck through.
// The date in a done row (TT.MM.JJJJ, e.g. „(PR 40, 09.12.2026)“) is the day
// it was finished: the dashboard keeps it ticked on that day and drops it
// from the next day on (Tobi 09.12.2026: „mit Haken wenn erledigt, aber am
// neuen Tag nur noch offene To-dos“). A done row without a date counts as
// finished long ago.

const SECTION_RE = /^##\s+(P\d)\s*[—–-]\s*(.+?)\s*$/;
const ROW_RE = /^\|\s*(~~)?\s*\[?(B\d{2,3})\]?(?:\([^)]*\))?\s*(~~)?\s*\|\s*(.*?)\s*\|/;
const PR_RE = /\/pull\/(\d+)|\bPR\s*#?(\d+)/i;
// Herkunft (Tobi 09.12.2026: „zwei Research-Agenten“): a research agent ends
// the „Was“ cell with <!-- quelle: research-technik -->. Rows without it come
// from the Gehirn itself (the 09.12. survey or written by hand).
const SOURCE_RE = /<!--\s*quelle:\s*([\w-]+)\s*-->/i;
const DATE_RE = /\b(\d{2})\.(\d{2})\.(\d{4})\b/g;

// Markdown → plain text for a dashboard row: link text instead of links, no
// code ticks, no bold/strike markers.
const plain = (s) => s
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/`([^`]*)`/g, '$1')
  .replace(/\*\*|~~/g, '')
  .replace(/\s+/g, ' ')
  .trim();

// The „Was“ cell often reads „Kurztitel: Erklärung“. The dashboard shows the
// short title; without a colon or dash early on, the first 90 characters.
const shortTitle = (text) => {
  const colon = text.indexOf(':');
  if (colon > 0 && colon <= 70) return text.slice(0, colon).trim();
  // „Geteilter Link … auf /login — nach Registrierung …“: cut at the dash.
  const dash = text.indexOf(' — ');
  if (dash > 0 && dash <= 90) return text.slice(0, dash).trim();
  return text.length > 90 ? `${text.slice(0, 89).trimEnd()}…` : text;
};

export const parsePlan = (markdown) => {
  const items = [];
  const seen = new Set();
  let prio = null;
  let section = null;
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const head = line.match(SECTION_RE);
    if (head) { [, prio, section] = head; continue; }
    // A level-2 heading that is not a P-section ends the plan part
    // („Für Tobi ohne Bausession“, „Erledigt oder hinfällig“, „Pflege“).
    if (/^##\s/.test(line)) { prio = null; section = null; continue; }
    if (!prio) continue;
    const row = line.match(ROW_RE);
    if (!row) continue;
    const [, strikeOpen, id, strikeClose, whatCell] = row;
    if (seen.has(id)) continue;
    seen.add(id);
    const prMatch = line.match(PR_RE);
    const sourceMatch = line.match(SOURCE_RE);
    // A done row reads „~~Titel~~ (PR 40, Datum)“: the title is the struck part.
    const struck = whatCell.trim().match(/^~~(.*?)~~/);
    const text = plain(struck ? struck[1] : whatCell);
    const done = Boolean(strikeOpen || strikeClose || struck);
    // Last date in the row = the day it was finished (only for done rows).
    const dates = done ? [...line.matchAll(DATE_RE)] : [];
    const last = dates[dates.length - 1];
    items.push({
      id,
      title: shortTitle(text),
      prio,
      section,
      done,
      doneOn: last ? `${last[3]}-${last[2]}-${last[1]}` : null,
      pr: prMatch ? Number(prMatch[1] || prMatch[2]) : null,
      source: sourceMatch ? sourceMatch[1].toLowerCase() : 'gehirn',
    });
  }
  return { items, total: items.length, done: items.filter((i) => i.done).length };
};
