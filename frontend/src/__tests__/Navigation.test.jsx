import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, useNavigate, useLocation } from 'react-router-dom';
import fs from 'fs';
import path from 'path';
import { AuthContext } from '../context/AuthContext';
import { SocketContext } from '../context/SocketContext';

// The bottom bar as a floating glass capsule (UI-Paket 30.11.2026). Pinned
// here: what each tab is called, which tab a route lights up (detail pages
// keep the tab they are reached from), the unread dot, the "+", and the
// geometry the rest of the app is measured against.
vi.mock('../utils/api', () => ({
  directMessages: { getConversations: vi.fn() },
  groups: { getJoined: vi.fn() },
  friends: { getPending: vi.fn() },
}));

const { directMessages, groups, friends } = await import('../utils/api');
const { resetPendingFriends, removePendingFriend } = await import('../utils/friendRequests');
const { default: Navigation, activeTabSlot } = await import('../components/Navigation');

const USER = { id: 7, name: 'Mia', avatar_url: null };

function GoTo({ path }) {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(path)}>go</button>;
}

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.search}</output>;
}
const where = () => screen.getByTestId('where').textContent;

function setup(path = '/home', { user = USER, socket = null, goTo } = {}) {
  return render(
    <AuthContext.Provider value={{ user }}>
      <SocketContext.Provider value={{ socket, isConnected: false }}>
        <MemoryRouter initialEntries={[path]}>
          <Navigation />
          <Where />
          {goTo && <GoTo path={goTo} />}
        </MemoryRouter>
      </SocketContext.Provider>
    </AuthContext.Provider>,
  );
}

const tabs = () => ({
  home: screen.getByRole('link', { name: 'Home' }),
  explore: screen.getByRole('link', { name: /^Entdecken/ }),
  chats: screen.getByRole('link', { name: /^Chats/ }),
  profile: screen.getByRole('link', { name: 'Profil' }),
});
const activeNames = () => Object.entries(tabs())
  .filter(([, el]) => el.getAttribute('aria-current') === 'page')
  .map(([name]) => name);

beforeEach(() => {
  vi.mocked(directMessages.getConversations).mockReset().mockResolvedValue({ data: [] });
  vi.mocked(groups.getJoined).mockReset().mockResolvedValue({ data: [] });
  vi.mocked(friends.getPending).mockReset().mockResolvedValue({ data: [] });
  resetPendingFriends();
});
afterEach(() => {
  document.documentElement.removeAttribute('data-nav');
});

describe('Navigation — tabs and their names', () => {
  it('has four named tabs and a named "+" in five slots', () => {
    const { container } = setup('/home');
    const t = tabs();
    expect(t.home.getAttribute('href')).toBe('/home');
    expect(t.explore.getAttribute('href')).toBe('/explore');
    expect(t.chats.getAttribute('href')).toBe('/chats');
    expect(t.profile.getAttribute('href')).toBe('/profile');
    expect(screen.getByRole('button', { name: 'Erstellen' })).toBeTruthy();
    expect(container.querySelectorAll('.bottom-nav-items > .nav-item')).toHaveLength(5);
  });

  it('draws the icons with currentColor, not a hard-wired stroke', () => {
    const { container } = setup('/home');
    const strokes = [...container.querySelectorAll('.bottom-nav svg')].map(s => s.getAttribute('stroke'));
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes.every(s => s === 'currentColor')).toBe(true);
  });

  it('is not rendered without a user, in a chat, a DM, sign-up or the redeem screen', () => {
    for (const path of ['/chat/3', '/dm/9', '/login', '/onboarding', '/onboarding/clubs', '/deal/4/redeem']) {
      const { container, unmount } = setup(path);
      expect(container.querySelector('.bottom-nav')).toBeNull();
      unmount();
    }
    const { container } = setup('/home', { user: null });
    expect(container.querySelector('.bottom-nav')).toBeNull();
  });

  // Test video 30.11.2026: a slip onto a tab left the create form and what
  // was typed was gone. The forms keep their own back arrow.
  it('is not rendered in the create forms — and frees their bottom band', () => {
    for (const path of ['/create-group', '/create-club?type=community', '/create-club?type=official']) {
      const { container, unmount } = setup(path);
      expect(container.querySelector('.bottom-nav')).toBeNull();
      expect(document.documentElement.getAttribute('data-nav')).toBeNull();
      unmount();
    }
    // The group's own pages keep it.
    const { container } = setup('/group/5/edit');
    expect(container.querySelector('.bottom-nav')).toBeTruthy();
  });
});

