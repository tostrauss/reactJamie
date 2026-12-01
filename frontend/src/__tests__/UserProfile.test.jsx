import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuthContext } from '../context/AuthContext';

// Someone else's profile (pages/UserProfile.jsx), test video 01.12.2026:
// placeholders in the shape of the page while it loads instead of a spinner
// on an empty page.

vi.mock('../utils/api', () => ({
  default: { post: vi.fn() },
  users: { getById: vi.fn(), getHallOfFame: vi.fn() },
  friends: {
    getStatus: vi.fn(), sendRequest: vi.fn(), respondRequest: vi.fn(), remove: vi.fn(),
    block: vi.fn(), unblock: vi.fn(), getPending: vi.fn(),
  },
}));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), showUndo: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));

const { users, friends } = await import('../utils/api');
const { default: UserProfile } = await import('../pages/UserProfile');

const ME = { id: 1, name: 'Tobi', is_admin: false };
const LINUS = {
  id: 33, name: 'Linus', age: 27, location: 'Wien', avatar_url: '/media/uploads/linus.webp',
  photos: [], interests: ['Kaffee', 'Tennis', 'Kino'], bio: 'Hi', pinnwand: [], attendance_step: 0,
};

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

const renderProfile = ({ user = ME, entries = ['/home', '/user/33'] } = {}) => render(
  <AuthContext.Provider value={{ user }}>
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <Routes>
        <Route path="/home" element={<p>Startseite</p>} />
        <Route path="/user/:id" element={<UserProfile />} />
        <Route path="/dm/:id" element={<p>DM-Seite</p>} />
      </Routes>
    </MemoryRouter>
  </AuthContext.Provider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  users.getHallOfFame.mockResolvedValue({ data: [] });
  friends.getStatus.mockResolvedValue({ data: { status: 'none' } });
});

