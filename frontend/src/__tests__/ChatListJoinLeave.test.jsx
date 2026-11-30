import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SocketContext } from '../context/SocketContext';

// Video-Befunde 30.11.2026 (Tobi: Variante B): „Jenny hat die Gruppe
// verlassen 👋“ was a chat's preview and moved it up. The server's list skips
// join/leave lines (messages.system_kind) and sends joined_at; live, such a
// line neither replaces the preview nor moves the row nor counts as unread.
// JAMIE's nudges and real messages work as before. Real German i18n.
vi.mock('../context/ToastContext', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }) }));
vi.mock('../hooks/useOnPullRefresh', () => ({ default: () => {} }));
vi.mock('../utils/api', () => ({
  groups: { getJoined: vi.fn(), getAllRequests: vi.fn(async () => ({ data: [] })), getJoinedPreviews: vi.fn(async () => ({ data: {} })) },
  clubs: {},
  directMessages: { getConversations: vi.fn(async () => ({ data: [] })) },
  friends: { getPending: vi.fn(async () => ({ data: [] })) },
}));
const { groups } = await import('../utils/api');
const { ChatList } = await import('../pages/ChatList');

const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const older = {
  id: 1, name: 'Weihnachtsfeier', type: 'group', role: 'member', joined_at: ago(60 * 24 * 30),
  last_message: 'Freu mich!', last_message_type: 'text', last_message_sender: 'Tina',
  last_message_time: ago(120), unread_count: 0,
};
const justJoined = {
  id: 2, name: 'Spieleabend', type: 'group', role: 'member', joined_at: ago(1),
  last_message: null, last_message_type: null, last_message_time: null, unread_count: 0,
};
const busy = {
  id: 3, name: 'Laufen', type: 'group', role: 'member', joined_at: ago(60 * 24 * 60),
  last_message: 'Morgen 7 Uhr?', last_message_type: 'text', last_message_sender: 'Paul',
  last_message_time: ago(30), unread_count: 0,
};

const fakeSocket = () => {
  const handlers = {};
  return {
    handlers,
    on: vi.fn((ev, fn) => { handlers[ev] = fn; }),
    off: vi.fn(),
    emit: vi.fn(),
    connected: true,
  };
};
const renderList = async (socket = null) => {
  vi.mocked(groups.getJoined).mockResolvedValueOnce({ data: [older, justJoined, busy] });
  render(
    <SocketContext.Provider value={{ socket, isConnected: !!socket }}>
      <MemoryRouter initialEntries={['/chats']}>
        <Routes><Route path="/chats" element={<ChatList />} /></Routes>
      </MemoryRouter>
    </SocketContext.Provider>,
  );
  await act(async () => {});
};
const rowNames = () => [...document.querySelectorAll('.chat-item:not(.chat-item--skeleton) .chat-name')].map((n) => n.textContent);
const rowOf = (name) => [...document.querySelectorAll('.chat-item')].find((r) => r.querySelector('.chat-name')?.textContent === name);

describe('ChatList — join/leave lines are no news', () => {
  it('a chat with nothing but join lines sorts by when I joined it (joined_at): just joined comes first', async () => {
    await renderList();
    expect(rowNames()).toEqual(['Spieleabend', 'Laufen', 'Weihnachtsfeier']);
  });

  it('live: a leave line leaves preview, place and unread alone; a real message moves the chat up', async () => {
    const socket = fakeSocket();
    await renderList(socket);
    await act(async () => {
      socket.handlers.receive_message({
        group_id: 1, user_id: null, content: 'Jenny hat die Gruppe verlassen 👋', message_type: 'system', system_kind: 'leave',
      });
    });
    expect(rowNames()).toEqual(['Spieleabend', 'Laufen', 'Weihnachtsfeier']);
    expect(rowOf('Weihnachtsfeier').textContent).toContain('Freu mich!');
    expect(rowOf('Weihnachtsfeier').textContent).not.toContain('verlassen');
    expect(rowOf('Weihnachtsfeier').querySelector('.chat-unread, .unread-badge')).toBeNull();

    await act(async () => {
      socket.handlers.receive_message({ group_id: 1, user_name: 'Tina', content: 'Bin dabei', message_type: 'text' });
    });
    expect(rowNames()[0]).toBe('Weihnachtsfeier');
    expect(rowOf('Weihnachtsfeier').textContent).toContain('Bin dabei');
  });

  it('live: a JAMIE nudge still shows and moves the chat up, as before', async () => {
    const socket = fakeSocket();
    await renderList(socket);
    await act(async () => {
      socket.handlers.receive_message({ group_id: 1, user_id: null, content: 'Hallooo? Ist hier jemand? 👀', message_type: 'system' });
    });
    expect(rowNames()[0]).toBe('Weihnachtsfeier');
    expect(rowOf('Weihnachtsfeier').textContent).toContain('Hallooo? Ist hier jemand? 👀');
  });
});

// Test video 30.11.2026: in „Verwalten“ „Bearbeiten“ was bare grey text
// without any sign that it does something. Now a pill with a pencil; it opens
// the edit page, the row itself the group.
describe('ChatList — „Bearbeiten“ in Verwalten is a visible button', () => {
  it('a pill with a pencil that opens the edit page', async () => {
    vi.mocked(groups.getJoined).mockResolvedValueOnce({ data: [{ ...busy, role: 'owner', members_count: 8, max_members: 20 }] });
    const { getByRole, getByText } = render(
      <SocketContext.Provider value={{ socket: null, isConnected: false }}>
        <MemoryRouter initialEntries={['/chats?tab=verwalten']}>
          <Routes>
            <Route path="/chats" element={<ChatList />} />
            <Route path="/group/:id/edit" element={<p>EDIT PAGE</p>} />
            <Route path="/group/:id" element={<p>GROUP PAGE</p>} />
          </Routes>
        </MemoryRouter>
      </SocketContext.Provider>,
    );
    await act(async () => {});
    const edit = getByRole('button', { name: 'Bearbeiten' });
    expect(edit).toHaveClass('chat-owner-btn--manage');
    expect(edit.querySelector('svg')).toBeTruthy();
    await act(async () => { edit.click(); });
    expect(getByText('EDIT PAGE')).toBeTruthy();
  });
});
