import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SocketContext } from '../context/SocketContext';
import { AuthContext } from '../context/AuthContext';

// A chat or group without a picture (UI-Paket 30.11.2026, Session C): no coral
// letter any more, but — the first that works — its own picture, an event's
// club picture, two to four members' faces, or a line symbol for its type on
// the app's purples. Every picture falls back to the next step on error. A
// direct chat keeps the person's initial. The faces come from ONE request for
// the whole chat list (utils/groupPreviews.js), never per row. Real German i18n.
vi.mock('../context/ToastContext', () => ({
  useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), showUndo: vi.fn() }),
}));
vi.mock('../hooks/useOnPullRefresh', () => ({ default: () => {} }));
vi.mock('../hooks/useChatViewport', () => ({ useChatViewport: () => {} }));
vi.mock('../hooks/useSwipeBack', () => ({ default: () => {} }));
vi.mock('../utils/api', () => ({
  groups: {
    getJoined: vi.fn(async () => ({ data: [] })),
    getAllRequests: vi.fn(async () => ({ data: [] })),
    getJoinedPreviews: vi.fn(async () => ({ data: {} })),
    getById: vi.fn(),
  },
  clubs: {},
  directMessages: { getConversations: vi.fn(async () => ({ data: [] })) },
  friends: { getPending: vi.fn(async () => ({ data: [] })) },
  messages: {
    get: vi.fn(async () => ({ data: { messages: [], has_more: false } })),
    markRead: vi.fn(() => Promise.resolve()),
  },
  upload: {},
}));

const { groups, directMessages } = await import('../utils/api');
const { GroupAvatar, ChatAvatar } = await import('../components/ChatAvatar');
const { avatarStage, avatarKind, fitsWhole, FIT_WHOLE_RATIO } = await import('../utils/groupAvatar');
const store = await import('../utils/groupPreviews');
const { ChatList } = await import('../pages/ChatList');
const { ChatPage } = await import('../pages/ChatPage');

const OWN = '/media/uploads/own.webp';
const CLUB = '/media/uploads/club.webp';
const face = (n) => ({ id: n, avatar_url: `/media/uploads/face${n}.webp` });
const FACES = [face(1), face(2), face(3), face(4)];

const ga = (root = document) => root.querySelector('.ga');
const stage = (root) => ga(root)?.dataset.stage;
const imgSrcs = (root = document) => [...root.querySelectorAll('.ga img')].map((i) => i.getAttribute('src'));

beforeEach(() => {
  store.resetGroupFaces();
  vi.mocked(groups.getJoined).mockReset().mockResolvedValue({ data: [] });
  vi.mocked(groups.getJoinedPreviews).mockReset().mockResolvedValue({ data: {} });
  vi.mocked(groups.getById).mockReset();
  vi.mocked(directMessages.getConversations).mockReset().mockResolvedValue({ data: [] });
  Element.prototype.scrollIntoView = vi.fn();
});

// A picture shown whole instead of cropped (test video 30.11.2026).
describe('fitsWhole — when a cover is fitted instead of cropped', () => {
  it('from a shape ratio of 1.5 on, either way round; unknown sizes never', () => {
    expect(FIT_WHOLE_RATIO).toBe(1.5);
    expect(fitsWhole(400, 400, 300, 150)).toBe(true);    // square logo, 2:1 card
    expect(fitsWhole(900, 300, 160, 160)).toBe(true);    // 3:1 banner, square
    expect(fitsWhole(400, 400, 300, 225)).toBe(false);   // square, 4:3: still fills
    expect(fitsWhole(1600, 900, 320, 180)).toBe(false);  // the same shape
    expect(fitsWhole(0, 0, 300, 150)).toBe(false);
    expect(fitsWhole(400, 400, 0, 0)).toBe(false);
  });
});