describe('Navigation — active tab per route', () => {
  it.each([
    ['/home', 'home'],
    ['/group/12', 'home'],
    ['/group/12/members', 'home'],
    ['/club/5', 'home'],
    ['/events', 'home'],
    ['/deal/4', 'home'],
    ['/notifications', 'home'],
    ['/explore', 'explore'],
    ['/explore/share', 'explore'],
    ['/friends', 'explore'],
    ['/user/33', 'explore'],
    ['/chats', 'chats'],
    ['/profile', 'profile'],
    ['/profile/edit', 'profile'],
    ['/settings', 'profile'],
    ['/blocked', 'profile'],
  ])('%s lights up %s', (path, name) => {
    setup(path);
    expect(activeNames()).toEqual([name]);
    expect(tabs()[name].className).toContain('active');
  });

  // (The create forms were the example here; they hide the bar since the
  // test video of 30.11.2026 — see „is not rendered in the create forms“.)
  it('lights up nothing on a route no tab owns, and hides the pill', () => {
    const { container } = setup('/help');
    expect(activeNames()).toEqual([]);
    expect(container.querySelector('.nav-pill').className).toContain('is-off');
  });

  it('never marks the "+" as the current page', () => {
    setup('/help');
    expect(screen.getByRole('button', { name: 'Erstellen' }).getAttribute('aria-current')).toBeNull();
  });

  it('moves ONE pill by slot index instead of drawing one per tab', () => {
    const { container } = setup('/home', { goTo: '/profile' });
    const items = container.querySelector('.bottom-nav-items');
    expect(container.querySelectorAll('.nav-pill')).toHaveLength(1);
    expect(items.style.getPropertyValue('--nav-active')).toBe('0');
    fireEvent.click(screen.getByText('go'));
    expect(items.style.getPropertyValue('--nav-active')).toBe('4');
  });

  it('activeTabSlot does not mistake look-alike paths', () => {
    expect(activeTabSlot('/homework')).toBe(-1);
    expect(activeTabSlot('/chats')).toBe(3);
    expect(activeTabSlot('/admin')).toBe(-1);
  });
});

