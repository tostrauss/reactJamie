import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import fs from 'node:fs';
import path from 'node:path';
import { AuthContext } from '../context/AuthContext';
import { CATEGORY_HIERARCHY } from '../utils/categories';

// The Entdecken tab after the Community/Club split (Tina, 22.10.2026).
// What this pins down: the tab keeps its URL value, each segment asks the
// server for its own club_type, the community search is server-side and only
// fires from 2 characters, a community card offers no way to join, and the
// deals block sits above the club list.
const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig()),
  useNavigate: () => navigate,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, opts) => {
      if (!opts) return key;
      if ('count' in opts) return `${key}(${opts.count})`;
      if ('query' in opts) return `${key}(${opts.query})`;
      if ('category' in opts) return `${key}(${opts.category})`;
      return key;
    },
    i18n: { language: 'de', resolvedLanguage: 'de' },
  }),
}));

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));
vi.mock('../hooks/useOnPullRefresh', () => ({ default: () => {} }));
vi.mock('../components/MapView', () => ({ MapView: () => null, default: () => null }));
vi.mock('../components/MapErrorBoundary', () => ({ MapErrorBoundary: ({ children }) => children }));
vi.mock('../components/NotificationBell', () => ({ NotificationBell: () => null }));
vi.mock('../components/JamieWordmark', () => ({ JamieWordmark: () => null }));
vi.mock('../components/AvatarGateModal', () => ({ default: () => null }));

vi.mock('../utils/api', () => {
  const get = vi.fn(async () => ({ data: [] }));
  return {
    default: { get },
    groups: {
      getFavorites: vi.fn(async () => ({ data: [] })),
      getJoined: vi.fn(async () => ({ data: [] })),
      toggleFavorite: vi.fn(), join: vi.fn(), joinWaitlist: vi.fn(), leaveWaitlist: vi.fn(),
    },
    clubs: {
      getAll: vi.fn(async () => ({ data: [] })),
      getJoined: vi.fn(async () => ({ data: [] })),
      getFavorites: vi.fn(async () => ({ data: [] })),
      toggleFavorite: vi.fn(), join: vi.fn(),
    },
    deals: { getAll: vi.fn(async () => ({ data: [] })) },
    notifications: { getUnreadCount: vi.fn(async () => ({ data: { count: 0 } })) },
  };
});

const { clubs, deals } = await import('../utils/api');
const { Home } = await import('../pages/Home');
const { resetMyClubsCache } = await import('../utils/myClubsCache');

const community = (id, name, extra = {}) => ({
  id, name, type: 'club', club_type: 'community', members_count: 12,
  category: 'Laufen', categories: ['Laufen'], image_url: null, is_private: false, ...extra,
});
// As GET /clubs sends them (SELECT g.*): approval_status and is_active come along.
const official = (id, name, extra = {}) => ({
  id, name, type: 'club', club_type: 'official', approval_status: 'approved', is_active: true, members_count: 400,
  category: 'Bar', category_label: 'Bar · Nightlife', image_url: null, ...extra,
});
const deal = (id) => ({
  id, name: 'Café Concerto', category: 'Bar', deal_label: '-20%',
  description: '20% auf alle Cocktails', address: '1010 Wien', photos: [],
});

// A finished profile, so Home renders the feed instead of a profile banner.
const USER = {
  id: 7, name: 'Tina', date_of_birth: '1994-05-12',
  onboarding_completed: true, avatar_url: '/media/uploads/a.webp',
};

const renderHome = (search = '?tab=clubs') => render(
  <AuthContext.Provider value={{ user: USER }}>
    <MemoryRouter initialEntries={[`/home${search}`]}>
      <Home />
    </MemoryRouter>
  </AuthContext.Provider>,
);

// The club_type each GET /clubs call asked for.
const requestedTypes = () => vi.mocked(clubs.getAll).mock.calls.map((c) => c[0]?.club_type);