describe('avatarStage — the order', () => {
  it('own picture → the club\'s → the faces → the symbol', () => {
    expect(avatarStage({ type: 'event', image: OWN, clubImage: CLUB, members: FACES })).toEqual({ stage: 'image', url: OWN });
    expect(avatarStage({ type: 'event', image: null, clubImage: CLUB, members: FACES })).toEqual({ stage: 'club', url: CLUB });
    expect(avatarStage({ type: 'event', image: '', clubImage: '  ', members: FACES }))
      .toEqual({ stage: 'mosaic', faces: FACES.map((f) => f.avatar_url) });
    expect(avatarStage({ type: 'event' })).toEqual({ stage: 'symbol' });
  });

  it('what failed to load is skipped, step by step', () => {
    const g = { type: 'event', image: OWN, clubImage: CLUB, members: FACES.slice(0, 2) };
    expect(avatarStage(g, new Set([OWN]))).toEqual({ stage: 'club', url: CLUB });
    expect(avatarStage(g, new Set([OWN, CLUB])).stage).toBe('mosaic');
    expect(avatarStage(g, new Set([OWN, CLUB, FACES[0].avatar_url]))).toEqual({ stage: 'symbol' });
  });

  it('faces: two to four, without a picture or twice they do not count; one alone is the symbol', () => {
    const many = [...FACES, face(5), { id: 6, avatar_url: null }, face(1)];
    expect(avatarStage({ type: 'group', members: many }).faces).toHaveLength(4);
    expect(avatarStage({ type: 'group', members: [face(1), { id: 2, avatar_url: '' }] })).toEqual({ stage: 'symbol' });
    expect(avatarStage({ type: 'group', members: [face(1), face(1)] })).toEqual({ stage: 'symbol' });
    // Plain URLs work as well.
    expect(avatarStage({ type: 'group', members: ['/a.webp', '/b.webp'] })).toEqual({ stage: 'mosaic', faces: ['/a.webp', '/b.webp'] });
  });

  it('a club: its own picture or its symbol — never faces, never a club picture', () => {
    expect(avatarStage({ type: 'club', image: OWN, members: FACES }).stage).toBe('image');
    expect(avatarStage({ type: 'club', clubImage: CLUB, members: FACES })).toEqual({ stage: 'symbol' });
  });

  it('the kind of symbol: meetup, event, club — anything unknown is a meetup', () => {
    expect([avatarKind('group'), avatarKind('event'), avatarKind('club'), avatarKind(undefined)])
      .toEqual(['group', 'event', 'club', 'group']);
  });
});

