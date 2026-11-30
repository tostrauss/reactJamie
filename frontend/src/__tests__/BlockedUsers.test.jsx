import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import BlockedUsers from '../pages/BlockedUsers';

// Einstellungen → Blockierte Nutzer, rebuilt 30.11.2026 (UI-Paket aus Tobis
// Testvideo): skeleton while loading, rows like the friends list with
// „Blockiert am …“, an empty state without emoji, an own error state with
// „Erneut versuchen“, and „Aufheben“ with an undo toast.

vi.mock('../utils/api', () => ({
  friends: { getBlocked: vi.fn(), unblock: vi.fn(), block: vi.fn() },
}));

// Toast records its calls; the undo callback is taken from showUndo's call.
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), showUndo: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));

// The page reads only isOnline; flipped per test, picked up on a rerender.
const network = vi.hoisted(() => ({ isOnline: true }));
vi.mock('../context/NetworkContext', () => ({ useNetwork: () => network }));

import { friends } from '../utils/api';

const YEAR = new Date().getFullYear();
// The server's order: newest block first.
const ROWS = [
  { friendship_id: 30, id: 11, name: 'Anna', age: 27, avatar_url: null, blocked_at: `${YEAR}-03-15T10:00:00.000Z` },
  { friendship_id: 20, id: 12, name: 'Ben', age: 31, avatar_url: '/media/uploads/ben.webp', blocked_at: `${YEAR}-02-01T10:00:00.000Z` },
  { friendship_id: 10, id: 13, name: 'Cleo', age: null, avatar_url: null, blocked_at: `${YEAR - 1}-10-02T10:00:00.000Z` },
];

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const page = (entries) => (
  <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
    <Routes>
      <Route path="/settings" element={<p>Einstellungen-Seite</p>} />
      <Route path="/profile" element={<p>Profil-Seite</p>} />
      <Route path="/blocked" element={<BlockedUsers />} />
    </Routes>
  </MemoryRouter>
);
const renderPage = (entries = ['/settings', '/blocked']) => {
  const view = render(page(entries));
  return { ...view, rerenderPage: () => view.rerender(page(entries)) };
};

const unblockButton = (name) => screen.getByRole('button', { name: `Blockierung von ${name} aufheben` });
// Names in the order the rows stand, read off the „Aufheben“ buttons.
const order = () => screen.queryAllByRole('button', { name: /^Blockierung von .+ aufheben$/ })
  .map(b => b.getAttribute('aria-label').replace(/^Blockierung von (.+) aufheben$/, '$1'));
const undoOf = (call) => toast.showUndo.mock.calls[call][1];

beforeEach(() => {
  vi.clearAllMocks();
  network.isOnline = true;
});