beforeEach(() => {
  cleanup();
  resetMyClubsCache();
  navigate.mockReset();
  vi.mocked(clubs.getAll).mockReset().mockResolvedValue({ data: [] });
  vi.mocked(clubs.getJoined).mockReset().mockResolvedValue({ data: [] });
  vi.mocked(clubs.getFavorites).mockReset().mockResolvedValue({ data: [] });
  vi.mocked(deals.getAll).mockReset().mockResolvedValue({ data: [] });
});

describe('Entdecken — segments', () => {
  it('defaults to the Communities segment and asks the server for it', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [community(1, 'Laufclub Prater')] });
    const { findByText } = renderHome();
    await findByText('Laufclub Prater');
    expect(requestedTypes()).toEqual(['community']);
  });

  it('switching to Clubs refetches with club_type=official', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [] });
    const { findByText } = renderHome();
    const clubsPill = await findByText('home.segments.clubs');
    fireEvent.click(clubsPill);
    await waitFor(() => expect(requestedTypes()).toContain('official'));
  });

  // A community and an official club must never show up in the same list, even
  // if the server ever answered with both.
  it('never shows an official club in the Communities segment', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({
      data: [community(1, 'Laufclub Prater'), official(2, 'Café Concerto')],
    });
    const { findByText, queryByText } = renderHome();
    await findByText('Laufclub Prater');
    expect(queryByText('Café Concerto')).toBeNull();
  });

  // A club row with no club_type (old row, un-migrated database) reads as a
  // community — the same contract the server applies.
  it('treats a club without club_type as a community', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [community(3, 'Altclub', { club_type: null })] });
    const { findByText } = renderHome();
    expect(await findByText('Altclub')).toBeTruthy();
  });

  // Hyphens become U+2011 so "Bar-Hopping" cannot wrap onto two lines — the
  // same treatment GroupCard gives group titles.
  it('keeps a hyphenated name on one line', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [community(4, 'Bar-Hopping')] });
    const { container, findByText } = renderHome();
    await findByText('home.communityHero.title');
    await waitFor(() => expect(container.querySelector('.community-card-title')).toBeTruthy());
    expect(container.querySelector('.community-card-title').textContent).toBe('Bar‑Hopping');
  });

  it('shows the hero of the segment on screen', async () => {
    const { findByText } = renderHome();
    expect(await findByText('home.communityHero.title')).toBeTruthy();
    fireEvent.click(await findByText('home.segments.clubs'));
    expect(await findByText('home.clubsHero.title')).toBeTruthy();
  });

  // Test video 30.11.2026: back from a community, the tab first drew „Finde
  // deine Community!“ and „Meine Communities“ then pushed it down. The rail of
  // the last visit stands at once, above the hero, while the lists reload.
  it('a return shows „Meine Communities“ at once — before the server has answered', async () => {
    vi.mocked(clubs.getJoined).mockResolvedValue({ data: [community(7, 'Laufclub Prater')] });
    const first = renderHome();
    await first.findByText('home.sections.myCommunities');
    first.unmount();

    vi.mocked(clubs.getJoined).mockImplementation(() => new Promise(() => {}));
    vi.mocked(clubs.getAll).mockImplementation(() => new Promise(() => {}));
    const { container, getByText } = renderHome();
    const rail = getByText('home.sections.myCommunities');
    expect(container.querySelector('.my-club-card')).toBeTruthy();
    // …above the hero, where it will stay.
    expect(rail.compareDocumentPosition(getByText('home.communityHero.title')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('…not for another account', async () => {
    vi.mocked(clubs.getJoined).mockResolvedValue({ data: [community(7, 'Laufclub Prater')] });
    const first = renderHome();
    await first.findByText('home.sections.myCommunities');
    first.unmount();
    vi.mocked(clubs.getJoined).mockImplementation(() => new Promise(() => {}));
    const other = render(
      <AuthContext.Provider value={{ user: { ...USER, id: 8 } }}>
        <MemoryRouter initialEntries={['/home?tab=clubs']}><Home /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(other.queryByText('home.sections.myCommunities')).toBeNull();
  });
});

describe('Entdecken — community search', () => {
  it('does not search on one character', async () => {
    const { findByText, container } = renderHome();
    await findByText('home.communityHero.title');
    const before = vi.mocked(clubs.getAll).mock.calls.length;
    fireEvent.change(container.querySelector('input.clubs-search'), { target: { value: 'L' } });
    await waitFor(() => expect(container.querySelector('.clubs-search-hint')).toBeTruthy());
    expect(vi.mocked(clubs.getAll).mock.calls.length).toBe(before);
  });

  it('forwards the term to the server from two characters on', async () => {
    const { findByText, container } = renderHome();
    await findByText('home.communityHero.title');
    fireEvent.change(container.querySelector('input.clubs-search'), { target: { value: 'Lauf' } });
    await waitFor(
      () => expect(vi.mocked(clubs.getAll).mock.calls.some((c) => c[0]?.search === 'Lauf')).toBe(true),
      { timeout: 2000 },
    );
  });

  it('says so when a search found nothing', async () => {
    const { findByText, container } = renderHome();
    await findByText('home.communityHero.title');
    fireEvent.change(container.querySelector('input.clubs-search'), { target: { value: 'Zzz' } });
    expect(await findByText('home.search.noResults(Zzz)', {}, { timeout: 2000 })).toBeTruthy();
  });

  // The Clubs segment has no search box at all (Tina).
  it('has no search box in the Clubs segment', async () => {
    const { findByText, container } = renderHome();
    fireEvent.click(await findByText('home.segments.clubs'));
    await findByText('home.clubsHero.title');
    expect(container.querySelector('input.clubs-search')).toBeNull();
  });
});

describe('Entdecken — cards and rows', () => {
  it('a community card offers no way to join, only to open', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [community(1, 'Laufclub Prater')] });
    const { findByText, container } = renderHome();
    await findByText('Laufclub Prater');
    const card = container.querySelector('.community-card');
    expect(card).toBeTruthy();
    // No nested button at all: no plus tile, no "Beitreten".
    expect(card.querySelector('button')).toBeNull();
    fireEvent.click(card);
    expect(navigate).toHaveBeenCalledWith('/club/1');
  });

  it('a community card shows category, title and member count', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [community(1, 'Laufclub Prater')] });
    const { findByText, container } = renderHome();
    await findByText('Laufclub Prater');
    // Exactly the text — no category emoji in front of it (Tobi 30.11.2026).
    expect(container.querySelector('.community-card-category').textContent).toBe('Laufen');
    expect(await findByText('home.clubRow.members(12)')).toBeTruthy();
  });

  // Tina 17.11.2026: „Ich finde die Clubs sind leider zu klein. Lass sie uns
  // doch auch so machen wie die Community!“ — a club is a card now, in the
  // communities' own grid, no longer a small row.
  it('a club is a card like a community: its own category line in the bubble, title and member count', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({
      data: [official(2, 'Café Concerto', { upcoming_events_count: 3 })],
    });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Café Concerto');
    const card = container.querySelector('.clubs-grid .group-card.community-card.club-card');
    expect(card).toBeTruthy();
    expect(container.querySelector('.club-row')).toBeNull();
    expect(card.querySelector('.community-card-category').textContent).toBe('Bar · Nightlife');
    expect(await findByText('home.clubRow.members(400)')).toBeTruthy();
    // The „N anstehende Events“ line of the old row is gone.
    expect(card.textContent).not.toContain('upcomingEvents');
  });

  it('the ✓ beside the name is for paying partners only — an official club that does not pay has none', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [
      official(2, 'Café Concerto', { is_paid_partner: true }),
      official(3, 'Liberi Live', { is_paid_partner: false }),
      official(4, 'Mr. Cashhunt'),                    // an older server: no field at all
    ] });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Café Concerto');
    const cards = [...container.querySelectorAll('.club-card')];
    expect(cards.map((c) => !!c.querySelector('.club-card-verified'))).toEqual([true, false, false]);
    expect(cards[0].querySelector('.club-card-verified').getAttribute('aria-label')).toBe('profile.clubs.partnerAria');
  });

  it('the card and its button „Events entdecken“ both open the club — once each', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [official(2, 'Café Concerto')] });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Café Concerto');
    const cta = container.querySelector('.club-card-cta');
    expect(cta.textContent).toBe('home.clubEventsDiscover');
    fireEvent.click(cta);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/club/2');
    navigate.mockReset();
    fireEvent.click(container.querySelector('.club-card'));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/club/2');
  });

  // Test video 30.11.2026: the hero and every card both said „Events
  // entdecken“ — they looked like the same target. The hero says „Alle Events
  // entdecken“ now; Tina's card button keeps its words (Tobi, variant D).
  it('the hero CTA „Alle Events entdecken“ opens the global event discovery', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [official(2, 'Café Concerto')] });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Café Concerto');
    const hero = container.querySelector('.club-events-cta');
    expect(hero.textContent).toBe('home.clubEventsDiscoverAll');
    expect(container.querySelector('.club-card-cta').textContent).toBe('home.clubEventsDiscover');
    fireEvent.click(hero);
    expect(navigate).toHaveBeenCalledWith('/events');
  });
});