describe('UserProfile — loading', () => {
  it('shows placeholders in the shape of the page, not a spinner: photo, name row, three interests, the button', async () => {
    const load = deferred();
    users.getById.mockReturnValue(load.promise);
    const { container } = renderProfile();

    const skel = screen.getByTestId('user-profile-skeleton');
    expect(container.querySelector('.up-spinner')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Laden...');
    expect(skel.querySelector('.up-hero .up-skel-fill')).toBeTruthy();
    expect(skel.querySelectorAll('.up-identity .skeleton')).toHaveLength(2);
    expect(skel.querySelectorAll('.up-tags .up-skel-pill')).toHaveLength(3);
    expect(skel.querySelectorAll('.up-footer .up-skel-cta')).toHaveLength(1);

    await act(async () => { load.resolve({ data: { ...LINUS } }); });
    expect(screen.queryByTestId('user-profile-skeleton')).toBeNull();
    expect(container.querySelector('.skeleton')).toBeNull();
    expect(screen.getByText('Tennis')).toBeInTheDocument();
  });

  it('the back button already works while it loads', () => {
    users.getById.mockReturnValue(new Promise(() => {}));
    renderProfile();
    fireEvent.click(screen.getByRole('button', { name: 'Zurück' }));
    expect(screen.getByText('Startseite')).toBeInTheDocument();
  });
});

// Test video 01.12.2026: „Nachricht senden“, „Freund entfernen“, „Nutzer
// melden“ and „Blockieren“ stood over the capsule and took a third of the
// screen. Now ONE main action stays in the footer per state; everything else
// is in the ⋯ menu at the top right of the photo. No way may get lost, and
// „Nutzer melden“ / „Blockieren“ stay two taps away on every profile (store
// rule).
describe('UserProfile — one main action, the rest in the ⋯ menu', () => {
  const mainAction = (container) => {
    const buttons = [...container.querySelectorAll('.up-footer button')];
    expect(buttons).toHaveLength(1);
    return buttons[0];
  };
  const openMenu = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Optionen für Linus' }));
    return screen.getByRole('dialog', { name: 'Linus' });
  };
  const entries = (sheet) => [...sheet.querySelectorAll('.fh-menu-item')].map((b) => b.textContent.trim());

  const show = async (status, { user = ME } = {}) => {
    users.getById.mockResolvedValue({ data: { ...LINUS } });
    friends.getStatus.mockResolvedValue({ data: status });
    const view = renderProfile({ user });
    await screen.findByText('Tennis');
    await act(async () => {});
    return view;
  };

  it('no friend: „+ Freundschaftsanfrage“; menu: melden, blockieren', async () => {
    const { container } = await show({ status: 'none' });
    expect(mainAction(container)).toHaveTextContent('+ Freundschaftsanfrage');
    expect(entries(openMenu())).toEqual(['Nutzer melden', 'Blockieren']);
  });

  it('request sent: „Anfrage gesendet ✓“ (inactive); menu: melden, blockieren', async () => {
    const { container } = await show({ status: 'pending', friendship_id: 5, is_requester: true });
    expect(mainAction(container)).toHaveTextContent('Anfrage gesendet ✓');
    expect(mainAction(container)).toBeDisabled();
    expect(entries(openMenu())).toEqual(['Nutzer melden', 'Blockieren']);
  });

  it('request received: „Anfrage annehmen“; „Anfrage ablehnen“ moved into the menu and still works', async () => {
    friends.respondRequest.mockResolvedValue({ data: {} });
    const { container } = await show({ status: 'pending', friendship_id: 5, is_requester: false });
    expect(mainAction(container)).toHaveTextContent('Anfrage annehmen');
    expect(entries(openMenu())).toEqual(['Anfrage ablehnen', 'Nutzer melden', 'Blockieren']);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Anfrage ablehnen' })); });
    expect(friends.respondRequest).toHaveBeenCalledWith(5, 'reject');
    expect(screen.queryByRole('dialog', { name: 'Linus' })).toBeNull();
    expect(mainAction(container)).toHaveTextContent('+ Freundschaftsanfrage');
  });

  it('accepting turns the main action into „Nachricht senden“', async () => {
    friends.respondRequest.mockResolvedValue({ data: {} });
    const { container } = await show({ status: 'pending', friendship_id: 5, is_requester: false });
    await act(async () => { fireEvent.click(mainAction(container)); });
    expect(friends.respondRequest).toHaveBeenCalledWith(5, 'accept');
    expect(mainAction(container)).toHaveTextContent('Nachricht senden');
  });

  it('friend: „Nachricht senden“; the menu has all three — „Freund entfernen“, melden, blockieren', async () => {
    const { container } = await show({ status: 'accepted', friendship_id: 5, is_requester: false });
    expect(mainAction(container)).toHaveTextContent('Nachricht senden');
    expect(entries(openMenu())).toEqual(['Freund entfernen', 'Nutzer melden', 'Blockieren']);
    fireEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog', { name: 'Linus' })).toBeNull();
    fireEvent.click(mainAction(container));
    expect(screen.getByText('DM-Seite')).toBeInTheDocument();
  });

  it('„Freund entfernen“ asks first, then removes, and the main action follows', async () => {
    friends.remove.mockResolvedValue({ data: {} });
    const { container } = await show({ status: 'accepted', friendship_id: 5, is_requester: false });
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Freund entfernen' }));
    expect(screen.getByText('Linus wirklich aus deinen Freunden entfernen?')).toBeInTheDocument();
    expect(friends.remove).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Entfernen' })); });
    expect(friends.remove).toHaveBeenCalledWith(33);
    expect(screen.queryByRole('dialog', { name: 'Linus' })).toBeNull();
    expect(mainAction(container)).toHaveTextContent('+ Freundschaftsanfrage');
  });

  it('blocked by me: „Blockierung aufheben“; menu: melden only', async () => {
    const { container } = await show({ status: 'blocked', blocked_by_me: true, friendship_id: 5 });
    expect(mainAction(container)).toHaveTextContent('Blockierung aufheben');
    expect(entries(openMenu())).toEqual(['Nutzer melden']);
  });

  it('app admin: the friend request stays the main action, the DM to anyone is in the menu', async () => {
    const { container } = await show({ status: 'none' }, { user: { ...ME, is_admin: true } });
    expect(mainAction(container)).toHaveTextContent('+ Freundschaftsanfrage');
    expect(entries(openMenu())).toEqual(['Nachricht senden', 'Nutzer melden', 'Blockieren']);
    fireEvent.click(screen.getByRole('button', { name: 'Nachricht senden' }));
    expect(screen.getByText('DM-Seite')).toBeInTheDocument();
  });

  it('own profile: off to /profile, no menu of its own', async () => {
    users.getById.mockResolvedValue({ data: { ...LINUS, id: 1 } });
    render(
      <AuthContext.Provider value={{ user: ME }}>
        <MemoryRouter initialEntries={['/user/1']}>
          <Routes>
            <Route path="/profile" element={<p>Eigenes Profil</p>} />
            <Route path="/user/:id" element={<UserProfile />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByText('Eigenes Profil')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Optionen für/ })).toBeNull();
  });

  const STATES = [
    ['no friend', { status: 'none' }],
    ['request sent', { status: 'pending', friendship_id: 5, is_requester: true }],
    ['request received', { status: 'pending', friendship_id: 5, is_requester: false }],
    ['friend', { status: 'accepted', friendship_id: 5 }],
  ];

  it.each([...STATES, ['blocked by me', { status: 'blocked', blocked_by_me: true, friendship_id: 5 }]])(
    '%s: „Nutzer melden“ is two taps away (⋯, then the entry)', async (_label, status) => {
      await show(status);
      openMenu();
      fireEvent.click(screen.getByRole('button', { name: 'Nutzer melden' }));
      expect(screen.queryByRole('dialog', { name: 'Linus' })).toBeNull();
      expect(screen.getByText('Nutzer melden')).toBeInTheDocument(); // the report form's title
    },
  );

  it.each(STATES)('%s: „Blockieren“ is two taps away and still asks before it blocks', async (_label, status) => {
    friends.block.mockResolvedValue({ data: {} });
    const { container } = await show(status);
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Blockieren' }));
    expect(screen.getByText('Linus blockieren?')).toBeInTheDocument();
    expect(friends.block).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ja, blockieren' })); });
    expect(friends.block).toHaveBeenCalledWith(33);
    expect(mainAction(container)).toHaveTextContent('Blockierung aufheben');
  });
});