describe('GroupAvatar', () => {
  it('its own picture, as the 320 px list file, with the name as alt', () => {
    render(<GroupAvatar name="Weihnachtsfeier" type="group" image={OWN} />);
    expect(stage()).toBe('image');
    expect(screen.getByAltText('Weihnachtsfeier')).toHaveAttribute('src', `${OWN}?size=thumb&v=2`);
  });

  it('every step falls back on error: own → club → faces → symbol', () => {
    render(<GroupAvatar name="Punsch Night" type="event" image={OWN} clubImage={CLUB} members={FACES.slice(0, 2)} />);
    fireEvent.error(screen.getByRole('img', { name: 'Punsch Night' }));
    expect(stage()).toBe('club');
    expect(imgSrcs()).toEqual([`${CLUB}?size=thumb&v=2`]);
    fireEvent.error(document.querySelector('.ga img'));
    expect(stage()).toBe('mosaic');
    expect(imgSrcs()).toEqual(['/media/uploads/face1.webp?size=thumb&v=2', '/media/uploads/face2.webp?size=thumb&v=2']);
    // One face dies → one left → a person is no group: the symbol.
    fireEvent.error(document.querySelectorAll('.ga-mosaic img')[1]);
    expect(stage()).toBe('symbol');
    expect(document.querySelector('[data-glyph="event"]')).toBeTruthy();
    expect(document.querySelector('.ga img')).toBeNull();
  });

  // Test video 30.11.2026: covers and avatars came late, an empty frame in
  // their place. Until the picture is there it shimmers; then it stops.
  it('a picture shimmers until it has loaded; a faded one leaves that to its frame', () => {
    const { unmount } = render(<GroupAvatar name="Weihnachtsfeier" type="group" image={OWN} />);
    const img = screen.getByAltText('Weihnachtsfeier');
    expect(img).toHaveClass('img-shimmer');
    expect(img).not.toHaveAttribute('data-loaded');
    fireEvent.load(img);
    expect(img).toHaveAttribute('data-loaded', '1');
    unmount();
    render(<GroupAvatar name="Laufclub" type="club" image={OWN} fade />);
    const faded = screen.getByAltText('Laufclub');
    expect(faded).toHaveClass('card-img-fade');
    expect(faded).not.toHaveClass('img-shimmer');
    fireEvent.load(faded);
    expect(faded).toHaveClass('loaded');
  });

  // Test video 30.11.2026: a square logo was pulled across a 2:1 card. A
  // picture far from its frame's shape is shown whole over a blurred copy.
  it('a cover far from its frame\'s shape is fitted whole over a blurred copy of itself', () => {
    const load = (picW, picH, boxW, boxH, props = {}) => {
      const r = render(<GroupAvatar name="Mr. Cashunt" type="club" image={OWN} size="fill" variant="cover" {...props} />);
      const img = screen.getByAltText('Mr. Cashunt');
      Object.defineProperty(img, 'naturalWidth', { value: picW, configurable: true });
      Object.defineProperty(img, 'naturalHeight', { value: picH, configurable: true });
      Object.defineProperty(img.parentElement, 'clientWidth', { value: boxW, configurable: true });
      Object.defineProperty(img.parentElement, 'clientHeight', { value: boxH, configurable: true });
      fireEvent.load(img);
      return r;
    };
    // A square logo in a 2:1 card: whole.
    let r = load(400, 400, 300, 150);
    expect(screen.getByAltText('Mr. Cashunt')).toHaveClass('ga-whole');
    const backdrop = r.container.querySelector('.ga-backdrop');
    expect(backdrop).toBeTruthy();
    expect(backdrop.style.backgroundImage).toContain(OWN);
    r.unmount();
    // A wide photo in the same card: cropped as before.
    r = load(1200, 600, 300, 150);
    expect(screen.getByAltText('Mr. Cashunt')).not.toHaveClass('ga-whole');
    expect(r.container.querySelector('.ga-backdrop')).toBeNull();
    r.unmount();
    // A small round avatar (no fill) never: its file is the square thumb.
    render(<GroupAvatar name="Mr. Cashunt" type="club" image={OWN} size={40} />);
    const small = screen.getByAltText('Mr. Cashunt');
    Object.defineProperty(small, 'naturalWidth', { value: 900, configurable: true });
    Object.defineProperty(small, 'naturalHeight', { value: 300, configurable: true });
    fireEvent.load(small);
    expect(small).not.toHaveClass('ga-whole');
  });

  it('a dead face is replaced by the next one while enough are left', () => {
    render(<GroupAvatar name="Laufen" type="group" members={FACES} />);
    expect(document.querySelectorAll('.ga-mosaic img')).toHaveLength(4);
    fireEvent.error(document.querySelectorAll('.ga-mosaic img')[0]);
    expect(stage()).toBe('mosaic');
    expect(document.querySelector('.ga-mosaic')).toHaveClass('ga-mosaic--3');
  });

  it('the mosaic layouts: 2 halves, 3 = one plus two, 4 = 2×2', () => {
    for (const n of [2, 3, 4]) {
      const { unmount } = render(<GroupAvatar name="X" type="group" members={FACES.slice(0, n)} />);
      expect(document.querySelector('.ga-mosaic')).toHaveClass(`ga-mosaic--${n}`);
      expect(document.querySelectorAll('.ga-mosaic img')).toHaveLength(n);
      unmount();
    }
  });

  it('the symbol: one line glyph per type on the purple — no letter, no coral', () => {
    for (const [type, glyph] of [['group', 'group'], ['event', 'event'], ['club', 'club']]) {
      const { unmount } = render(<GroupAvatar name="Bar-Hopping" type={type} />);
      expect(ga()).toHaveClass('ga--symbol', `ga--${glyph}`);
      expect(document.querySelector(`[data-glyph="${glyph}"]`)).toBeTruthy();
      expect(ga().textContent).toBe('');
      unmount();
    }
  });

  it('named for screen readers when it is no picture; decorative with label=""', () => {
    const { unmount } = render(<GroupAvatar name="Weihnachtsfeier" type="group" />);
    expect(screen.getByRole('img', { name: 'Weihnachtsfeier' })).toBe(ga());
    unmount();
    render(<GroupAvatar name="Weihnachtsfeier" type="group" label="" image={OWN} />);
    expect(ga()).toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelector('.ga img')).toHaveAttribute('alt', '');
  });

  it('size and shape: a number is px and a circle, fill takes the parent and its corners', () => {
    const { unmount } = render(<GroupAvatar name="X" type="group" size={46} />);
    expect(ga()).toHaveClass('ga--circle');
    expect(ga().style.width).toBe('46px');
    unmount();
    render(<GroupAvatar name="X" type="group" size="fill" />);
    expect(ga()).toHaveClass('ga--fill', 'ga--inherit');
    expect(ga().style.width).toBe('');
  });

  it('the file of the picture: cover = the uncropped card file, original = untouched', () => {
    const { unmount } = render(<GroupAvatar name="X" type="club" image={OWN} variant="cover" />);
    expect(imgSrcs()).toEqual([`${OWN}?size=chat`]);
    unmount();
    render(<GroupAvatar name="X" type="club" image={OWN} variant="original" />);
    expect(imgSrcs()).toEqual([OWN]);
  });

  it('a new picture after a dead one is tried again', () => {
    const { rerender } = render(<GroupAvatar name="X" type="group" image={OWN} />);
    fireEvent.error(document.querySelector('.ga img'));
    expect(stage()).toBe('symbol');
    rerender(<GroupAvatar name="X" type="group" image="/media/uploads/new.webp" />);
    expect(stage()).toBe('image');
    expect(imgSrcs()).toEqual(['/media/uploads/new.webp?size=thumb&v=2']);
  });
});