describe('Entdecken — deals', () => {
  it('renders deal rows above the club list in the Clubs segment', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [official(2, 'Laufclub Wien')] });
    vi.mocked(deals.getAll).mockResolvedValue({ data: [deal(9)] });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Laufclub Wien');
    const dealRows = container.querySelector('.deal-rows');
    const clubCards = container.querySelector('.clubs-grid');
    expect(dealRows).toBeTruthy();
    expect(clubCards).toBeTruthy();
    // "above" as the DOM sees it, not as CSS might reorder it.
    expect(dealRows.compareDocumentPosition(clubCards) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a deal row keeps the /deal/:id deep link', async () => {
    vi.mocked(deals.getAll).mockResolvedValue({ data: [deal(9)] });
    const { container, findByText } = renderHome('?tab=clubs&seg=clubs');
    await findByText('home.clubsHero.title');
    await waitFor(() => expect(container.querySelector('.deal-row')).toBeTruthy());
    fireEvent.click(container.querySelector('.deal-row'));
    expect(navigate).toHaveBeenCalledWith('/deal/9');
  });

  it('the Communities segment stays free of deals', async () => {
    vi.mocked(deals.getAll).mockResolvedValue({ data: [deal(9)] });
    const { findByText, container } = renderHome();
    await findByText('home.communityHero.title');
    expect(container.querySelector('.deal-row')).toBeNull();
  });
});