// Test video 01.12.2026: a profile opened from an event lit up the camera
// (tab 2), because /user/ was hard-wired to that tab. A profile has no tab of
// its own; it keeps the one it was opened from. Entered directly (link,
// reload) it falls back to tab 2, as before.
describe('Navigation — a profile keeps the tab it was opened from', () => {
  // Several steps through the app in one router: a button per path, plus back.
  function Steps({ paths }) {
    const navigate = useNavigate();
    return (
      <>
        {paths.map((p) => <button key={p} type="button" onClick={() => navigate(p)}>{`to ${p}`}</button>)}
        <button type="button" onClick={() => navigate(-1)}>back</button>
      </>
    );
  }
  const walk = (start, paths) => render(
    <AuthContext.Provider value={{ user: USER }}>
      <SocketContext.Provider value={{ socket: null, isConnected: false }}>
        <MemoryRouter initialEntries={[start]}>
          <Navigation />
          <Where />
          <Steps paths={paths} />
        </MemoryRouter>
      </SocketContext.Provider>
    </AuthContext.Provider>,
  );
  const go = (p) => fireEvent.click(screen.getByText(`to ${p}`));
  const back = () => fireEvent.click(screen.getByText('back'));

  it('from an event (Home) the profile keeps Home lit', () => {
    walk('/home', ['/group/12', '/user/33']);
    go('/group/12');
    go('/user/33');
    expect(where()).toBe('/user/33');
    expect(activeNames()).toEqual(['home']);
  });

  it('from a group chat (bar hidden) the profile lights up Chats', () => {
    walk('/chats', ['/chat/5', '/user/33']);
    go('/chat/5');
    go('/user/33');
    expect(activeNames()).toEqual(['chats']);
  });

  it('from Memories/Friends it stays the second tab', () => {
    walk('/explore', ['/user/33']);
    go('/user/33');
    expect(activeNames()).toEqual(['explore']);
  });

  it('from one profile to the next the origin travels along', () => {
    walk('/profile', ['/user/33', '/user/34']);
    go('/user/33');
    go('/user/34');
    expect(activeNames()).toEqual(['profile']);
  });

  it('„Zurück“ to a profile restores its own origin, even after another tab in between', () => {
    walk('/chats', ['/user/33', '/group/12']);
    go('/user/33');
    expect(activeNames()).toEqual(['chats']);
    go('/group/12');
    expect(activeNames()).toEqual(['home']);
    back();
    expect(where()).toBe('/user/33');
    expect(activeNames()).toEqual(['chats']);
  });

  it('entered directly (link, reload) it falls back to the second tab', () => {
    setup('/user/33');
    expect(activeNames()).toEqual(['explore']);
  });

  it('after a page no tab owns, it still takes the last tab that had the light', () => {
    walk('/home', ['/help', '/user/33']);
    go('/help');
    expect(activeNames()).toEqual([]);
    go('/user/33');
    expect(activeNames()).toEqual(['home']);
  });
});

describe('Navigation — unread chats', () => {
  it('shows no dot while nothing is unread', async () => {
    setup('/home');
    await waitFor(() => expect(groups.getJoined).toHaveBeenCalled());
    expect(screen.queryByTestId('nav-unread-dot')).toBeNull();
  });

  it('shows a dot inside the chat icon and says so in the tab name', async () => {
    vi.mocked(directMessages.getConversations).mockResolvedValue({ data: [{ unread_count: 2 }] });
    vi.mocked(groups.getJoined).mockResolvedValue({ data: [{ unread_count: 1 }, { unread_count: 0 }] });
    setup('/home');
    const dot = await screen.findByTestId('nav-unread-dot');
    // Bound to the icon, not to the whole slot.
    expect(dot.parentElement.className).toBe('nav-icon');
    expect(dot.parentElement.querySelector('svg')).toBeTruthy();
    expect(dot.textContent).toBe('');
    expect(screen.getByRole('link', { name: 'Chats, ungelesene Nachrichten' })).toBeTruthy();
    expect(groups.getJoined).toHaveBeenCalledWith(true);
  });

  it('a live message adds the dot, except inside that very conversation', async () => {
    const handlers = {};
    const socket = { on: (e, fn) => { handlers[e] = fn; }, off: vi.fn() };
    setup('/home', { socket });
    await waitFor(() => expect(groups.getJoined).toHaveBeenCalled());
    expect(screen.queryByTestId('nav-unread-dot')).toBeNull();
    act(() => handlers.group_message_notification({ group_id: 3 }));
    expect(screen.getByTestId('nav-unread-dot')).toBeTruthy();
  });

  it('re-reads the server total on jamie:unread-resync', async () => {
    setup('/home');
    await waitFor(() => expect(groups.getJoined).toHaveBeenCalledTimes(1));
    vi.mocked(directMessages.getConversations).mockResolvedValue({ data: [{ unread_count: 1 }] });
    act(() => { window.dispatchEvent(new Event('jamie:unread-resync')); });
    expect(await screen.findByTestId('nav-unread-dot')).toBeTruthy();
  });
});

