import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { AuthContext } from '../context/AuthContext';
import { viennaTodayUTC } from '../utils/recurrence';
import { resetGroupFaces } from '../utils/groupPreviews';

// Tina's „JAMIE: Neue Friends Seite“ (17.11.2026) — the Friends tab of
// Explore, top to bottom: the ⊕ with a person-plus icon, „Anfragen“ (UI-Paket
// 30.11.2026 — the incoming requests, answered right there, and „Gesendet“;
// before, a bar that only counted them), „Wo gehen deine Freunde hin? 🎉“
// with „Mitkommen“, „Deine Freunde“ (three random ones, „Alle ansehen“),
// „Leute, die du kennen könntest“. Real German i18n — her wording is pinned
// letter by letter.
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), showUndo: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));
vi.mock('../utils/api', () => ({
  groups: { join: vi.fn(), getJoinedPreviews: vi.fn(async () => ({ data: {} })) },
  users: { search: vi.fn() },
  friends: {
    getAll: vi.fn(), getSuggestions: vi.fn(), sendRequest: vi.fn(), respondRequest: vi.fn(),
    getPending: vi.fn(), getSent: vi.fn(), getGoing: vi.fn(), getPeople: vi.fn(), remove: vi.fn(),
  },
}));
const { groups, users, friends } = await import('../utils/api');
const { SocketContext } = await import('../context/SocketContext');
const { resetPendingFriends } = await import('../utils/friendRequests');
const { REQUESTS_SHOWN } = await import('../components/FriendRequests');
const { FriendsTab, FRIENDS_SHOWN } = await import('../components/FriendsTab');
const { resetFriendsHubCache, keepOrPick } = await import('../utils/friendsHub');
const { SHOW_FRIEND_AVATARS } = await import('../components/FriendsGoing');

// A date `days` from today at h:m — the stored Vienna wall-clock, tagged UTC.
const at = (days, h = 0, m = 0) => new Date(viennaTodayUTC() + days * 864e5 + h * 36e5 + m * 6e4).toISOString();
const weekdayOf = (iso) => {
  const w = new Date(iso).toLocaleDateString('de-AT', { weekday: 'short', timeZone: 'UTC' }).replace(/\.$/, '');
  return w.charAt(0).toUpperCase() + w.slice(1);
};

const friendRow = (id, name, o = {}) => ({ friendship_id: id, friend_id: id, name, age: 20 + (id % 9), location: 'Wien', avatar_url: null, ...o });
const FIVE = [friendRow(21, 'Tim'), friendRow(22, 'Laura'), friendRow(23, 'Fynn'), friendRow(24, 'Nora'), friendRow(25, 'Paul')];
const goingCard = (o = {}) => ({
  id: 5, name: 'Spieleabend im Café', type: 'group', image_url: '/media/spiele.webp',
  date: at(2, 19), next_at: at(2, 19), is_recurring_weekly: false, friend_count: 3,
  friends: [
    { id: 23, name: 'Fynn Huber', avatar_url: '/media/fynn.webp' },
    { id: 22, name: 'Laura', avatar_url: '/media/laura.webp' },
    { id: 21, name: 'Tim', avatar_url: null },
  ],
  my_status: 'none', ...o,
});
const person = (o = {}) => ({ id: 31, name: 'Mara', age: 22, avatar_url: null, event_name: 'Kochabend', ...o });
// GET /friends/requests/pending and …/sent rows.
const req = (id, name, o = {}) => ({
  id, requester_id: 100 + id, addressee_id: 9, status: 'pending', requester_name: name, requester_age: 24,
  requester_avatar: null, requester_bio: null, requester_location: 'Wien',
  created_at: '2026-11-20T08:00:00Z', updated_at: '2026-11-20T08:00:00Z', ...o,
});
const sentReq = (id, name, o = {}) => ({
  id, requester_id: 9, addressee_id: 200 + id, status: 'pending', addressee_name: name, addressee_age: 26,
  addressee_avatar: null, ...o,
});
const requestRow = (name) => within(document.getElementById('fh-requests')).getByText(name).closest('li');

const Harness = () => {
  const loc = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">{loc.pathname + loc.search}</output>
      {/* Android's back key / the swipe back: one step back in the history. */}
      <button type="button" data-testid="hardware-back" onClick={() => navigate(-1)}>back</button>
    </>
  );
};
const where = () => screen.getByTestId('where').textContent;

const renderHub = async ({
  path: at_ = '/explore?tab=friends', user = { id: 9, name: 'Ich', avatar_url: '/media/me.webp' },
  friendList = FIVE, pending = [], sent = [], going = [], people = { people: [], has_shared: true },
  socket = null,
} = {}) => {
  vi.mocked(friends.getAll).mockResolvedValue({ data: friendList });
  if (pending instanceof Error) vi.mocked(friends.getPending).mockRejectedValue(pending);
  else vi.mocked(friends.getPending).mockResolvedValue({ data: pending });
  if (sent instanceof Error) vi.mocked(friends.getSent).mockRejectedValue(sent);
  else vi.mocked(friends.getSent).mockResolvedValue({ data: sent });
  if (going instanceof Error) vi.mocked(friends.getGoing).mockRejectedValue(going);
  else vi.mocked(friends.getGoing).mockResolvedValue({ data: going });
  if (people instanceof Error) vi.mocked(friends.getPeople).mockRejectedValue(people);
  else vi.mocked(friends.getPeople).mockResolvedValue({ data: people });
  vi.mocked(friends.getSuggestions).mockResolvedValue({ data: [] });
  const view = render(
    <AuthContext.Provider value={{ user }}>
      <SocketContext.Provider value={{ socket, isConnected: !!socket }}>
        <MemoryRouter initialEntries={[at_]}>
          <Routes>
            <Route path="/explore" element={<><FriendsTab /><Harness /></>} />
            <Route path="/group/:id" element={<><p>GROUP PAGE</p><Harness /></>} />
            <Route path="/user/:id" element={<><p>PROFILE</p><Harness /></>} />
            <Route path="/chats" element={<><p>CHATS</p><Harness /></>} />
            <Route path="/chat/:id" element={<><p>CHAT</p><Harness /></>} />
            <Route path="/dm/:id" element={<><p>DM</p><Harness /></>} />
          </Routes>
        </MemoryRouter>
      </SocketContext.Provider>
    </AuthContext.Provider>,
  );
  await act(async () => {});
  return view;
};

const cardOf = (name) => screen.getByText(name).closest('li');
const click = async (el) => { await act(async () => { fireEvent.click(el); }); };

beforeEach(() => {
  vi.clearAllMocks();
  // The incoming requests are one app-wide list (utils/friendRequests.js).
  resetPendingFriends();
  // …and the page of the last visit is remembered (FriendsTab hubCache).
  resetFriendsHubCache();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Friends page — heading', () => {
  it('the ⊕ button shows a person with a plus — no bare plus any more — and still opens „Freunde hinzufügen“', async () => {
    await renderHub();
    const button = screen.getByRole('button', { name: 'Freunde hinzufügen' });
    const icon = button.querySelector('svg.fh-add-icon');
    expect(icon).toBeTruthy();
    expect(icon.querySelector('circle')).toBeTruthy();           // the head
    expect(icon.querySelectorAll('path')).toHaveLength(2);       // shoulders + the small plus
    expect(button.innerHTML).not.toContain('M12 5v14M5 12h14'); // the old big plus
    await click(button);
    expect(screen.getByRole('dialog', { name: 'Freunde hinzufügen' })).toBeTruthy();
  });

});