// D-1 (Tina 17.11.2026): a club's deal an admin released into the Gruppen
// feed for its event's day carries feed_event_id. It belongs to that feed —
// the row above the Clubs list is for the deals that stand on their own.
describe('Entdecken — a club deal released into the Gruppen feed', () => {
  it('stays out of the Clubs segment; JAMIE\'s own deal is still there', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [official(2, 'Laufclub Wien')] });
    vi.mocked(deals.getAll).mockResolvedValue({ data: [{ ...deal(7), feed_event_id: 50 }, deal(9)] });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Laufclub Wien');
    await waitFor(() => expect(container.querySelectorAll('.deal-row')).toHaveLength(1));
    fireEvent.click(container.querySelector('.deal-row'));
    expect(navigate).toHaveBeenCalledWith('/deal/9');
  });

  it('only released club deals: no deal rows at all above the Clubs list', async () => {
    vi.mocked(clubs.getAll).mockResolvedValue({ data: [official(2, 'Laufclub Wien')] });
    vi.mocked(deals.getAll).mockResolvedValue({ data: [{ ...deal(7), feed_event_id: 50 }] });
    const { findByText, container } = renderHome('?tab=clubs&seg=clubs');
    await findByText('Laufclub Wien');
    expect(container.querySelector('.deal-rows')).toBeNull();
  });
});

