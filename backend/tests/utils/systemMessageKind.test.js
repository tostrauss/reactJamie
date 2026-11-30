import { describe, it, expect, vi, beforeEach } from 'vitest';

// Video-Befunde 30.11.2026 (Tobi: Variante B): the automatic join/leave lines
// carry messages.system_kind so the chat list's preview can skip them.
// postSystemMessage writes the kind, falls back to an unmarked line while the
// column does not exist yet (42703 — the deploy's migration runs after the
// server listens), and sends the kind along on the socket.
const state = { fail42703: false };
const queries = [];
vi.mock('../../src/config/database.js', () => ({
  default: {
    query: vi.fn(async (text, params) => {
      queries.push({ text, params });
      if (state.fail42703 && text.includes('system_kind')) {
        throw Object.assign(new Error('column "system_kind" does not exist'), { code: '42703' });
      }
      return { rows: [{ id: 77, group_id: params[0], user_id: null, content: params[1], message_type: 'system', created_at: 'now' }] };
    }),
  },
}));

const { postSystemMessage, SYSTEM_KIND, SYSTEM_TEXTS } = await import('../../src/utils/systemMessage.js');

const ioSpy = () => {
  const emit = vi.fn();
  return { io: { to: vi.fn(() => ({ emit })) }, emit };
};

beforeEach(() => {
  state.fail42703 = false;
  queries.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('postSystemMessage — the kind of a join/leave line', () => {
  it('a join line is written with system_kind \'join\' and sent with it', async () => {
    const { io, emit } = ioSpy();
    await postSystemMessage(5, SYSTEM_TEXTS.joined('Jenny'), io, { kind: SYSTEM_KIND.join });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toMatch(/INSERT INTO messages \(group_id, user_id, content, message_type, system_kind\)/);
    expect(queries[0].params).toEqual([5, 'Jenny ist der Gruppe beigetreten 🎉', 'join']);
    expect(emit).toHaveBeenCalledWith('receive_message', expect.objectContaining({ message_type: 'system', system_kind: 'join' }));
  });

  it('a leave line the same with \'leave\'', async () => {
    await postSystemMessage(5, SYSTEM_TEXTS.left('Jenny'), null, { kind: SYSTEM_KIND.leave });
    expect(queries[0].params).toEqual([5, 'Jenny hat die Gruppe verlassen 👋', 'leave']);
  });

  it('every other line — welcome, nudge, poll result — never touches the column', async () => {
    const { io, emit } = ioSpy();
    await postSystemMessage(5, 'Hallooo? Ist hier jemand? 👀', io);
    await postSystemMessage(5, 'Willkommen!', null, { kind: 'something-else' });
    expect(queries.every((q) => !q.text.includes('system_kind'))).toBe(true);
    expect(emit).toHaveBeenCalledWith('receive_message', expect.objectContaining({ system_kind: null }));
  });

  it('before the migration (42703): the line is written unmarked instead of not at all', async () => {
    state.fail42703 = true;
    const msg = await postSystemMessage(5, SYSTEM_TEXTS.joined('Jenny'), null, { kind: SYSTEM_KIND.join });
    expect(msg).toMatchObject({ id: 77 });
    expect(queries).toHaveLength(2);
    expect(queries[1].text).not.toContain('system_kind');
  });
});