describe('BlockedUsers — loading, empty, error', () => {
  it('skeleton rows while loading, then the rows newest first: name, age, „Blockiert am …“, the name no link', async () => {
    const load = deferred();
    friends.getBlocked.mockReturnValue(load.promise);
    const { container } = renderPage();

    expect(screen.getByRole('heading', { level: 1, name: 'Blockierte Nutzer' })).toBeInTheDocument();
    expect(container.querySelectorAll('.skeleton').length).toBeGreaterThan(0);
    expect(screen.getByRole('status')).toHaveTextContent('Laden...');
    expect(screen.queryByText('Du hast niemanden blockiert.')).not.toBeInTheDocument();

    await act(async () => { load.resolve({ data: ROWS }); });
    expect(container.querySelector('.skeleton')).toBeNull();
    expect(order()).toEqual(['Anna', 'Ben', 'Cleo']);
    expect(screen.getByText('Blockiert am 15.03.')).toBeInTheDocument();
    expect(screen.getByText('Blockiert am 01.02.')).toBeInTheDocument();
    // A block from an earlier year carries the year.
    expect(screen.getByText(`Blockiert am 02.10.${YEAR - 1}`)).toBeInTheDocument();
    expect(screen.getByLabelText('Alter 27')).toBeInTheDocument();
    // A blocked person's profile is always 404 — so no link to it.
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(unblockButton('Anna')).toHaveTextContent('Aufheben');
    expect(unblockButton('Anna')).toHaveAttribute('type', 'button');
    expect(container.querySelector('[style]')).toBeNull(); // no inline styles left
  });

  it('avatar through thumbUrl; a broken picture falls back to the first letter', async () => {
    friends.getBlocked.mockResolvedValue({ data: ROWS });
    const { container } = renderPage();
    await screen.findByText('Ben');
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', '/media/uploads/ben.webp?size=thumb&v=2');
    fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('B')).toBeInTheDocument();
  });

  it('nobody blocked: the friends page\'s empty state, no emoji, no buttons', async () => {
    friends.getBlocked.mockResolvedValue({ data: [] });
    const { container } = renderPage();
    expect(await screen.findByText('Du hast niemanden blockiert.')).toBeInTheDocument();
    expect(screen.getByText('Personen, die du blockierst, erscheinen hier. Du kannst die Blockierung jederzeit aufheben.')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(order()).toEqual([]);
    expect(container.querySelector('[style]')).toBeNull();
  });

  it('a list that cannot be loaded gets its own state with „Erneut versuchen“ — never the empty text', async () => {
    friends.getBlocked
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({ data: ROWS });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Liste konnte nicht geladen werden');
    expect(screen.queryByText('Du hast niemanden blockiert.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('Anna')).toBeInTheDocument();
    expect(friends.getBlocked).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reloads when the page becomes visible again; a failed reload keeps the list', async () => {
    friends.getBlocked
      .mockResolvedValueOnce({ data: ROWS })
      .mockResolvedValueOnce({ data: [ROWS[0], ROWS[2]] }) // Ben lifted on another device
      .mockRejectedValueOnce(new Error('Network Error'));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      renderPage();
      await screen.findByText('Ben');
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await waitFor(() => expect(order()).toEqual(['Anna', 'Cleo']));

      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(friends.getBlocked).toHaveBeenCalledTimes(3);
      expect(order()).toEqual(['Anna', 'Cleo']);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      visibility.mockRestore();
    }
  });

  it('the back button goes back; opened cold on /blocked it leads to the settings', async () => {
    friends.getBlocked.mockResolvedValue({ data: [] });
    const first = renderPage(['/profile', '/blocked']);
    fireEvent.click(await screen.findByRole('button', { name: 'Zurück' }));
    expect(await screen.findByText('Profil-Seite')).toBeInTheDocument();
    first.unmount();

    renderPage(['/blocked']);
    fireEvent.click(await screen.findByRole('button', { name: 'Zurück' }));
    expect(await screen.findByText('Einstellungen-Seite')).toBeInTheDocument();
  });
});

describe('BlockedUsers — Aufheben', () => {
  beforeEach(() => {
    friends.getBlocked.mockResolvedValue({ data: ROWS });
    friends.block.mockResolvedValue({ data: { status: 'blocked' } });
  });

  it('takes the row away at once, offers „Rückgängig“ once the server confirmed; undo blocks again in the old place', async () => {
    const pending = deferred();
    friends.unblock.mockReturnValue(pending.promise);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Blockierung von Ben aufheben' }));

    expect(order()).toEqual(['Anna', 'Cleo']);
    expect(friends.unblock).toHaveBeenCalledWith(12);
    expect(toast.showUndo).not.toHaveBeenCalled(); // not before the server said yes

    await act(async () => { pending.resolve({ data: { status: 'none' } }); });
    expect(toast.showUndo).toHaveBeenCalledWith('Blockierung aufgehoben', expect.any(Function), 'Rückgängig', 6000);
    expect(toast.error).not.toHaveBeenCalled();

    await act(async () => { await undoOf(0)(); });
    expect(friends.block).toHaveBeenCalledWith(12);
    expect(order()).toEqual(['Anna', 'Ben', 'Cleo']);
    expect(screen.getByText('Blockiert am 01.02.')).toBeInTheDocument();
  });

  it('a failed unblock brings the row back in its place with the server\'s own text, no undo', async () => {
    friends.unblock.mockRejectedValue({ response: { status: 500, data: { error: 'Interner Serverfehler' } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Blockierung von Ben aufheben' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Interner Serverfehler'));
    expect(order()).toEqual(['Anna', 'Ben', 'Cleo']);
    expect(toast.showUndo).not.toHaveBeenCalled();
    expect(unblockButton('Ben')).toBeEnabled();
  });

  it('404 — lifted elsewhere already — counts as done: the row stays gone, the undo toast comes', async () => {
    friends.unblock.mockRejectedValue({ response: { status: 404, data: { error: 'Blockierung nicht gefunden' } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Blockierung von Anna aufheben' }));
    await waitFor(() => expect(toast.showUndo).toHaveBeenCalledWith(
      'Blockierung aufgehoben', expect.any(Function), 'Rückgängig', 6000));
    expect(order()).toEqual(['Ben', 'Cleo']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('several unblocks run side by side; each undo puts its own row back in its own place', async () => {
    const anna = deferred();
    const cleo = deferred();
    friends.unblock.mockImplementation((id) => (id === 11 ? anna.promise : cleo.promise));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Blockierung von Anna aufheben' }));
    fireEvent.click(unblockButton('Cleo'));
    expect(order()).toEqual(['Ben']);
    expect(friends.unblock.mock.calls).toEqual([[11], [13]]);

    await act(async () => { cleo.resolve({ data: {} }); });
    await act(async () => { anna.resolve({ data: {} }); });
    expect(toast.showUndo).toHaveBeenCalledTimes(2);

    await act(async () => { await undoOf(0)(); }); // Cleo's toast came first
    expect(order()).toEqual(['Ben', 'Cleo']);
    await act(async () => { await undoOf(1)(); });
    expect(order()).toEqual(['Anna', 'Ben', 'Cleo']);
    expect(friends.block.mock.calls).toEqual([[13], [11]]);
  });

  it('while „Rückgängig“ is on its way the row is back but locked — a tap sends nothing', async () => {
    friends.unblock.mockResolvedValue({ data: {} });
    const reblock = deferred();
    friends.block.mockReturnValue(reblock.promise);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Blockierung von Ben aufheben' }));
    await waitFor(() => expect(toast.showUndo).toHaveBeenCalledTimes(1));

    let undone;
    act(() => { undone = undoOf(0)(); });
    expect(order()).toEqual(['Anna', 'Ben', 'Cleo']);
    expect(unblockButton('Ben')).toBeDisabled();
    fireEvent.click(unblockButton('Ben'));
    expect(friends.unblock).toHaveBeenCalledTimes(1);

    await act(async () => { reblock.resolve({ data: {} }); await undone; });
    expect(unblockButton('Ben')).toBeEnabled();
  });

  it('„Rückgängig“ that fails takes the row away again and says so', async () => {
    friends.unblock.mockResolvedValue({ data: {} });
    friends.block.mockRejectedValue(new Error('Network Error')); // no response → own text
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Blockierung von Ben aufheben' }));
    await waitFor(() => expect(toast.showUndo).toHaveBeenCalledTimes(1));
    await act(async () => { await undoOf(0)(); });
    expect(order()).toEqual(['Anna', 'Cleo']);
    expect(toast.error).toHaveBeenCalledWith('Aktion fehlgeschlagen');
  });
});

describe('BlockedUsers — offline', () => {
  afterEach(() => { network.isOnline = true; });

  it('locks „Aufheben“ while offline and reloads the list once the network is back', async () => {
    network.isOnline = false;
    friends.getBlocked.mockResolvedValueOnce({ data: ROWS }).mockResolvedValueOnce({ data: [ROWS[1]] });
    const { rerenderPage } = renderPage();
    await screen.findByText('Anna');
    for (const name of ['Anna', 'Ben', 'Cleo']) expect(unblockButton(name)).toBeDisabled();
    fireEvent.click(unblockButton('Anna'));
    expect(friends.unblock).not.toHaveBeenCalled();

    network.isOnline = true;
    rerenderPage();
    await waitFor(() => expect(order()).toEqual(['Ben']));
    expect(unblockButton('Ben')).toBeEnabled();
  });

  it('offline with no list: the error state says why and locks „Erneut versuchen“', async () => {
    network.isOnline = false;
    friends.getBlocked.mockRejectedValue(new Error('Network Error'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Keine Internetverbindung');
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeDisabled();
  });
});
