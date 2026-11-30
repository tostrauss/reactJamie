import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { messages } from '../utils/api';
import { formatPollOption } from '../utils/polls';
import { PollVotersSheet } from '../components/PollVotersSheet';

// „Stimmen ansehen“ (Tobi 30.11.2026) — the creator's list of who voted how.
// Real German i18n (vitest.setup); the API is mocked.
vi.mock('../utils/api', () => ({ messages: { pollVoters: vi.fn() } }));

const poll = (over = {}) => ({
  kind: 'choice', question: 'Was machen wir?', multi: true, voters_visible: true, closed: false, version: 3, voter_count: 4,
  options: [{ pos: 0, label: 'Bowling', votes: 3 }, { pos: 1, label: 'Kino', votes: 1 }, { pos: 2, label: 'Pizza', votes: 1 }],
  my_votes: [], ...over,
});
const BEN = { id: 8, name: 'Ben', avatar_url: 'https://app.jamie-app.com/media/uploads/b.webp', age: 29 };
const ANNA = { id: 7, name: 'Anna', avatar_url: null, age: 31 };
const payload = (over = {}) => ({
  options: [{ pos: 0, voters: [BEN, ANNA] }, { pos: 1, voters: [BEN] }, { pos: 2, voters: [] }],
  others: 2, ...over,
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const section = (name) => screen.getByRole('heading', { name }).closest('section');
const sheet = (props = {}) => (
  <PollVotersSheet groupId={5} messageId={501} poll={poll()} locale="de-DE" onClose={() => {}} {...props} />
);

beforeEach(() => { vi.mocked(messages.pollVoters).mockReset(); });

describe('PollVotersSheet', () => {
  it('loads this poll on open: skeleton first, then every option with its names, ages and counts', async () => {
    const d = deferred();
    vi.mocked(messages.pollVoters).mockReturnValueOnce(d.promise);
    render(sheet());
    expect(messages.pollVoters).toHaveBeenCalledWith(5, 501);
    expect(screen.getByTestId('poll-voters-skeleton')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Laden...');
    expect(screen.getByRole('dialog', { name: 'Stimmen' })).toBeTruthy();
    expect(screen.getByText('Was machen wir?')).toBeTruthy();

    await act(async () => d.resolve({ data: payload() }));
    expect(screen.queryByTestId('poll-voters-skeleton')).toBeNull();
    // Oldest ballot first — the server's order is kept.
    const bowling = section('Bowling: 2 Stimmen');
    expect([...bowling.querySelectorAll('.pv-person-name')].map((el) => el.childNodes[0].textContent)).toEqual(['Ben', 'Anna']);
    expect(within(bowling).getByText('29').tagName).toBe('SUP');
    expect(within(section('Kino: 1 Stimme')).getByText('Ben')).toBeTruthy();
    expect(within(section('Pizza: 0 Stimmen')).getByText('Noch keine Stimme')).toBeTruthy();
    expect(screen.getByText('Dazu 2 weitere Stimmen ohne Namen.')).toBeTruthy();
  });

  it('each heading counts only the names below it — the unnamed are ONE line at the end, singular too', async () => {
    vi.mocked(messages.pollVoters).mockResolvedValueOnce({ data: payload({ options: [{ pos: 0, voters: [] }, { pos: 1, voters: [] }, { pos: 2, voters: [] }], others: 1 }) });
    render(sheet());
    expect(await screen.findByText('Dazu 1 weitere Stimme ohne Namen.')).toBeTruthy();
    // The bubble says Bowling 3 — the sheet never shows a count beside an
    // option that is not a list of names.
    expect(section('Bowling: 0 Stimmen')).toBeTruthy();
    expect(screen.getAllByText('Noch keine Stimme')).toHaveLength(3);
  });

  it('no unnamed ballots → no extra line', async () => {
    vi.mocked(messages.pollVoters).mockResolvedValueOnce({ data: payload({ others: 0 }) });
    render(sheet());
    await screen.findByRole('heading', { name: 'Bowling: 2 Stimmen' });
    expect(screen.queryByText(/ohne Namen/)).toBeNull();
  });

  it('„Termin finden“: the headings are the dates in the viewer’s language', async () => {
    const options = [
      { pos: 0, label: 'Sa 10.10. 18:00', date: '2026-10-10', time: '18:00', votes: 1 },
      { pos: 1, label: 'So 11.10.', date: '2026-10-11', time: null, votes: 0 },
    ];
    vi.mocked(messages.pollVoters).mockResolvedValueOnce({ data: { options: [{ pos: 0, voters: [ANNA] }, { pos: 1, voters: [] }], others: 0 } });
    render(sheet({ poll: poll({ kind: 'date', question: 'Wann passt es euch?', options }) }));
    const first = formatPollOption(options[0], 'date', 'de-DE');
    const heading = await screen.findByRole('heading', { name: `${first}: 1 Stimme` });
    expect(within(heading.closest('section')).getByText('Anna')).toBeTruthy();
    expect(screen.getByRole('heading', { name: `${formatPollOption(options[1], 'date', 'de-DE')}: 0 Stimmen` })).toBeTruthy();
  });

  it('a failed load says so and „Erneut versuchen“ loads again', async () => {
    vi.mocked(messages.pollVoters)
      .mockRejectedValueOnce(Object.assign(new Error('Network Error'), { response: undefined }))
      .mockResolvedValueOnce({ data: payload() });
    render(sheet());
    expect((await screen.findByRole('alert')).textContent).toContain('Die Stimmen konnten nicht geladen werden.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' })); });
    expect(messages.pollVoters).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(section('Bowling: 2 Stimmen')).toBeTruthy();
  });

  it('an answer of the wrong shape is an error, not an endless skeleton', async () => {
    vi.mocked(messages.pollVoters).mockResolvedValueOnce({ data: { error: 'Keine Berechtigung' } });
    render(sheet());
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('a new version of the poll while open (poll_update) loads again — changes during a request cost exactly one more', async () => {
    const first = deferred();
    const second = deferred();
    vi.mocked(messages.pollVoters).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { rerender } = render(sheet());
    rerender(sheet({ poll: poll({ version: 4 }) }));
    rerender(sheet({ poll: poll({ version: 5 }) }));
    expect(messages.pollVoters).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({ data: payload({ others: 0 }) }));
    expect(messages.pollVoters).toHaveBeenCalledTimes(2);
    // The list on screen stays while the fresh one loads — no skeleton flash.
    expect(section('Bowling: 2 Stimmen')).toBeTruthy();
    await act(async () => second.resolve({ data: payload({ options: [{ pos: 0, voters: [BEN] }, { pos: 1, voters: [] }, { pos: 2, voters: [ANNA] }], others: 3 }) }));
    expect(section('Bowling: 1 Stimme')).toBeTruthy();
    expect(within(section('Pizza: 1 Stimme')).getByText('Anna')).toBeTruthy();
    expect(screen.getByText('Dazu 3 weitere Stimmen ohne Namen.')).toBeTruthy();
    // Same version again (a re-render): nothing new to load.
    rerender(sheet({ poll: poll({ version: 5 }) }));
    expect(messages.pollVoters).toHaveBeenCalledTimes(2);
  });

  it('pictures come as thumbnails; a broken one falls back to the initial', async () => {
    vi.mocked(messages.pollVoters).mockResolvedValueOnce({ data: payload({ options: [{ pos: 0, voters: [BEN, ANNA] }, { pos: 1, voters: [] }, { pos: 2, voters: [] }] }) });
    const { container } = render(sheet());
    await screen.findByRole('heading', { name: 'Bowling: 2 Stimmen' });
    const img = container.querySelector('img.pv-person-av');
    expect(img.getAttribute('src')).toBe(`${BEN.avatar_url}?size=thumb&v=2`);
    fireEvent.error(img);
    expect(container.querySelector('img.pv-person-av')).toBeNull();
    const initials = [...container.querySelectorAll('.pv-person-av--initial')].map((el) => el.textContent);
    expect(initials).toEqual(['B', 'A']);
  });

  it('✕, Escape and a tap beside the sheet close it; a tap inside does not', async () => {
    vi.mocked(messages.pollVoters).mockResolvedValue({ data: payload() });
    const onClose = vi.fn();
    const { container } = render(sheet({ onClose }));
    await screen.findByRole('heading', { name: 'Bowling: 2 Stimmen' });
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(container.querySelector('.pv-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('focus moves into the dialog on open (a focused composer lets go of the keyboard)', async () => {
    vi.mocked(messages.pollVoters).mockResolvedValueOnce({ data: payload() });
    render(sheet());
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    await screen.findByRole('heading', { name: 'Bowling: 2 Stimmen' });
  });
});
