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