// UI-Paket 30.11.2026: the requests are answered on the Friends page itself.
describe('Friends page — „Anfragen“', () => {
  it('without incoming and without sent requests there is no block', async () => {
    await renderHub({ pending: [], sent: [] });
    expect(document.getElementById('fh-requests')).toBeNull();
    expect(screen.queryByText('Anfragen')).toBeNull();
    expect(screen.queryByText('Gesendet')).toBeNull();
  });

  it('a row: picture, name with the age, one line, „Annehmen“ and a decline button — and the old bar is gone', async () => {
    await renderHub({ pending: [
      req(1, 'Lena', { requester_bio: 'Kaffee und Berge', requester_avatar: '/media/lena.webp' }),
      req(2, 'Jonas', { requester_age: 31 }),
    ] });
    const block = document.getElementById('fh-requests');
    expect(within(block).getByRole('heading', { name: 'Anfragen' })).toBeTruthy();
    expect(block.querySelector('.fh-req-count').textContent).toBe('2');
    // Right under the search: the first thing of the page.
    expect(document.querySelector('.fh').firstElementChild).toBe(block);

    const lena = requestRow('Lena');
    expect(lena.querySelector('.ef-friends-name sup').textContent).toBe('24');
    expect(lena.querySelector('.ef-friends-av img').getAttribute('src')).toContain('lena.webp');
    expect(lena.querySelector('.ef-friends-bio').textContent).toBe('Kaffee und Berge');
    expect(within(lena).getByRole('button', { name: 'Annehmen' })).toBeTruthy();
    expect(within(lena).getByRole('button', { name: 'Anfrage von Lena ablehnen' })).toBeTruthy();
    // Without a bio the place stands there; without a picture the initial.
    const jonas = requestRow('Jonas');
    expect(jonas.querySelector('.ef-friends-bio').textContent).toBe('Wien');
    expect(jonas.querySelector('.ef-friends-av').textContent).toBe('J');
    expect(jonas.querySelector('.ef-friends-name sup').textContent).toBe('31');

    expect(screen.queryByText(/neue Freundschaftsanfrage/)).toBeNull();
    expect(document.querySelector('.fh-requests')).toBeNull();
  });

  it('a tap on the person opens the profile', async () => {
    await renderHub({ pending: [req(1, 'Lena')] });
    await click(screen.getByText('Lena'));
    expect(where()).toBe('/user/101');
    expect(friends.respondRequest).not.toHaveBeenCalled();
  });

  it('at most three rows — „Alle anzeigen“ opens the rest, „Weniger anzeigen“ folds them again', async () => {
    expect(REQUESTS_SHOWN).toBe(3);
    const five = ['Anna', 'Ben', 'Cleo', 'Dani', 'Emil'].map((n, i) => req(i + 1, n));
    const few = await renderHub({ pending: five.slice(0, 3) });
    expect(document.querySelectorAll('#fh-requests .ef-friends-row')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Alle anzeigen' })).toBeNull();
    few.unmount();

    await renderHub({ pending: five });
    const names = () => [...document.querySelectorAll('#fh-requests .ef-friends-name')].map((n) => n.firstChild.textContent);
    expect(names()).toEqual(['Anna', 'Ben', 'Cleo']);
    // The number counts all of them.
    expect(document.querySelector('.fh-req-count').textContent).toBe('5');
    await click(screen.getByRole('button', { name: 'Alle anzeigen' }));
    expect(names()).toEqual(['Anna', 'Ben', 'Cleo', 'Dani', 'Emil']);
    await click(screen.getByRole('button', { name: 'Weniger anzeigen' }));
    expect(names()).toEqual(['Anna', 'Ben', 'Cleo']);
    expect(where()).toBe('/explore?tab=friends');
  });

  it('„Annehmen“: the friendship API, the row leaves, the friends list is read again', async () => {
    vi.mocked(friends.respondRequest).mockResolvedValueOnce({ data: { status: 'accepted' } });
    await renderHub({ pending: [req(1, 'Lena'), req(2, 'Jonas')] });
    expect(friends.getAll).toHaveBeenCalledTimes(1);
    vi.mocked(friends.getPending).mockResolvedValue({ data: [req(2, 'Jonas')] });
    await click(within(requestRow('Lena')).getByRole('button', { name: 'Annehmen' }));

    expect(friends.respondRequest).toHaveBeenCalledTimes(1);
    expect(friends.respondRequest).toHaveBeenCalledWith(1, 'accept');
    expect(within(document.getElementById('fh-requests')).queryByText('Lena')).toBeNull();
    expect(requestRow('Jonas')).toBeTruthy();
    expect(document.querySelector('.fh-req-count').textContent).toBe('1');
    expect(toast.success).toHaveBeenCalledWith('Du und Lena seid jetzt befreundet!');
    expect(friends.getAll).toHaveBeenCalledTimes(2);
    expect(friends.getPeople).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('the last request answered: the block is gone', async () => {
    vi.mocked(friends.respondRequest).mockResolvedValueOnce({ data: { status: 'accepted' } });
    await renderHub({ pending: [req(1, 'Lena')] });
    vi.mocked(friends.getPending).mockResolvedValue({ data: [] });
    await click(screen.getByRole('button', { name: 'Annehmen' }));
    expect(document.getElementById('fh-requests')).toBeNull();
  });

  it('declining can be taken back: reject, „Rückgängig“ → undo, and the row is there again', async () => {
    vi.mocked(friends.respondRequest).mockResolvedValue({ data: {} });
    await renderHub({ pending: [req(1, 'Lena')] });
    await click(screen.getByRole('button', { name: 'Anfrage von Lena ablehnen' }));
    expect(friends.respondRequest).toHaveBeenCalledWith(1, 'reject');
    expect(document.getElementById('fh-requests')).toBeNull();
    expect(toast.showUndo).toHaveBeenCalledWith('Freundschaftsanfrage von Lena abgelehnt', expect.any(Function), 'Rückgängig');
    // Declining makes no friend: nothing else is loaded again.
    expect(friends.getAll).toHaveBeenCalledTimes(1);

    // The server restores the row with a fresh updated_at.
    vi.mocked(friends.getPending).mockResolvedValue({ data: [req(1, 'Lena', { updated_at: '2026-11-30T09:00:00Z' })] });
    await act(async () => { await toast.showUndo.mock.calls[0][1](); });
    expect(friends.respondRequest).toHaveBeenLastCalledWith(1, 'undo');
    await waitFor(() => expect(requestRow('Lena')).toBeTruthy());
    expect(toast.success).toHaveBeenCalledWith('Wiederhergestellt');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('an undo that fails says so and brings no row back', async () => {
    vi.mocked(friends.respondRequest)
      .mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce({ response: { status: 404, data: { error: 'Friend request not found' } } });
    await renderHub({ pending: [req(1, 'Lena')] });
    await click(screen.getByRole('button', { name: 'Anfrage von Lena ablehnen' }));
    await act(async () => { await toast.showUndo.mock.calls[0][1](); });
    expect(toast.error).toHaveBeenCalledWith('Fehler beim Ablehnen');
    expect(toast.success).not.toHaveBeenCalled();
    expect(document.getElementById('fh-requests')).toBeNull();
  });

  it('404 — the request is no longer open: the row leaves, the list is read again, and the message is the one of the chats', async () => {
    for (const name of ['Annehmen', 'Anfrage von Lena ablehnen']) {
      vi.clearAllMocks();
      resetPendingFriends();
      vi.mocked(friends.respondRequest).mockRejectedValueOnce({ response: { status: 404, data: { error: 'Friend request not found' } } });
      const view = await renderHub({ pending: [req(1, 'Lena'), req(2, 'Jonas')] });
      vi.mocked(friends.getPending).mockResolvedValue({ data: [req(2, 'Jonas')] });
      await click(within(requestRow('Lena')).getByRole('button', { name }));
      expect(within(document.getElementById('fh-requests')).queryByText('Lena')).toBeNull();
      expect(requestRow('Jonas')).toBeTruthy();
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith('Diese Anfrage ist nicht mehr offen.');
      expect(toast.error).not.toHaveBeenCalledWith('Friend request not found');
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.showUndo).not.toHaveBeenCalled();
      expect(friends.getPending).toHaveBeenCalledTimes(2);
      view.unmount();
    }
  });

  it('any other failure keeps the row and says what failed — never the English server text', async () => {
    vi.mocked(friends.respondRequest)
      .mockRejectedValueOnce({ response: { status: 500, data: { error: 'Internal' } } })
      .mockRejectedValueOnce({ response: { status: 500, data: { error: 'Internal' } } });
    await renderHub({ pending: [req(1, 'Lena')] });
    await click(screen.getByRole('button', { name: 'Annehmen' }));
    expect(toast.error).toHaveBeenLastCalledWith('Fehler beim Annehmen');
    await click(screen.getByRole('button', { name: 'Anfrage von Lena ablehnen' }));
    expect(toast.error).toHaveBeenLastCalledWith('Fehler beim Ablehnen');
    expect(requestRow('Lena')).toBeTruthy();
    expect(within(requestRow('Lena')).getByRole('button', { name: 'Annehmen' }).disabled).toBe(false);
  });

  it('a failing requests call shows no block and breaks nothing', async () => {
    await renderHub({ pending: new Error('down'), sent: new Error('down') });
    expect(document.getElementById('fh-requests')).toBeNull();
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
  });

  it('live: the server\'s friend_request_update reads the requests and the friends again', async () => {
    const handlers = {};
    const socket = { on: vi.fn((e, fn) => { handlers[e] = fn; }), off: vi.fn() };
    const view = await renderHub({ pending: [], socket });
    expect(document.getElementById('fh-requests')).toBeNull();
    vi.mocked(friends.getPending).mockResolvedValue({ data: [req(7, 'Mia')] });
    await act(async () => { handlers.friend_request_update({ action: 'received' }); });
    expect(requestRow('Mia')).toBeTruthy();
    expect(friends.getPending).toHaveBeenCalledTimes(2);
    expect(friends.getAll).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(socket.off).toHaveBeenCalledWith('friend_request_update', handlers.friend_request_update);
  });

  it('?show=requests (from /friends?tab=pending) brings the block into view once and leaves the URL', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      await renderHub({ path: '/explore?tab=friends&show=requests', pending: [req(1, 'Lena')] });
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.instances[0]).toBe(document.getElementById('fh-requests'));
      expect(where()).toBe('/explore?tab=friends');
    } finally {
      delete Element.prototype.scrollIntoView;
    }
  });

  it('?show=requests without any request: nothing to scroll to, the URL is cleaned all the same', async () => {
    await renderHub({ path: '/explore?tab=friends&show=requests' });
    expect(where()).toBe('/explore?tab=friends');
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
  });
});

describe('Friends page — „Gesendet“', () => {
  const toggle = () => screen.getByRole('button', { name: /^Gesendet/ });

  it('a folded row at the end of the block, with the number — the own open requests unfold, each „Ausstehend“', async () => {
    await renderHub({ pending: [req(1, 'Lena')], sent: [sentReq(1, 'Oskar'), sentReq(2, 'Pia', { addressee_avatar: '/media/pia.webp' })] });
    const block = document.getElementById('fh-requests');
    expect(block.lastElementChild).toBe(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().querySelector('.fh-sent-count').textContent).toBe('2');
    expect(screen.queryByText('Oskar')).toBeNull();

    await click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    const list = document.getElementById('fh-sent-list');
    expect(toggle().getAttribute('aria-controls')).toBe('fh-sent-list');
    expect(list.querySelectorAll('.ef-friends-row')).toHaveLength(2);
    expect(within(list).getAllByText('Ausstehend')).toHaveLength(2);
    expect(within(list).getByText('Oskar').closest('li').querySelector('sup').textContent).toBe('26');
    expect(within(list).getByText('Pia').closest('li').querySelector('img').getAttribute('src')).toContain('pia.webp');
    // Nothing to answer there.
    expect(within(list).queryByRole('button', { name: 'Annehmen' })).toBeNull();

    await click(within(list).getByText('Oskar'));
    expect(where()).toBe('/user/201');
  });

  it('is there without anything incoming, too — then without the heading „Anfragen“', async () => {
    await renderHub({ pending: [], sent: [sentReq(1, 'Oskar')] });
    expect(toggle()).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Anfragen' })).toBeNull();
    expect(document.querySelector('.fh-req-count')).toBeNull();
    await click(toggle());
    expect(screen.getByText('Oskar')).toBeTruthy();
    await click(toggle());
    expect(screen.queryByText('Oskar')).toBeNull();
  });

  it('nothing sent: no row', async () => {
    await renderHub({ pending: [req(1, 'Lena')], sent: [] });
    expect(screen.queryByRole('button', { name: /^Gesendet/ })).toBeNull();
  });

  it('a request sent from the page shows up there', async () => {
    vi.mocked(friends.sendRequest).mockResolvedValueOnce({ data: { message: 'Friend request sent' } });
    await renderHub({ people: { people: [person()], has_shared: true } });
    expect(screen.queryByRole('button', { name: /^Gesendet/ })).toBeNull();
    vi.mocked(friends.getSent).mockResolvedValue({ data: [sentReq(5, 'Mara')] });
    await click(screen.getByRole('button', { name: 'Anfrage senden' }));
    expect(friends.getSent).toHaveBeenCalledTimes(2);
    expect(toggle().querySelector('.fh-sent-count').textContent).toBe('1');
  });
});

describe('Friends page — „Wo gehen deine Freunde hin? 🎉“', () => {
  // The chat list's picture (UI-Paket 30.11.2026, components/ChatAvatar.jsx).
  it('the picture is the one of the chat list: an event shows its club picture, a meetup the viewer is IN its members faces', async () => {
    resetGroupFaces();
    const two = [{ id: 1, avatar_url: '/media/uploads/a.webp' }, { id: 2, avatar_url: '/media/uploads/b.webp' }];
    vi.mocked(groups.getJoinedPreviews).mockResolvedValue({ data: { 8: two } });
    await renderHub({ going: [
      goingCard({ id: 7, name: 'Punsch Night', type: 'event', image_url: null, parent_club_image: '/media/uploads/club.webp' }),
      goingCard({ id: 8, name: 'Brunch am Sonntag', image_url: null, my_status: 'member' }),
      goingCard({ id: 9, name: 'Picknick am See', image_url: null }),
    ] });
    expect(cardOf('Punsch Night').querySelector('.fh-going-img img').getAttribute('src')).toBe('/media/uploads/club.webp?size=chat');
    await waitFor(() => expect(cardOf('Brunch am Sonntag').querySelector('.fh-going-img .ga').dataset.stage).toBe('mosaic'));
    // Asked for the member card only — the server knows faces for memberships only.
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(1);
    expect(groups.getJoinedPreviews).toHaveBeenCalledWith(['8']);
    expect(cardOf('Picknick am See').querySelector('.fh-going-img .ga').dataset.stage).toBe('symbol');
  });

  it('no card, or a failed load: no section at all', async () => {
    const empty = await renderHub({ going: [] });
    expect(screen.queryByText('Wo gehen deine Freunde hin? 🎉')).toBeNull();
    empty.unmount();
    await renderHub({ going: new Error('down') });
    expect(screen.queryByText('Wo gehen deine Freunde hin? 🎉')).toBeNull();
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
  });

  it('a card: the name, day and time, the friends who go and „Mitkommen“', async () => {
    const soon = goingCard();
    const today = goingCard({ id: 6, name: 'Punsch & Rave 2', next_at: at(0, 21), date: at(0, 21), friend_count: 2, friends: [{ id: 22, name: 'Laura', avatar_url: null }, { id: 21, name: 'Tim', avatar_url: null }] });
    const later = goingCard({ id: 7, name: 'Skitag aufs Hochkar', next_at: at(10, 8), date: at(10, 8), friend_count: 1, friends: [{ id: 26, name: 'Max', avatar_url: null }], image_url: null });
    const noTime = goingCard({ id: 8, name: 'Picknick', next_at: at(3), date: at(3) });
    await renderHub({ going: [today, soon, noTime, later] });

    expect(screen.getByRole('heading', { name: 'Wo gehen deine Freunde hin? 🎉' })).toBeTruthy();
    const c = cardOf('Spieleabend im Café');
    expect(within(c).getByText(`${weekdayOf(soon.next_at)}, 19:00`)).toBeTruthy();
    // „Fynn + 2 Freunde“: the first name, then how many more.
    expect(c.querySelector('.fh-going-friends').textContent).toBe('Fynn + 2 Freunde');
    expect(within(c).getByRole('button', { name: 'Mitkommen' })).toBeTruthy();
    expect(c.querySelector('.fh-going-img img').getAttribute('src')).toContain('spiele.webp');

    expect(cardOf('Punsch & Rave 2').querySelector('.fh-going-friends').textContent).toBe('Laura + 1 Freund');
    expect(within(cardOf('Punsch & Rave 2')).getByText('Heute, 21:00')).toBeTruthy();
    // One friend alone: just the name.
    expect(cardOf('Skitag aufs Hochkar').querySelector('.fh-going-friends').textContent).toBe('Max');
    // No picture: the chat list's symbol (UI-Paket 30.11.2026) — no letter,
    // no broken image.
    expect(cardOf('Skitag aufs Hochkar').querySelector('.fh-going-img img')).toBeNull();
    expect(cardOf('Skitag aufs Hochkar').querySelector('.fh-going-img').textContent).toBe('');
    expect(cardOf('Skitag aufs Hochkar').querySelector('.fh-going-img .ga').dataset.stage).toBe('symbol');
    // More than six days ahead: the date beside the weekday.
    const d = new Date(later.next_at);
    expect(within(cardOf('Skitag aufs Hochkar')).getByText(
      `${weekdayOf(later.next_at)}, ${d.getUTCDate()}.${d.getUTCMonth() + 1}., 08:00`)).toBeTruthy();
    // No time: the day alone.
    expect(cardOf('Picknick').querySelector('.fh-going-when').textContent).toBe(weekdayOf(noTime.next_at));
    // The server's order is kept.
    expect([...document.querySelectorAll('.fh-going-name')].map((n) => n.textContent))
      .toEqual(['Punsch & Rave 2', 'Spieleabend im Café', 'Picknick', 'Skitag aufs Hochkar']);
  });

  // Test video 30.11.2026: two „Weihnachtsfeier“, both „Do“ — identical.
  // Tina 02.12.2026: the district, not the address.
  it('the area under day and time; no line where the server sends none', async () => {
    await renderHub({ going: [
      goingCard({ id: 3, name: 'Weihnachtsfeier', location: 'Obere Augartenstraße 46, 1020 Wien, Österreich' }),
      goingCard({ id: 4, name: 'Weihnachtsfeier', location: 'Café Kriemhild, Mariahilfer Straße 21, 1060 Wien' }),
      goingCard({ id: 6, name: 'Picknick' }),
    ] });
    expect([...document.querySelectorAll('.fh-going-place')].map((n) => n.textContent))
      .toEqual(['Wien, 2. Bezirk', 'Wien, 6. Bezirk']);
    expect(cardOf('Picknick').querySelector('.fh-going-place')).toBeNull();
  });

  it('the friends\' profile pictures sit on the card (one switch turns them off)', async () => {
    await renderHub({ going: [goingCard()] });
    expect(SHOW_FRIEND_AVATARS).toBe(true);
    const avatars = cardOf('Spieleabend im Café').querySelectorAll('.fh-going-avatar');
    expect(avatars).toHaveLength(3);
    expect(avatars[0].querySelector('img').getAttribute('src')).toContain('fynn.webp');
    expect(avatars[2].querySelector('img')).toBeNull();     // no picture: the initial
    expect(avatars[2].textContent).toBe('T');
  });

  it('a tap on the card opens the meetup', async () => {
    await renderHub({ going: [goingCard()] });
    await click(screen.getByText('Spieleabend im Café'));
    expect(screen.getByText('GROUP PAGE')).toBeTruthy();
    expect(where()).toBe('/group/5');
    expect(groups.join).not.toHaveBeenCalled();
  });

  it('„Mitkommen“ on an open meetup: the normal join — the button turns into „Du bist dabei“', async () => {
    vi.mocked(groups.join).mockResolvedValueOnce({ data: { message: 'Joined group successfully', status: 'joined' } });
    const pushAsk = vi.fn();
    window.addEventListener('jamie:push-prompt-after-join', pushAsk);
    await renderHub({ going: [goingCard(), goingCard({ id: 6, name: 'Punsch & Rave 2' })] });
    await click(within(cardOf('Spieleabend im Café')).getByRole('button', { name: 'Mitkommen' }));

    // „Sag kurz Hallo“ — the sheet of the meetup's own page (Tobi 18.11.2026).
    // The push ask waits until it closes, so the two never stack.
    const hello = screen.getByRole('dialog', { name: 'Du bist bei Spieleabend im Café dabei!' });
    expect(within(hello).getByText('Sag kurz Hallo 👋')).toBeTruthy();
    expect(pushAsk).not.toHaveBeenCalled();
    await click(within(hello).getByRole('button', { name: 'Später' }));
    window.removeEventListener('jamie:push-prompt-after-join', pushAsk);
    expect(screen.queryByRole('dialog', { name: 'Du bist bei Spieleabend im Café dabei!' })).toBeNull();

    expect(groups.join).toHaveBeenCalledTimes(1);
    expect(groups.join).toHaveBeenCalledWith(5);
    expect(within(cardOf('Spieleabend im Café')).getByText('Du bist dabei')).toBeTruthy();
    expect(within(cardOf('Spieleabend im Café')).queryByRole('button', { name: 'Mitkommen' })).toBeNull();
    // The other card is untouched, the page stays.
    expect(within(cardOf('Punsch & Rave 2')).getByRole('button', { name: 'Mitkommen' })).toBeTruthy();
    expect(where()).toBe('/explore?tab=friends');
    expect(pushAsk).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('„Hallo sagen“ in that sheet opens the chat of the meetup', async () => {
    vi.mocked(groups.join).mockResolvedValueOnce({ data: { message: 'Joined group successfully', status: 'joined' } });
    const pushAsk = vi.fn();
    window.addEventListener('jamie:push-prompt-after-join', pushAsk);
    await renderHub({ going: [goingCard()] });
    await click(screen.getByRole('button', { name: 'Mitkommen' }));
    await click(screen.getByRole('button', { name: 'Hallo sagen' }));
    window.removeEventListener('jamie:push-prompt-after-join', pushAsk);
    expect(where()).toBe('/chat/5');
    expect(pushAsk).toHaveBeenCalledTimes(1);
  });

  it('„Mitkommen“ on a meetup by request: the request goes out — „Angefragt“, and no „Sag kurz Hallo“', async () => {
    vi.mocked(groups.join).mockResolvedValueOnce({ data: { message: 'Join request sent', status: 'pending' } });
    const pushAsk = vi.fn();
    window.addEventListener('jamie:push-prompt-after-join', pushAsk);
    await renderHub({ going: [goingCard()] });
    await click(screen.getByRole('button', { name: 'Mitkommen' }));
    window.removeEventListener('jamie:push-prompt-after-join', pushAsk);
    expect(within(cardOf('Spieleabend im Café')).getByText('Angefragt')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Mitkommen' })).toBeNull();
    expect(screen.queryByText('Sag kurz Hallo 👋')).toBeNull();
    expect(pushAsk).toHaveBeenCalledTimes(1);
  });

  it('already in it, or already asked: the card says so right away — nothing to tap', async () => {
    await renderHub({ going: [goingCard({ my_status: 'member' }), goingCard({ id: 6, name: 'Punsch & Rave 2', my_status: 'requested' })] });
    expect(within(cardOf('Spieleabend im Café')).getByText('Du bist dabei')).toBeTruthy();
    expect(within(cardOf('Punsch & Rave 2')).getByText('Angefragt')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Mitkommen' })).toBeNull();
  });

  it('at the daily limit: the „Tageslimit erreicht“ sheet — the same as in the group — and the card stays', async () => {
    vi.mocked(groups.join).mockRejectedValueOnce({ response: { status: 403, data: {
      code: 'DAILY_JOIN_LIMIT', limit: 2, error: 'Du hast dein Tageslimit erreicht.' } } });
    await renderHub({ going: [goingCard()] });
    await click(screen.getByRole('button', { name: 'Mitkommen' }));
    const sheet = screen.getByRole('dialog', { name: 'Tageslimit erreicht' });
    expect(within(sheet).getByText(/So bleibt JAMIE aktiv, persönlich und relevant\. Sieh dir Gruppen genau an/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mitkommen' })).toBeTruthy();
    expect(screen.queryByText('Sag kurz Hallo 👋')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    // (the ✕ and the link under the sheet carry the same name)
    await click(within(sheet).getAllByRole('button', { name: 'Morgen wieder dabei' })[0]);
    expect(screen.queryByRole('dialog', { name: 'Tageslimit erreicht' })).toBeNull();
  });

  it('no profile picture: the avatar prompt — before asking the server, and on its 403 requiresAvatar', async () => {
    const noPic = await renderHub({ user: { id: 9, name: 'Ich', avatar_url: null }, going: [goingCard()] });
    await click(screen.getByRole('button', { name: 'Mitkommen' }));
    expect(groups.join).not.toHaveBeenCalled();
    expect(document.querySelector('.avatar-gate-sheet')).toBeTruthy();
    noPic.unmount();

    vi.mocked(groups.join).mockRejectedValueOnce({ response: { status: 403, data: {
      requiresAvatar: true, error: 'Bitte lade zuerst ein Profilbild hoch, um beizutreten.' } } });
    await renderHub({ going: [goingCard()] });
    await click(screen.getByRole('button', { name: 'Mitkommen' }));
    expect(groups.join).toHaveBeenCalledWith(5);
    expect(document.querySelector('.avatar-gate-sheet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mitkommen' })).toBeTruthy();
    expect(screen.queryByText('Sag kurz Hallo 👋')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a stale card is no error: a request that is already open → „Angefragt“, already a member → „Du bist dabei“', async () => {
    vi.mocked(groups.join)
      .mockRejectedValueOnce({ response: { status: 400, data: { error: 'Beitrittsanfrage bereits ausstehend', code: 'JOIN_REQUEST_PENDING' } } })
      .mockRejectedValueOnce({ response: { status: 400, data: { error: 'Already a member' } } });
    await renderHub({ going: [goingCard(), goingCard({ id: 6, name: 'Punsch & Rave 2' })] });
    await click(within(cardOf('Spieleabend im Café')).getByRole('button', { name: 'Mitkommen' }));
    expect(within(cardOf('Spieleabend im Café')).getByText('Angefragt')).toBeTruthy();
    await click(within(cardOf('Punsch & Rave 2')).getByRole('button', { name: 'Mitkommen' }));
    expect(within(cardOf('Punsch & Rave 2')).getByText('Du bist dabei')).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('any other refusal: the server\'s sentence as a toast, the button stays', async () => {
    vi.mocked(groups.join).mockRejectedValueOnce({ response: { status: 400, data: { error: 'Die Gruppe ist bereits voll' } } });
    await renderHub({ going: [goingCard()] });
    await click(screen.getByRole('button', { name: 'Mitkommen' }));
    expect(toast.error).toHaveBeenCalledWith('Die Gruppe ist bereits voll');
    expect(screen.getByRole('button', { name: 'Mitkommen' })).toBeTruthy();
  });
});

describe('Friends page — „Deine Freunde“', () => {
  const shownNames = () => [...document.querySelectorAll('.fh-friend-name')].map((n) => n.firstChild.textContent);

  it('three random friends — drawn anew every time the page opens', async () => {
    expect(FRIENDS_SHOWN).toBe(3);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const first = await renderHub();
    expect(screen.getByRole('heading', { name: 'Deine Freunde' })).toBeTruthy();
    expect(shownNames()).toEqual(['Tim', 'Laura', 'Fynn']);
    first.unmount();

    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    await renderHub();
    expect(shownNames()).toEqual(['Paul', 'Tim', 'Laura']);
    // The age sits beside the name, as everywhere.
    expect(document.querySelector('.fh-friend-name sup').textContent).toBe(String(FIVE[4].age));
  });

  // Test video 30.11.2026: every return to the tab — even from a form of the
  // plus sheet — started with an empty page and a spinner. The last state of
  // this account shows at once; the lists are asked again underneath.
  const renderAgain = (user = { id: 9, name: 'Ich', avatar_url: '/media/me.webp' }) => render(
    <AuthContext.Provider value={{ user }}>
      <SocketContext.Provider value={{ socket: null, isConnected: false }}>
        <MemoryRouter initialEntries={['/explore?tab=friends']}>
          <Routes><Route path="/explore" element={<FriendsTab />} /></Routes>
        </MemoryRouter>
      </SocketContext.Provider>
    </AuthContext.Provider>,
  );
  const slowServer = () => {
    for (const fn of [friends.getAll, friends.getSent, friends.getGoing, friends.getPeople]) {
      vi.mocked(fn).mockClear().mockImplementation(() => new Promise(() => {}));
    }
  };

  it('a return shows the last page at once — no spinner — and refreshes underneath', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const first = await renderHub({ going: [goingCard()] });
    first.unmount();
    slowServer();
    renderAgain();
    expect(document.querySelector('.explore-spinner')).toBeNull();
    expect(shownNames()).toHaveLength(3);
    expect(screen.getByText('Spieleabend im Café')).toBeTruthy();
    expect(friends.getAll).toHaveBeenCalledTimes(1);
    expect(friends.getGoing).toHaveBeenCalledTimes(1);
  });

  it('…only for the same account: another one starts with the spinner', async () => {
    const first = await renderHub();
    first.unmount();
    slowServer();
    renderAgain({ id: 10, name: 'Jemand', avatar_url: '/media/x.webp' });
    expect(document.querySelector('.explore-spinner')).toBeTruthy();
    expect(screen.queryByText('Tim')).toBeNull();
  });

  it('the refresh underneath keeps the three drawn — a new draw only when one of them is gone', () => {
    const pick = vi.fn((list, n) => list.slice(0, n));
    const drawn = keepOrPick(null, FIVE, 3, pick);
    expect(drawn.map((f) => f.name)).toEqual(['Tim', 'Laura', 'Fynn']);
    // Same friends, fresh objects (a reload): the same three, with the new data.
    const fresh = FIVE.map((f) => ({ ...f, age: f.age + 1 }));
    const kept = keepOrPick(drawn, fresh, 3, pick);
    expect(kept.map((f) => f.name)).toEqual(['Tim', 'Laura', 'Fynn']);
    expect(kept[0]).toBe(fresh[0]);
    expect(pick).toHaveBeenCalledTimes(1);
    // Laura was removed: drawn anew.
    keepOrPick(kept, fresh.filter((f) => f.name !== 'Laura'), 3, pick);
    expect(pick).toHaveBeenCalledTimes(2);
  });

  it('a tap on a friend opens the profile', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    await renderHub();
    await click(screen.getByText('Laura'));
    expect(screen.getByText('PROFILE')).toBeTruthy();
    expect(where()).toBe('/user/22');
  });

  it('„Alle ansehen“ opens the whole list — the page as it was — and the arrow leads back', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    await renderHub({ going: [goingCard()], pending: [req(1, 'Lena')], sent: [sentReq(1, 'Oskar')] });
    await click(screen.getByRole('button', { name: 'Alle ansehen' }));
    expect(where()).toBe('/explore?tab=friends&view=all');
    // Everybody, with the place under the name; none of the new sections.
    for (const f of FIVE) expect(screen.getByText(f.name)).toBeTruthy();
    expect(document.querySelectorAll('.ef-friends-row')).toHaveLength(5);
    expect(screen.getAllByText('Wien')).toHaveLength(5);
    expect(screen.queryByText('Deine Freunde')).toBeNull();
    expect(screen.queryByText('Wo gehen deine Freunde hin? 🎉')).toBeNull();
    expect(document.getElementById('fh-requests')).toBeNull();
    expect(screen.queryByText('Lena')).toBeNull();
    // Heading, ⊕ and search are the same.
    expect(screen.getByRole('heading', { name: 'Friends' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Freunde hinzufügen' })).toBeTruthy();
    expect(screen.getByPlaceholderText('Nach Namen suchen…')).toBeTruthy();

    await click(screen.getByRole('button', { name: 'Zurück' }));
    expect(where()).toBe('/explore?tab=friends');
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Zurück' })).toBeNull();
  });

  it('Android\'s back key (one step back in the history) leads from the whole list to the new page', async () => {
    await renderHub();
    await click(screen.getByRole('button', { name: 'Alle ansehen' }));
    expect(where()).toBe('/explore?tab=friends&view=all');
    await click(screen.getByTestId('hardware-back'));
    expect(where()).toBe('/explore?tab=friends');
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
  });

  it('…also after a look at a profile from the whole list', async () => {
    await renderHub();
    await click(screen.getByRole('button', { name: 'Alle ansehen' }));
    await click(screen.getByText('Nora'));
    expect(where()).toBe('/user/24');
    await click(screen.getByTestId('hardware-back'));
    expect(where()).toBe('/explore?tab=friends&view=all');
    await click(screen.getByRole('button', { name: 'Zurück' }));
    expect(where()).toBe('/explore?tab=friends');
  });

  it('the whole list opened by a link: the arrow drops the view instead of leaving the app\'s history', async () => {
    await renderHub({ path: '/explore?tab=friends&view=all' });
    expect(document.querySelectorAll('.ef-friends-row')).toHaveLength(5);
    await click(screen.getByRole('button', { name: 'Zurück' }));
    expect(where()).toBe('/explore?tab=friends');
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
  });

  it('without friends: the empty state as before, and nothing to „Alle ansehen“', async () => {
    await renderHub({ friendList: [] });
    expect(screen.getByRole('heading', { name: 'Deine Freunde' })).toBeTruthy();
    expect(screen.getByText('Hier fehlen noch deine Freunde!')).toBeTruthy();
    expect(screen.getByText('Ihr wart schon gemeinsam unterwegs. Zeit, euch zu vernetzen!')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Alle ansehen' })).toBeNull();
  });

  // „Ihr wart schon gemeinsam unterwegs“ right above „Nimm bei deinem ersten
  // Treffen oder Event teil“ would contradict itself.
  it('without friends AND without a shared meetup: the empty state drops its second line', async () => {
    await renderHub({ friendList: [], people: { people: [], has_shared: false } });
    expect(screen.getByText('Hier fehlen noch deine Freunde!')).toBeTruthy();
    expect(screen.queryByText('Ihr wart schon gemeinsam unterwegs. Zeit, euch zu vernetzen!')).toBeNull();
    expect(screen.getByText('Nimm bei deinem ersten Treffen oder Event teil, um Vorschläge zu erhalten')).toBeTruthy();
  });

  it('fewer than three friends: all of them', async () => {
    await renderHub({ friendList: FIVE.slice(0, 2) });
    expect(shownNames().sort()).toEqual(['Laura', 'Tim']);
    expect(screen.getByRole('button', { name: 'Alle ansehen' })).toBeTruthy();
  });
});

// UI-Paket 30.11.2026: the old /friends page was the only place to remove a
// friend from the list — every row of „Alle ansehen“ has a menu for it now.
describe('Friends page — the menu of a row in „Alle ansehen“', () => {
  const openMenu = async (name) => {
    await renderHub({ path: '/explore?tab=friends&view=all' });
    await click(screen.getByRole('button', { name: `Optionen für ${name}` }));
    return screen.getByRole('dialog', { name });
  };

  it('every row has one; it offers „Nachricht senden“ and „Freund entfernen“', async () => {
    const sheet = await openMenu('Nora');
    expect(screen.getAllByRole('button', { name: /^Optionen für / })).toHaveLength(5);
    expect(within(sheet).getByRole('button', { name: 'Nachricht senden' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Freund entfernen' })).toBeTruthy();
    // Opening the menu is not opening the profile.
    expect(where()).toBe('/explore?tab=friends&view=all');
    await click(within(sheet).getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog', { name: 'Nora' })).toBeNull();
  });

  it('the three random friends of the page itself have no menu', async () => {
    await renderHub();
    expect(screen.queryByRole('button', { name: /^Optionen für / })).toBeNull();
  });

  it('„Nachricht senden“ opens the chat with that friend', async () => {
    const sheet = await openMenu('Nora');
    await click(within(sheet).getByRole('button', { name: 'Nachricht senden' }));
    expect(screen.getByText('DM')).toBeTruthy();
    expect(where()).toBe('/dm/24');
    expect(friends.remove).not.toHaveBeenCalled();
  });

  it('„Freund entfernen“ asks first — „Abbrechen“ removes nobody', async () => {
    const sheet = await openMenu('Nora');
    await click(within(sheet).getByRole('button', { name: 'Freund entfernen' }));
    expect(within(sheet).getByText('Nora wirklich aus deinen Freunden entfernen?')).toBeTruthy();
    expect(friends.remove).not.toHaveBeenCalled();
    await click(within(sheet).getByRole('button', { name: 'Abbrechen' }));
    expect(within(sheet).getByRole('button', { name: 'Freund entfernen' })).toBeTruthy();
    expect(friends.remove).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.ef-friends-row')).toHaveLength(5);
  });

  it('confirmed: the friendship API, the row leaves the list, the sheet closes', async () => {
    vi.mocked(friends.remove).mockResolvedValueOnce({ data: { message: 'Friend removed' } });
    const sheet = await openMenu('Nora');
    await click(within(sheet).getByRole('button', { name: 'Freund entfernen' }));
    await click(within(sheet).getByRole('button', { name: 'Entfernen' }));
    expect(friends.remove).toHaveBeenCalledTimes(1);
    expect(friends.remove).toHaveBeenCalledWith(24);
    expect(screen.queryByRole('dialog', { name: 'Nora' })).toBeNull();
    expect(screen.queryByText('Nora')).toBeNull();
    expect(document.querySelectorAll('.ef-friends-row')).toHaveLength(4);
    expect(toast.success).toHaveBeenCalledWith('Freund entfernt');
    // That person may be suggested again.
    expect(friends.getPeople).toHaveBeenCalledTimes(2);
    expect(where()).toBe('/explore?tab=friends&view=all');
  });

  it('already gone on the server (404): the row leaves all the same', async () => {
    vi.mocked(friends.remove).mockRejectedValueOnce({ response: { status: 404, data: { error: 'Friendship not found' } } });
    const sheet = await openMenu('Nora');
    await click(within(sheet).getByRole('button', { name: 'Freund entfernen' }));
    await click(within(sheet).getByRole('button', { name: 'Entfernen' }));
    expect(document.querySelectorAll('.ef-friends-row')).toHaveLength(4);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a failure keeps the friend and the sheet, and says so', async () => {
    vi.mocked(friends.remove).mockRejectedValueOnce({ response: { status: 500, data: { error: 'Interner Serverfehler' } } });
    const sheet = await openMenu('Nora');
    await click(within(sheet).getByRole('button', { name: 'Freund entfernen' }));
    await click(within(sheet).getByRole('button', { name: 'Entfernen' }));
    expect(toast.error).toHaveBeenCalledWith('Entfernen hat nicht geklappt. Bitte versuch es noch einmal.');
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Nora' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Entfernen' }).disabled).toBe(false);
    expect(document.querySelectorAll('.ef-friends-row')).toHaveLength(5);
  });
});

describe('Friends page — „Leute, die du kennen könntest“', () => {
  it('a card: picture, name with the age, „War mit dir bei Kochabend“ and „Anfrage senden“', async () => {
    await renderHub({ people: { people: [person(), person({ id: 32, name: 'Jonas', age: 23, event_name: 'Wanderung auf den Schneeberg', avatar_url: '/media/jonas.webp' })], has_shared: true } });
    expect(screen.getByRole('heading', { name: 'Leute, die du kennen könntest' })).toBeTruthy();
    const mara = cardOf('War mit dir bei Kochabend');
    expect(mara.querySelector('.fh-person-name').firstChild.textContent).toBe('Mara');
    expect(mara.querySelector('.fh-person-name sup').textContent).toBe('22');
    expect(mara.querySelector('.fh-person-av').textContent).toBe('M');
    expect(within(mara).getByRole('button', { name: 'Anfrage senden' })).toBeTruthy();
    const jonas = cardOf('War mit dir bei Wanderung auf den Schneeberg');
    expect(jonas.querySelector('.fh-person-av img').getAttribute('src')).toContain('jonas.webp');
  });

  it('„Anfrage senden“ is the one friendship flow — afterwards the card reads „Angefragt“', async () => {
    vi.mocked(friends.sendRequest).mockResolvedValueOnce({ data: { message: 'Friend request sent' } });
    await renderHub({ people: { people: [person(), person({ id: 32, name: 'Jonas' })], has_shared: true } });
    const mara = cardOf('Mara');
    await click(within(mara).getByRole('button', { name: 'Anfrage senden' }));
    expect(friends.sendRequest).toHaveBeenCalledTimes(1);
    expect(friends.sendRequest).toHaveBeenCalledWith(31);
    expect(within(cardOf('Mara')).getByText('Angefragt')).toBeTruthy();
    expect(within(cardOf('Mara')).queryByRole('button', { name: 'Anfrage senden' })).toBeNull();
    expect(within(cardOf('Jonas')).getByRole('button', { name: 'Anfrage senden' })).toBeTruthy();
  });

  it('the 6th request of the day: the „Tageslimit erreicht“ sheet, the card is back at „Anfrage senden“', async () => {
    vi.mocked(friends.sendRequest).mockRejectedValueOnce({ response: { status: 403, data: {
      code: 'DAILY_FRIEND_LIMIT', limit: 5, error: 'Du hast heute schon 5 Freundschaftsanfragen geschickt.' } } });
    await renderHub({ people: { people: [person()], has_shared: true } });
    await click(screen.getByRole('button', { name: 'Anfrage senden' }));
    expect(screen.getByRole('dialog', { name: 'Tageslimit erreicht' })).toBeTruthy();
    expect(screen.getByText(/Du hast heute schon 5 Leute angefragt/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Anfrage senden' })).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a failed request rolls the card back and says so', async () => {
    vi.mocked(friends.sendRequest).mockRejectedValueOnce({ response: { status: 500, data: { error: 'Interner Serverfehler' } } });
    await renderHub({ people: { people: [person()], has_shared: true } });
    await click(screen.getByRole('button', { name: 'Anfrage senden' }));
    expect(screen.getByRole('button', { name: 'Anfrage senden' })).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith('Anfrage konnte nicht gesendet werden.');
  });

  it('a tap on the person opens the profile', async () => {
    await renderHub({ people: { people: [person()], has_shared: true } });
    await click(screen.getByText('Mara'));
    expect(where()).toBe('/user/31');
    expect(friends.sendRequest).not.toHaveBeenCalled();
  });

  it('no shared meetup yet: Tina\'s sentence instead of the cards', async () => {
    await renderHub({ people: { people: [], has_shared: false } });
    expect(screen.getByRole('heading', { name: 'Leute, die du kennen könntest' })).toBeTruthy();
    expect(screen.getByText('Nimm bei deinem ersten Treffen oder Event teil, um Vorschläge zu erhalten')).toBeTruthy();
    expect(document.querySelector('.fh-person-card')).toBeNull();
  });

  it('shared meetups but nobody left to suggest, or a failed load: no section — the sentence would be wrong', async () => {
    const none = await renderHub({ people: { people: [], has_shared: true } });
    expect(screen.queryByText('Leute, die du kennen könntest')).toBeNull();
    expect(screen.queryByText(/Nimm bei deinem ersten Treffen/)).toBeNull();
    none.unmount();

    const failed = await renderHub({ people: new Error('down') });
    expect(screen.queryByText('Leute, die du kennen könntest')).toBeNull();
    expect(screen.queryByText(/Nimm bei deinem ersten Treffen/)).toBeNull();
    failed.unmount();

    // A server answer in the failure shape (200 with has_shared null).
    await renderHub({ people: { people: [], has_shared: null } });
    expect(screen.queryByText('Leute, die du kennen könntest')).toBeNull();
    expect(screen.getByText('Deine Freunde')).toBeTruthy();
  });
});

describe('Friends page — the sections and the search', () => {
  it('the order on the page: requests, where friends go, your friends, people you may know', async () => {
    await renderHub({
      pending: [req(1, 'Lena')], sent: [sentReq(1, 'Oskar')], going: [goingCard()],
      people: { people: [person()], has_shared: true },
    });
    const hub = document.querySelector('.fh');
    const order = [...hub.children].map((el) => el.querySelector('h3')?.textContent);
    expect(order).toEqual(['Anfragen', 'Wo gehen deine Freunde hin? 🎉', 'Deine Freunde', 'Leute, die du kennen könntest']);
    expect(friends.getGoing).toHaveBeenCalledTimes(1);
    expect(friends.getPeople).toHaveBeenCalledTimes(1);
    expect(friends.getPending).toHaveBeenCalledTimes(1);
    expect(friends.getSent).toHaveBeenCalledTimes(1);
    // The ⊕ sheet's own list is not loaded for the page.
    expect(friends.getSuggestions).not.toHaveBeenCalled();
  });

  it('a search replaces the sections while it is open', async () => {
    vi.mocked(users.search).mockResolvedValue({ data: [{ id: 4, name: 'Lena', friend_status: 'none' }] });
    await renderHub({ pending: [req(1, 'Lena')], going: [goingCard()] });
    fireEvent.change(screen.getByPlaceholderText('Nach Namen suchen…'), { target: { value: 'Len' } });
    expect(document.querySelector('.fh')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Nach Namen suchen…'), { target: { value: '' } });
    expect(document.querySelector('.fh')).toBeTruthy();
    expect(screen.getByText('Spieleabend im Café')).toBeTruthy();
    // …without loading the lists again.
    expect(friends.getGoing).toHaveBeenCalledTimes(1);
  });
});

// jsdom has no layout: what keeps the page from scrolling sideways is pinned
// on the declarations (cf. profileCardWidth.test.js).
describe('friends-hub.css — the card rows scroll in themselves', () => {
  const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../styles/friends-hub.css'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector) => {
    const m = css.match(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
    if (!m) throw new Error(`${selector} not found`);
    return Object.fromEntries(m[2].split(';').map((d) => d.trim()).filter(Boolean)
      .map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]));
  };

  it('the row is its own sideways scroller, snapping inside its 16px padding', () => {
    const rail = rule('.fh-rail');
    expect(rail['overflow-x']).toBe('auto');
    expect(rail.display).toBe('flex');
    expect(rail['scroll-snap-type']).toBe('x proximity');
    expect(rail['scroll-padding-inline']).toBe('16px');
    expect(rail.padding).toBe('0 16px 2px');
  });

  it('a card keeps its 140px — about two and a half in view at 390px — and never grows with a long name', () => {
    const card = rule('.fh-going-card,\n.fh-person-card');
    expect(card.flex).toBe('0 0 140px');
    expect(card['min-width']).toBe('0');
    expect(rule('.fh-going-name')['-webkit-line-clamp']).toBe('2');
    expect(rule('.fh-going-first')['text-overflow']).toBe('ellipsis');
    expect(rule('.fh-going-more')['flex-shrink']).toBe('0');
    expect(rule('.fh-person-with')['-webkit-line-clamp']).toBe('2');
  });

  it('„Alle ansehen“ is underlined, in the light lilac', () => {
    const link = rule('.fh-see-all');
    expect(link['text-decoration']).toBe('underline');
    expect(link.color).toBe('var(--fh-lilac)');
    expect(rule('.fh-people-empty').color).toBe('var(--fh-lilac)');
  });
});

// Test video 30.11.2026: in the whole list a place read now „Wien“, now
// „Wien, Österreich“, and rows without a place were built differently.
describe('Friends page — the whole list: the city only, every row alike', () => {
  it('„Wien, Österreich“ becomes „Wien“; a friend without a place keeps an empty line', async () => {
    await renderHub({
      path: '/explore?tab=friends&view=all',
      friendList: [
        friendRow(31, 'Tina', { location: 'Wien, Österreich' }),
        friendRow(32, 'Mouad', { location: 'Wien' }),
        friendRow(33, 'Yannick', { location: null }),
      ],
    });
    const subs = [...document.querySelectorAll('.ef-friends-row .ef-friends-bio')].map((n) => n.textContent);
    expect(subs).toEqual(['Wien', 'Wien', '\u00A0']);
    expect(screen.queryByText('Wien, Österreich')).toBeNull();
  });
});
