import { describe, it, expect } from 'vitest';
import { parsePlan } from '../../src/utils/planStatus.js';

// „To-do bis 10.000“ on the admin dashboard reads offen.md (Tobi 09.12.2026:
// „nur to-do“, „mit Haken wenn erledigt, aber am neuen Tag nur noch offene
// To-dos“). The parser must take the row shapes offen.md actually uses.
const MD = `# Offen

| ID | Was | Warum | Beleg | Aufwand |
|---|---|---|---|---|
| [B99](x.md) | Not in a P-section | … | … | S |

## P0 — Fundament

| ID | Was | Warum für 10.000 | Beleg | Aufwand |
|---|---|---|---|---|
| [B01](bausessions/B01-ci-gruen.md) | CI wieder grün: Frontend-Lint scheitert an \`frontend/shot/run.cjs\` | Solange … | ✅ CI | S |
| ~~B02~~ | ~~\`npm audit\`: Backend 12 high~~ ([PR 40](https://github.com/o/r/pull/40), 09.12.2026) | DoS | ✅ | M |

## P1 — Wachstumsschleife (größter Hebel)

| ID | Was | Warum | Beleg | Aufwand |
|---|---|---|---|---|
| ~~[B04](bausessions/B04.md)~~ | ~~Geteilter Link führt auf **/login**~~ (PR #41) | … | ✅ | M |
| [B05](bausessions/B05-link-vorschau.md) | Link-Vorschau kaputt: \`og-image.png\` fehlt <!-- quelle: research-wachstum --> | … | ✅ | M |

## Für Tobi ohne Bausession (Betrieb, Konten)

| [B98](x.md) | After the plan | … |
`;

describe('parsePlan — offen.md → dashboard rows', () => {
  const plan = parsePlan(MD);

  it('reads only rows under a „## P… — …“ heading, in file order, with prio and section', () => {
    expect(plan.items.map((i) => i.id)).toEqual(['B01', 'B02', 'B04', 'B05']);
    expect(plan.items[0]).toMatchObject({ prio: 'P0', section: 'Fundament' });
    expect(plan.items[3]).toMatchObject({ prio: 'P1', section: 'Wachstumsschleife (größter Hebel)' });
    expect(plan.total).toBe(4);
  });

  it('short title = the part before the colon, without markdown', () => {
    expect(plan.items[0].title).toBe('CI wieder grün');
    expect(plan.items[1].title).toBe('npm audit');
    expect(plan.items[2].title).toBe('Geteilter Link führt auf /login');
  });

  it('struck-through rows are done, with PR number and the finishing date as ISO', () => {
    expect(plan.items[0]).toMatchObject({ done: false, doneOn: null, pr: null });
    expect(plan.items[1]).toMatchObject({ done: true, doneOn: '2026-12-09', pr: 40 });
    expect(plan.items[2]).toMatchObject({ done: true, doneOn: null, pr: 41 });
    expect(plan.done).toBe(2);
  });

  it('Herkunft: the research marker names the agent and stays out of the title; no marker → gehirn', () => {
    expect(plan.items[3]).toMatchObject({ source: 'research-wachstum', title: 'Link-Vorschau kaputt' });
    expect(plan.items[0].source).toBe('gehirn');
  });

  it('empty or missing input → empty plan, no throw', () => {
    expect(parsePlan('')).toEqual({ items: [], total: 0, done: 0 });
    expect(parsePlan(undefined)).toEqual({ items: [], total: 0, done: 0 });
  });
});