// UI-Paket 30.11.2026: a coral dot on tab 2 while incoming friend requests
// are open. Its own request — the chats' counter path is not touched.
describe('Navigation — open friend requests', () => {
  it('shows no dot on tab 2 while nothing is open', async () => {
    setup('/home');
    await waitFor(() => expect(friends.getPending).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByTestId('nav-requests-dot')).toBeNull();
    expect(screen.getByRole('link', { name: 'Entdecken' })).toBeTruthy();
  });

  it('shows the dot inside the icon of tab 2 and says so in the tab name', async () => {
    vi.mocked(friends.getPending).mockResolvedValue({ data: [{ id: 4 }, { id: 5 }] });
    setup('/home');
    const dot = await screen.findByTestId('nav-requests-dot');
    expect(dot.className).toBe('nav-dot');
    expect(dot.parentElement.className).toBe('nav-icon');
    expect(dot.textContent).toBe('');
    const tab = screen.getByRole('link', { name: 'Entdecken, offene Freundschaftsanfragen' });
    expect(tab.contains(dot)).toBe(true);
    // …and the tab leads straight to where they are answered.
    expect(tab.getAttribute('href')).toBe('/explore?tab=friends');
    // The chats' dot is its own.
    expect(screen.queryByTestId('nav-unread-dot')).toBeNull();
  });

  it('with open requests a tap leads to the Friends tab — also from Memories; only there it scrolls up instead', async () => {
    vi.mocked(friends.getPending).mockResolvedValue({ data: [{ id: 4 }] });
    setup('/explore');
    await screen.findByTestId('nav-requests-dot');
    fireEvent.click(tabs().explore);
    expect(where()).toBe('/explore?tab=friends');
    expect(activeNames()).toEqual(['explore']);
    // Already there: the tap is the usual scroll to the top, no new entry.
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => { tabs().explore.dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(true);
    expect(where()).toBe('/explore?tab=friends');
  });

  it('without open requests the tab is the Memories page, as before', async () => {
    setup('/home');
    await waitFor(() => expect(friends.getPending).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(tabs().explore.getAttribute('href')).toBe('/explore');
    fireEvent.click(tabs().explore);
    expect(where()).toBe('/explore');
  });

  it('asks once at the start — not per tab change, and not inside the chats counter', async () => {
    setup('/home', { goTo: '/profile' });
    await waitFor(() => expect(friends.getPending).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('go'));
    await act(async () => {});
    expect(friends.getPending).toHaveBeenCalledTimes(1);
    // The unread counter still makes exactly its two calls.
    expect(directMessages.getConversations).toHaveBeenCalledTimes(1);
    expect(groups.getJoined).toHaveBeenCalledTimes(1);
  });

  it('the server\'s friend_request_update refreshes it', async () => {
    const handlers = {};
    const socket = { on: (e, fn) => { handlers[e] = fn; }, off: vi.fn() };
    setup('/home', { socket });
    await waitFor(() => expect(friends.getPending).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('nav-requests-dot')).toBeNull();
    vi.mocked(friends.getPending).mockResolvedValue({ data: [{ id: 4 }] });
    act(() => handlers.friend_request_update({ action: 'received' }));
    expect(await screen.findByTestId('nav-requests-dot')).toBeTruthy();
    expect(friends.getPending).toHaveBeenCalledTimes(2);
  });

  it('goes out as soon as the last request is answered — without another request', async () => {
    vi.mocked(friends.getPending).mockResolvedValue({ data: [{ id: 4 }] });
    setup('/home');
    await screen.findByTestId('nav-requests-dot');
    act(() => removePendingFriend(4));
    expect(screen.queryByTestId('nav-requests-dot')).toBeNull();
    expect(friends.getPending).toHaveBeenCalledTimes(1);
  });

  it('a failing request leaves the bar as it is, and a guest is not asked at all', async () => {
    vi.mocked(friends.getPending).mockRejectedValue(new Error('down'));
    const first = setup('/home');
    await waitFor(() => expect(friends.getPending).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByTestId('nav-requests-dot')).toBeNull();
    expect(tabs().chats).toBeTruthy();
    first.unmount();

    vi.mocked(friends.getPending).mockClear();
    setup('/home', { user: { id: 0, name: 'Guest', isGuest: true } });
    await act(async () => {});
    expect(friends.getPending).not.toHaveBeenCalled();
  });
});

describe('Navigation — the "+"', () => {
  it('opens the create sheet', () => {
    setup('/home');
    expect(screen.queryByText('Was möchtest du erstellen?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Erstellen' }));
    expect(screen.getByText('Was möchtest du erstellen?')).toBeTruthy();
    expect(screen.getByText('Treffen erstellen')).toBeTruthy();
  });
});

describe('Navigation — tapping the active tab', () => {
  it('scrolls the page to the top instead of navigating', () => {
    const viewport = document.createElement('div');
    viewport.className = 'app-viewport';
    const inner = document.createElement('div');
    viewport.appendChild(inner);
    document.body.appendChild(viewport);
    const calls = [];
    for (const [el, top] of [[viewport, 0], [inner, 640]]) {
      Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top });
      el.scrollTo = (opts) => calls.push([el, opts]);
    }
    try {
      setup('/home');
      fireEvent.click(tabs().home);
      // Only the element that is actually scrolled moves.
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe(inner);
      expect(calls[0][1].top).toBe(0);
    } finally {
      viewport.remove();
    }
  });

  it('from a detail page the tab still navigates to its root', () => {
    setup('/club/5');
    fireEvent.click(tabs().home);
    expect(activeNames()).toEqual(['home']);
    expect(tabs().home.getAttribute('aria-current')).toBe('page');
  });
});

