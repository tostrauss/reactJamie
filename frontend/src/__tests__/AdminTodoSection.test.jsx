import { describe, it, expect, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// „To-do bis 10.000“ on /admin (Tobi 09.12.2026: „ich möchte auch ein
// Dashboard, wo ich sehen kann, wie alles läuft“ — „nur to-do“ — „mit Haken
// wenn erledigt, aber am neuen Tag nur noch offene To-dos“). Which points are
// visible is the server's call (tests/controllers/adminTodo.test.js); here:
// open = empty box, done today = tick + struck through, top of the dashboard.

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, opts) => (opts ? `${key}(${Object.entries(opts).filter(([k]) => k !== 'defaultValue').map(([k, v]) => `${k}=${v}`).join(',')})` : key),
    i18n: { language: 'de', resolvedLanguage: 'de' },
  }),
}));

vi.mock('../utils/api', () => ({
  admin: {
    getTodo: vi.fn(),
    getStats: vi.fn(), getScreenTime: vi.fn(), getPendingClubs: vi.fn(), getTopClubs: vi.fn(),
    getUsers: vi.fn(), getOnlineUsers: vi.fn(),
  },
}));
vi.mock('../context/AuthContext', async () => ({ AuthContext: (await import('react')).createContext(null) }));
vi.mock('../components/AdminReportsSection', () => ({ AdminReportsSection: () => <div data-testid="reports" /> }));
vi.mock('../components/AdminGrowthSection', () => ({ AdminGrowthSection: () => null }));
vi.mock('../components/AdminDealsSection', () => ({ AdminDealsSection: () => null }));
vi.mock('../components/AdminFeedbackSection', () => ({ AdminFeedbackSection: () => null }));
vi.mock('../components/AdminUserModal', () => ({ AdminUserModal: () => null }));
vi.mock('../components/AdminFeaturedClubsSection', () => ({ AdminFeaturedClubsSection: () => null }));

const { admin } = await import('../utils/api');
const { AdminTodoSection } = await import('../components/AdminTodoSection');
const { AdminDashboard } = await import('../pages/AdminDashboard');

const TODO = {
  items: [
    { id: 'B01', title: 'CI wieder grün', prio: 'P0', section: 'Fundament', done: false, doneOn: null, pr: null, source: 'gehirn' },
    { id: 'B02', title: 'Sicherheitslücken', prio: 'P0', section: 'Fundament', done: true, doneOn: '2026-12-09', pr: 40 },
    { id: 'B04', title: 'Geteilte Links nicht verlieren', prio: 'P1', section: 'Wachstumsschleife', done: false, doneOn: null, pr: null, source: 'research-technik' },
  ],
  open: 2, doneToday: 1, total: 16,
  url: 'https://github.com/tostrauss/reactJamie/blob/main/.claude/gehirn/offen.md',
  fetchedAt: '2026-12-09T09:00:00Z',
};

const row = (container, id) => container.querySelector(`li[data-todo="${id}"]`);


describe('AdminTodoSection', () => {
  it('lists the points in offen.md order with prio and ID; open ones have an empty box', async () => {
    vi.mocked(admin.getTodo).mockResolvedValue({ data: TODO });
    const { container, findByText, getByText } = render(<AdminTodoSection />);
    await findByText('CI wieder grün');
    expect([...container.querySelectorAll('li[data-todo]')].map((li) => li.dataset.todo)).toEqual(['B01', 'B02', 'B04']);
    expect(row(container, 'B01').dataset.done).toBe('false');
    expect(row(container, 'B01').textContent).toContain('P0');
    expect(row(container, 'B01').textContent).not.toContain('✓');
    expect(getByText(/admin\.todo\.openFmt\(open=2\)/)).toBeTruthy();
  });

  it('a point done today: tick, struck through, PR number, „heute erledigt“ count', async () => {
    vi.mocked(admin.getTodo).mockResolvedValue({ data: TODO });
    const { container, findByText, getByText, getByLabelText } = render(<AdminTodoSection />);
    const title = await findByText('Sicherheitslücken');
    expect(row(container, 'B02').dataset.done).toBe('true');
    expect(getByLabelText('admin.todo.done').textContent).toBe('✓');
    expect(title.style.textDecoration).toBe('line-through');
    expect(getByText('admin.todo.prFmt(pr=40)')).toBeTruthy();
    expect(getByText('admin.todo.doneTodayFmt(done=1)')).toBeTruthy();
  });

  it('shows where a point comes from (Gehirn or which research agent)', async () => {
    vi.mocked(admin.getTodo).mockResolvedValue({ data: TODO });
    const { container, findByText } = render(<AdminTodoSection />);
    await findByText('CI wieder grün');
    expect(row(container, 'B01').querySelector('[data-source]').textContent).toMatch(/^admin\.todo\.sources\.gehirn/);
    expect(row(container, 'B04').querySelector('[data-source]').dataset.source).toBe('research-technik');
    expect(row(container, 'B02').querySelector('[data-source]')).toBeNull();
  });

  it('no point left → „Alles erledigt“', async () => {
    vi.mocked(admin.getTodo).mockResolvedValue({ data: { ...TODO, items: [], open: 0, doneToday: 0 } });
    const { findByText } = render(<AdminTodoSection />);
    expect(await findByText('admin.todo.allDone')).toBeTruthy();
  });

  it('GitHub unreachable (503 TODO_UNAVAILABLE) → says so in the card', async () => {
    vi.mocked(admin.getTodo).mockRejectedValue(Object.assign(new Error('503'), { response: { status: 503, data: { code: 'TODO_UNAVAILABLE', error: 'x' } } }));
    const { findByText } = render(<AdminTodoSection />);
    expect(await findByText(/^errors\.TODO_UNAVAILABLE/)).toBeTruthy();
  });

  it('older backend without the route (404) → renders nothing', async () => {
    vi.mocked(admin.getTodo).mockRejectedValue(Object.assign(new Error('404'), { response: { status: 404, data: { error: 'Route not found' } } }));
    const { container } = render(<AdminTodoSection />);
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });
});

describe('AdminDashboard — To-do comes first', () => {
  it('sits right under the title, above the Pro block and the moderation queue', async () => {
    vi.mocked(admin.getTodo).mockResolvedValue({ data: TODO });
    vi.mocked(admin.getStats).mockResolvedValue({ data: { users: {}, groups: {}, deal_redemptions: {}, category_suggestions: [],
      pro: { active: 1, trialing: 0, canceling: 0, by_store: { apple: 1, google: 0, web: 0 }, ever: 1, new_7d: 0, new_30d: 0, team_active: 0, sandbox_active: 0 } } });
    vi.mocked(admin.getScreenTime).mockResolvedValue({ data: [] });
    vi.mocked(admin.getPendingClubs).mockResolvedValue({ data: [] });
    vi.mocked(admin.getTopClubs).mockResolvedValue({ data: [] });
    vi.mocked(admin.getUsers).mockResolvedValue({ data: { users: [], total: 0 } });
    vi.mocked(admin.getOnlineUsers).mockRejectedValue(new Error('404'));
    const { findByText, getByText, getByTestId } = render(<MemoryRouter><AdminDashboard /></MemoryRouter>);
    const todo = await findByText('admin.sections.todo');
    const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(getByText('admin.title'), todo)).toBe(true);
    expect(follows(todo, getByText('admin.sections.pro'))).toBe(true);
    expect(follows(todo, getByTestId('reports'))).toBe(true);
  });
});