describe('ChatAvatar', () => {
  it('a group chat wears the type ring: coral for meetups and events, purple for clubs', () => {
    const { unmount } = render(<ChatAvatar name="Laufen" type="group" ring />);
    expect(ga()).toHaveClass('chat-avatar', 'chat-avatar--ring-group');
    unmount();
    const second = render(<ChatAvatar name="Punsch" type="event" ring />);
    expect(ga()).toHaveClass('chat-avatar--ring-group');
    second.unmount();
    render(<ChatAvatar name="Lauftreff" type="club" ring />);
    expect(ga()).toHaveClass('chat-avatar--ring-club');
  });

  it('a direct chat keeps the person: the photo, the initial without one or when it fails, no ring', () => {
    const { unmount } = render(<ChatAvatar name="lea" isDM image="/media/uploads/lea.webp" ring />);
    const photo = screen.getByAltText('lea');
    expect(photo).toHaveAttribute('src', '/media/uploads/lea.webp?size=thumb&v=2');
    expect(photo).toHaveClass('chat-avatar');
    expect(photo.className).not.toMatch(/ring/);
    fireEvent.error(photo);
    expect(document.querySelector('.chat-avatar-placeholder').textContent).toBe('L');
    unmount();
    render(<ChatAvatar name="Max" isDM />);
    expect(document.querySelector('.chat-avatar-placeholder').textContent).toBe('M');
    expect(ga()).toBeNull();
  });
});

