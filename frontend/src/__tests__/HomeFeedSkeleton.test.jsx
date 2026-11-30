import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext } from '../context/AuthContext';

// Test video 30.11.2026: after the start Home stood empty for a second, then
// the cards jumped in. Its skeleton was there all along — in --bg-card on a
// --bg-primary page, i.e. invisible. Now each placeholder is the frame of the
// card that replaces it: a group card's 4:5 box with its 2×2 faces, a
// community's or club's one-column card with a cover. What is pinned here is
// the shape per tab; the colour is CSS (see the before/after screenshots).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key) => key, i18n: { language: 'de', resolvedLanguage: 'de' } }),
}));
vi.mock('../context/ToastContext', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
vi.mock('../hooks/useOnPullRefresh', () => ({ default: () => {} }));
vi.mock('../components/MapView', () => ({ MapView: () => null, default: () => null }));
vi.mock('../components/MapErrorBoundary', () => ({ MapErrorBoundary: ({ children }) => children }));
vi.mock('../components/NotificationBell', () => ({ NotificationBell: () => null }));
vi.mock('../components/JamieWordmark', () => ({ JamieWordmark: () => null }));
vi.mock('../components/AvatarGateModal', () => ({ default: () => null }));

const pending = () => new Promise(() => {});
vi.mock('../utils/api', () => {
  const get = vi.fn();
  return {
    default: { get },
    groups: { getFavorites: vi.fn(), getJoined: vi.fn(), toggleFavorite: vi.fn(), join: vi.fn() },
    clubs: { getAll: vi.fn(), getJoined: vi.fn(), getFavorites: vi.fn(), toggleFavorite: vi.fn(), join: vi.fn() },
    deals: { getAll: vi.fn() },
  };
});

const api = await import('../utils/api');
const { Home } = await import('../pages/Home');

const USER = { id: 7, name: 'Tina', date_of_birth: '1994-05-12', onboarding_completed: true, avatar_url: '/a.webp' };
const renderHome = (search = '') => render(
  <AuthContext.Provider value={{ user: USER }}>
    <MemoryRouter initialEntries={[`/home${search}`]}>
      <Home />
    </MemoryRouter>
  </AuthContext.Provider>,
);

beforeEach(() => {
  cleanup();
  for (const fn of [api.default.get, api.groups.getFavorites, api.groups.getJoined,
    api.clubs.getAll, api.clubs.getJoined, api.clubs.getFavorites, api.deals.getAll]) {
    vi.mocked(fn).mockReset().mockImplementation(pending);
  }
});

describe('Home — skeleton while the feed loads', () => {
  it('Gruppen: six group-card frames, each with title lines and 2×2 faces', () => {
    renderHome();
    const skeleton = screen.getByTestId('feed-skeleton');
    expect(skeleton.dataset.variant).toBe('group');
    expect(skeleton.className).toBe('groups-grid');
    const cards = skeleton.querySelectorAll('.feed-skel-card--group');
    expect(cards).toHaveLength(6);
    for (const card of cards) {
      expect(card.querySelectorAll('.feed-skel-faces > .skeleton')).toHaveLength(4);
      expect(card.querySelector('.feed-skel-title')).toBeTruthy();
    }
    // Announced once for screen readers, the frames themselves are hidden.
    expect(screen.getByRole('status')).toHaveTextContent('common.loading');
  });

  it('Communities: one-column community frames with a cover, no faces', () => {
    renderHome('?tab=clubs');
    const skeleton = screen.getByTestId('feed-skeleton');
    expect(skeleton.dataset.variant).toBe('community');
    expect(skeleton.classList.contains('clubs-grid')).toBe(true);
    const cards = skeleton.querySelectorAll('.feed-skel-card--community');
    expect(cards.length).toBeGreaterThan(0);
    expect(skeleton.querySelector('.feed-skel-faces')).toBeNull();
    for (const card of cards) expect(card.querySelector('.feed-skel-cover')).toBeTruthy();
  });

  it('Clubs: club frames with a cover and the button bar under it', () => {
    renderHome('?tab=clubs&seg=clubs');
    const skeleton = screen.getByTestId('feed-skeleton');
    expect(skeleton.dataset.variant).toBe('club');
    const cards = skeleton.querySelectorAll('.feed-skel-card--club');
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) expect(card.querySelector('.feed-skel-cta')).toBeTruthy();
  });

  it('the skeleton leaves once the feed is there', async () => {
    vi.mocked(api.default.get).mockResolvedValue({ data: [] });
    for (const fn of [api.groups.getFavorites, api.groups.getJoined, api.clubs.getJoined, api.deals.getAll]) {
      vi.mocked(fn).mockResolvedValue({ data: [] });
    }
    renderHome();
    await act(async () => {});
    expect(screen.queryByTestId('feed-skeleton')).not.toBeInTheDocument();
    expect(screen.getByText('home.empty.groups')).toBeInTheDocument();
  });
});