describe('Navigation — keyboard and clearance', () => {
  it('fades out while a text field has the focus and returns afterwards', async () => {
    const { container } = setup('/home');
    const nav = container.querySelector('.bottom-nav');
    const input = document.createElement('input');
    const box = document.createElement('input');
    box.type = 'checkbox';
    document.body.append(input, box);
    try {
      act(() => box.focus());
      expect(nav.className).not.toContain('is-hidden');
      act(() => input.focus());
      expect(nav.className).toContain('is-hidden');
      act(() => input.blur());
      await waitFor(() => expect(nav.className).not.toContain('is-hidden'));
    } finally {
      input.remove();
      box.remove();
    }
  });

  it('marks <html> only while the bar is on screen', () => {
    const { unmount } = setup('/home', { goTo: '/chat/3' });
    expect(document.documentElement.getAttribute('data-nav')).toBe('on');
    fireEvent.click(screen.getByText('go'));
    expect(document.documentElement.getAttribute('data-nav')).toBeNull();
    unmount();
    expect(document.documentElement.getAttribute('data-nav')).toBeNull();
  });
});

// The geometry everything else is measured against: the capsule sits in the
// band 60px + --nav-safe-bottom, never fixed, and pages keep
// --nav-overlay-space free only where the bar exists.
describe('Navigation — geometry in global.css', () => {
  // Read from disk: Vitest serves CSS imports as empty modules.
  const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/global.css'), 'utf8');
  const block = (selector) => {
    const start = css.indexOf(`\n${selector} {`);
    expect(start).toBeGreaterThan(-1);
    // Declarations only — the comments explain why it is NOT fixed.
    return css.slice(start, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  };

  it('the capsule is absolute in #root, 60px high, --nav-safe-bottom above the edge', () => {
    const nav = block('.bottom-nav');
    expect(nav).toContain('position: absolute');
    expect(nav).not.toMatch(/position:\s*fixed/);
    expect(nav).toContain('bottom: var(--nav-safe-bottom)');
    expect(nav).toContain('height: 60px');
    expect(nav).toContain('max-width: 420px');
    expect(nav).toContain('z-index: 1000');
    expect(block('#root')).toContain('position: relative');
  });

  it('the overlay space is the band plus 12px, and 0 without the bar', () => {
    expect(css).toMatch(/--nav-overlay-space:\s*0px;/);
    expect(block(':root[data-nav="on"]')).toContain('--nav-overlay-space: calc(60px + var(--nav-safe-bottom) + 12px)');
  });
});