// Tobi's test video, 30.11.2026: no category emoji in the filters either. The
// symbols stay in utils/categories.js — the map pins and memory placeholders
// still use them.
describe('Filter sheet — categories without emoji', () => {
  it('lists the categories as plain text', async () => {
    const { findByRole, container } = renderHome('?tab=gruppen');
    fireEvent.click(await findByRole('button', { name: 'home.search.filterAria' }));
    const section = [...container.querySelectorAll('.filter-section')]
      .find((s) => s.querySelector('.filter-section-title')?.textContent === 'home.filter.categories');
    expect([...section.querySelectorAll('.filter-pill')].map((p) => p.textContent))
      .toEqual(CATEGORY_HIERARCHY.map((c) => c.label));
  });
});

// Test video 30.11.2026: the filter row looked like a text field but opened a
// sheet, and whether a filter was on could not be seen.
describe('Filter row — a button with the number of active filters', () => {
  it('a real button; „1 aktiv“ appears once a filter applies, and goes with „Zurücksetzen“', async () => {
    const { findByRole, container, queryByTestId, getByTestId } = renderHome('?tab=gruppen');
    const btn = await findByRole('button', { name: 'home.search.filterAria' });
    expect(btn.tagName).toBe('BUTTON');
    expect(btn).toHaveAttribute('aria-haspopup', 'dialog');
    expect(queryByTestId('filter-active-count')).toBeNull();

    fireEvent.click(btn);
    fireEvent.click([...container.querySelectorAll('.filter-pill')].find((p) => p.textContent === CATEGORY_HIERARCHY[0].label));
    fireEvent.click(container.querySelector('.filter-apply-btn'));
    expect(getByTestId('filter-active-count').textContent).toBe('home.filter.activeCount(1)');
    const active = container.querySelector('.home-filter-btn');
    expect(active).toHaveClass('has-active');
    expect(active).toHaveAttribute('aria-label', 'home.search.filterAria – home.filter.activeCount(1)');

    fireEvent.click(active);
    fireEvent.click(container.querySelector('.filter-reset-btn'));
    expect(queryByTestId('filter-active-count')).toBeNull();
  });
});

// jsdom loads no stylesheet, so the spacing is pinned on the file (pattern of
// ClubCard.test.jsx).
describe('home.css — Community tab', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../styles/home.css'), 'utf8');
  const block = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm'));
    return m ? m[1] : null;
  };

  // Tobi 30.11.2026: the box sat ~3px under the coral tab line. The gap sits
  // on the box itself — the tab row is shared with the Gruppen tab and ChatList.
  it('the Communities/Clubs box keeps 14px to the tab line', () => {
    expect(block('.community-seg')).toMatch(/margin:\s*14px 0 18px/);
  });
});

// Test video 30.11.2026: in „Meine Communities“ / „Meine Clubs“ a logo was
// pulled across the frame and names broke off after one line. The rail wears
// the club picture of every other place (GroupAvatar: shimmer, logos whole,
// the club symbol instead of a coral letter); names get two lines (CSS).
describe('Meine Communities — the rail\'s pictures and names', () => {
  it('the club symbol without a picture — no letter; the picture via the shared building block', async () => {
    vi.mocked(clubs.getJoined).mockResolvedValue({ data: [
      community(7, 'LIBERI LIVE & FRIENDS', { image_url: null }),
      community(8, 'Mr. Cashunt', { image_url: '/media/uploads/cash.webp' }),
    ] });
    const { findByText, container } = renderHome('?tab=clubs');
    await findByText('home.sections.myCommunities');
    const frames = [...container.querySelectorAll('.my-club-image .ga')];
    expect(frames.map((f) => f.dataset.stage)).toEqual(['symbol', 'image']);
    expect(container.querySelector('.my-club-placeholder')).toBeNull();
    expect(container.querySelector('.my-club-image img').getAttribute('src')).toBe('/media/uploads/cash.webp?size=chat');
  });

  it('home.css: two lines for a name, room for both on every card', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/home.css'), 'utf8');
    const rule = css.match(/\n\.my-club-info h4\s*\{([^}]*)\}/)[1];
    expect(rule).toMatch(/-webkit-line-clamp:\s*2/);
    expect(rule).toMatch(/min-height:\s*2\.5em/);
    expect(rule).not.toMatch(/white-space:\s*nowrap/);
  });
});