describe('utils/groupPreviews — one shared answer', () => {
  it('the chat list asks once for all; a fresh answer is reused, a missing group asks again', async () => {
    groups.getJoinedPreviews.mockResolvedValue({ data: { 7: FACES.slice(0, 2) } });
    await store.ensureGroupFaces([7]);
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(1);
    expect(groups.getJoinedPreviews).toHaveBeenLastCalledWith();
    await store.ensureGroupFaces([7]);
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(1);
    expect(store.peekGroupFaces()[7]).toHaveLength(2);
    // A group the answer does not know (just joined): asked again — but not
    // twice within a few seconds.
    await store.ensureGroupFaces([7, 9]);
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 6_000);
    await store.ensureGroupFaces([7, 9]);
    vi.useRealTimers();
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(2);
    // Pull-to-refresh forces it.
    await store.ensureGroupFaces([7], { force: true });
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(3);
  });

  it('another view asks only for its unknown ids, each once', async () => {
    groups.getJoinedPreviews.mockResolvedValue({ data: { 5: FACES.slice(0, 3) } });
    await store.ensureGroupFaces([5, 6], { narrow: true });
    expect(groups.getJoinedPreviews).toHaveBeenLastCalledWith(['5', '6']);
    expect(store.peekGroupFaces()[5]).toHaveLength(3);
    // 5 is known, 6 was asked a moment ago (not a member there): nothing.
    await store.ensureGroupFaces([5, 6], { narrow: true });
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(1);
  });

  it('a failed request keeps what was known — the avatars show their symbol, nothing throws', async () => {
    groups.getJoinedPreviews.mockResolvedValueOnce({ data: { 7: FACES } });
    await store.ensureGroupFaces([7]);
    groups.getJoinedPreviews.mockRejectedValueOnce(new Error('offline'));
    await expect(store.ensureGroupFaces([7], { force: true })).resolves.toBeTruthy();
    expect(store.peekGroupFaces()[7]).toHaveLength(4);
  });

  it('a request that throws at once leaves nothing stuck — the next one asks again', async () => {
    groups.getJoinedPreviews.mockImplementationOnce(() => { throw new TypeError('not a function'); });
    await expect(store.ensureGroupFaces([7])).resolves.toEqual({});
    groups.getJoinedPreviews.mockResolvedValueOnce({ data: { 7: FACES } });
    await store.ensureGroupFaces([7]);
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(2);
    expect(store.peekGroupFaces()[7]).toHaveLength(4);
  });

  it('an account change forgets the faces — a late answer for the old account is dropped', async () => {
    groups.getJoinedPreviews.mockResolvedValueOnce({ data: { 7: FACES } });
    await store.ensureGroupFaces([7]);
    expect(store.peekGroupFaces()[7]).toHaveLength(4);
    let late;
    groups.getJoinedPreviews.mockImplementationOnce(() => new Promise((r) => { late = r; }));
    const pending = store.ensureGroupFaces([7], { force: true });
    await waitFor(() => expect(typeof late).toBe('function')); // the request is out
    store.resetGroupFaces();
    expect(store.peekGroupFaces()).toEqual({});
    late({ data: { 7: FACES } });
    await pending;
    expect(store.peekGroupFaces()).toEqual({});
    // The next account asks afresh.
    groups.getJoinedPreviews.mockResolvedValueOnce({ data: { 9: FACES.slice(0, 2) } });
    await store.ensureGroupFaces([9]);
    expect(Object.keys(store.peekGroupFaces())).toEqual(['9']);
  });

  it('needsGroupFaces: no own picture, no club picture, no club', () => {
    expect(store.needsGroupFaces({ type: 'group' })).toBe(true);
    expect(store.needsGroupFaces({ type: 'event', clubImage: CLUB })).toBe(false);
    expect(store.needsGroupFaces({ type: 'group', image: OWN })).toBe(false);
    expect(store.needsGroupFaces({ type: 'club' })).toBe(false);
  });
});

// ── The same picture everywhere (Tobi: „Überall, wo heute ein Buchstabe steht“)
describe('the cards wear the same picture', () => {
  it('a community card without a cover: the club symbol, no letter of the category', async () => {
    const { CommunityCard } = await import('../components/CommunityCard');
    render(<CommunityCard community={{ id: 3, name: 'Brettspiel-Runde', category: 'Spiele', image_url: null, members_count: 4 }} />);
    const cover = document.querySelector('.card-photo-grid .ga');
    expect(cover.dataset.stage).toBe('symbol');
    expect(cover.querySelector('[data-glyph="club"]')).toBeTruthy();
    expect(cover.textContent).toBe('');
  });

  it('a community card with a cover: the uncropped card file, fading in', async () => {
    const { CommunityCard } = await import('../components/CommunityCard');
    render(<CommunityCard community={{ id: 3, name: 'Brettspiel-Runde', image_url: OWN, members_count: 4 }} />);
    const img = document.querySelector('.card-photo-grid img');
    expect(img).toHaveAttribute('src', `${OWN}?size=chat`);
    expect(img).toHaveClass('card-img-fade');
  });

  it('a club in the Gruppen feed card: its cover, else the club symbol', async () => {
    const { GroupCard } = await import('../components/GroupCard');
    const club = { id: 4, name: 'Lauftreff', category: 'Sport', type: 'club', members_count: 30, image_url: null };
    const { unmount } = render(<MemoryRouter><GroupCard group={club} /></MemoryRouter>);
    expect(document.querySelector('.card-club-full-image .ga').dataset.stage).toBe('symbol');
    expect(document.querySelector('.card-club-full-image .avatar-placeholder')).toBeNull();
    unmount();
    render(<MemoryRouter><GroupCard group={{ ...club, image_url: OWN }} /></MemoryRouter>);
    expect(document.querySelector('.card-club-full-image img')).toHaveAttribute('src', `${OWN}?size=chat`);
  });
});

// ── In the screens ────────────────────────────────────────────────────────
const row = (o) => ({
  role: 'member', last_message: 'Hallo', last_message_type: 'text', unread_count: 0,
  last_message_time: '2026-11-29T10:00:00Z', image_url: null, parent_club_image: null, ...o,
});

const renderList = async (rows, url = '/chats') => {
  groups.getJoined.mockResolvedValue({ data: rows });
  render(
    <SocketContext.Provider value={{ socket: null, isConnected: false }}>
      <MemoryRouter initialEntries={[url]}>
        <Routes><Route path="/chats" element={<ChatList />} /></Routes>
      </MemoryRouter>
    </SocketContext.Provider>,
  );
  await act(async () => {});
};
const rowOf = (name) => [...document.querySelectorAll('.chat-item')]
  .find((r) => r.querySelector('.chat-name')?.textContent === name);

describe('ChatList — the rows', () => {
  it('own picture, the club\'s for an event, the symbol, and the faces fade in from ONE request', async () => {
    let answer;
    groups.getJoinedPreviews.mockImplementation(() => new Promise((r) => { answer = r; }));
    await renderList([
      row({ id: 1, name: 'Mit Bild', type: 'group', image_url: OWN }),
      row({ id: 2, name: 'Club-Event', type: 'event', parent_club_id: 9, parent_club_image: CLUB }),
      row({ id: 3, name: 'Weihnachtsfeier', type: 'group' }),
      row({ id: 4, name: 'Lauftreff', type: 'club' }),
      row({ id: 5, name: 'Event ohne alles', type: 'event', parent_club_id: 8 }),
    ]);
    expect(imgSrcs(rowOf('Mit Bild'))).toEqual([`${OWN}?size=thumb&v=2`]);
    expect(stage(rowOf('Club-Event'))).toBe('club');
    expect(imgSrcs(rowOf('Club-Event'))).toEqual([`${CLUB}?size=thumb&v=2`]);
    // The list is there at once — with symbols, before the faces arrive.
    expect(stage(rowOf('Weihnachtsfeier'))).toBe('symbol');
    expect(stage(rowOf('Lauftreff'))).toBe('symbol');
    expect(ga(rowOf('Lauftreff'))).toHaveClass('chat-avatar--ring-club');
    expect(ga(rowOf('Weihnachtsfeier'))).toHaveClass('chat-avatar--ring-group');
    // One request for every row that needs faces — never one per row.
    expect(groups.getJoinedPreviews).toHaveBeenCalledTimes(1);
    expect(groups.getJoinedPreviews).toHaveBeenCalledWith();
    await act(async () => { answer({ data: { 3: FACES.slice(0, 3), 5: [face(1)] } }); });
    await waitFor(() => expect(stage(rowOf('Weihnachtsfeier'))).toBe('mosaic'));
    expect(rowOf('Weihnachtsfeier').querySelector('.ga-mosaic')).toHaveClass('ga-mosaic--3');
    // One face only: still the symbol. A club never gets faces.
    expect(stage(rowOf('Event ohne alles'))).toBe('symbol');
    expect(stage(rowOf('Lauftreff'))).toBe('symbol');
  });

  it('no row without a picture → no request at all', async () => {
    await renderList([
      row({ id: 1, name: 'Mit Bild', type: 'group', image_url: OWN }),
      row({ id: 4, name: 'Lauftreff', type: 'club' }),
    ]);
    expect(groups.getJoinedPreviews).not.toHaveBeenCalled();
  });

  it('a direct chat keeps the person\'s initial', async () => {
    directMessages.getConversations.mockResolvedValue({ data: [{
      other_user_id: 77, other_user_name: 'lea', other_user_avatar: null,
      last_message_text: 'Hi', last_message_at: '2026-11-29T11:00:00Z', unread_count: 0,
    }] });
    await renderList([]);
    expect(rowOf('lea').querySelector('.chat-avatar-placeholder').textContent).toBe('L');
    expect(ga(rowOf('lea'))).toBeNull();
  });

  it('the hidden and the Verwalten rows use the same picture', async () => {
    groups.getJoinedPreviews.mockResolvedValue({ data: { 3: FACES.slice(0, 2) } });
    await renderList([
      row({ id: 3, name: 'Weihnachtsfeier', type: 'group', role: 'owner', archived: true }),
    ], '/chats?tab=verwalten');
    await waitFor(() => expect(stage(rowOf('Weihnachtsfeier'))).toBe('mosaic'));
    expect(ga(rowOf('Weihnachtsfeier'))).toHaveClass('chat-avatar--ring-group');
  });
});

describe('ChatPage — the header', () => {
  const renderChat = async (group) => {
    groups.getById.mockResolvedValueOnce({ data: { id: 5, owner_id: 2, members_count: 4, my_role: 'member', ...group } });
    const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
    render(
      <AuthContext.Provider value={{ user: { id: 1, name: 'Ann' } }}>
        <SocketContext.Provider value={{ socket, isConnected: true }}>
          <MemoryRouter initialEntries={['/chat/5']}>
            <Routes><Route path="/chat/:groupId" element={<ChatPage />} /></Routes>
          </MemoryRouter>
        </SocketContext.Provider>
      </AuthContext.Provider>,
    );
    await act(async () => {});
  };
  const header = () => document.querySelector('.chat-page-header');

  it('without a picture it used to show nothing — now the symbol, then this group\'s faces (?ids=)', async () => {
    groups.getJoinedPreviews.mockResolvedValue({ data: { 5: FACES.slice(0, 2) } });
    await renderChat({ name: 'Spieleabend', type: 'group', image_url: null });
    await waitFor(() => expect(stage(header())).toBe('mosaic'));
    expect(groups.getJoinedPreviews).toHaveBeenCalledWith(['5']);
    expect(ga(header())).toHaveClass('chat-page-avatar');
    expect(ga(header()).className).not.toMatch(/ring/);
  });

  it('an event without a picture shows its club\'s; nothing more is asked', async () => {
    await renderChat({ name: 'Punsch Night', type: 'event', image_url: null, parent_club_id: 9, parent_club_image: CLUB });
    expect(stage(header())).toBe('club');
    expect(imgSrcs(header())).toEqual([`${CLUB}?size=thumb&v=2`]);
    expect(groups.getJoinedPreviews).not.toHaveBeenCalled();
  });

  it('its own picture still opens the group page', async () => {
    await renderChat({ name: 'Spieleabend', type: 'group', image_url: OWN });
    expect(screen.getByAltText('Spieleabend')).toHaveAttribute('src', `${OWN}?size=thumb&v=2`);
    expect(ga(header())).toHaveClass('ga--button');
  });
});
