import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { GroupCard } from '../components/GroupCard';
import { purchasesEnabled } from '../utils/platform';

// Mock the API module so no real network calls are made
vi.mock('../utils/api', () => ({
  default: {
    groups: {
      getMemberAvatars: vi.fn().mockResolvedValue({ data: [] }),
      getWaitlistStatus: vi.fn().mockResolvedValue({ data: null }),
    },
  },
}));

// The Pro gate only renders when Pro is actually purchasable (6ea5648):
// purchasesEnabled() is false while PAYMENTS_ENABLED is off, which is the
// live state. Mock it so tests can pin BOTH states — the payments-off
// default (no gate, +N overflow) and the payments-on gate behavior that
// must still work when the flag flips back on.
vi.mock('../utils/platform', async (importOriginal) => ({
  ...(await importOriginal()),
  purchasesEnabled: vi.fn(() => false),
}));

const baseGroup = {
  id: 1,
  name: 'Tennis am Sonntag',
  category: 'Sport',
  type: 'group',
  members_count: 3,
  max_members: 8,
  is_private: false,
  date: '2026-04-01',
};

describe('GroupCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations set via mockReturnValue in a prior
    // test — reset to the live default (payments OFF) deterministically.
    purchasesEnabled.mockImplementation(() => false);
  });

  it('renders the group name as the card title', async () => {
    // The card title is the user-entered group name; the category is only a
    // fallback for legacy groups without a name (see GroupCard.jsx).
    render(<MemoryRouter><GroupCard group={baseGroup} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Tennis am Sonntag')).toBeInTheDocument());
  });

  it('falls back to the category as title when the group has no name', async () => {
    const noName = { ...baseGroup, name: undefined, title: undefined };
    render(<MemoryRouter><GroupCard group={noName} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Sport')).toBeInTheDocument());
  });

  it('shows the member count with Mitglieder suffix', async () => {
    render(<MemoryRouter><GroupCard group={baseGroup} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('3/8 Mitglieder')).toBeInTheDocument());
  });

  it('shows the lock emoji for private groups', async () => {
    const privateGroup = { ...baseGroup, is_private: true };
    render(<MemoryRouter><GroupCard group={privateGroup} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('🔒')).toBeInTheDocument());
  });

  it('shows the Voll badge when the group is full', async () => {
    const fullGroup = { ...baseGroup, members_count: 8 };
    render(<MemoryRouter><GroupCard group={fullGroup} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Voll')).toBeInTheDocument());
  });

  it('shows a +N overflow tile instead of a Pro gate while payments are off', async () => {
    // Live state (PAYMENTS_ENABLED=false): the gate would advertise Pro with
    // nothing to buy, and made an 11-member group look like 3 (Thomas
    // 2026-08-27 → 6ea5648). A big group reads as "3 faces + N more" instead.
    const bigGroup = { ...baseGroup, members_count: 5 };
    render(<MemoryRouter><GroupCard group={bigGroup} isJoined={false} /></MemoryRouter>);
    // Overflow suppresses the empty "+" join slots (emptySpots → 0), so the
    // grid is 0 avatars + the non-interactive "+5" counter: no buttons at all.
    await waitFor(() => expect(screen.getByText('+5')).toBeInTheDocument());
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByLabelText('Mit JAMIE Pro alle Mitglieder sehen')).not.toBeInTheDocument();
  });

  it('renders the Pro gate on the 4th tile for non-Pro non-admin viewers (payments on)', async () => {
    purchasesEnabled.mockReturnValue(true);
    // Gate requires a member actually hidden behind it: members_count > 3.
    const gatedGroup = { ...baseGroup, members_count: 5 };
    render(<MemoryRouter><GroupCard group={gatedGroup} isJoined={false} /></MemoryRouter>);
    // No AuthContext provider → user undefined (non-admin) + isPro undefined →
    // the gate renders. It suppresses the empty "+" join slots (emptySpots →
    // 0), so with 0 previews the gate is the grid's only button.
    await waitFor(() => expect(screen.getByLabelText('Mit JAMIE Pro alle Mitglieder sehen')).toBeInTheDocument());
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('a joined member gets the +N tile instead of the Pro gate (members see everyone since 2026-10-22)', async () => {
    purchasesEnabled.mockReturnValue(true);
    const joinedGroup = { ...baseGroup, members_count: 5 };
    render(<MemoryRouter><GroupCard group={joinedGroup} isJoined /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('+5')).toBeInTheDocument());
    expect(screen.queryByLabelText('Mit JAMIE Pro alle Mitglieder sehen')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('hides the Pro gate when no member is hidden behind it (≤3 members)', async () => {
    purchasesEnabled.mockReturnValue(true);
    // baseGroup has members_count: 3 — all members already visible, a lock
    // would imply hidden people that don't exist.
    const { container } = render(<MemoryRouter><GroupCard group={baseGroup} isJoined={false} /></MemoryRouter>);
    // 4 free seats — quiet marks since 30.11.2026, no buttons — and no lock.
    await waitFor(() => expect(container.querySelectorAll('.avatar-slot.empty')).toHaveLength(4));
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByLabelText('Mit JAMIE Pro alle Mitglieder sehen')).not.toBeInTheDocument();
  });

  it('dispatches jamie:open-pro-modal when the Pro lock is clicked', async () => {
    purchasesEnabled.mockReturnValue(true);
    const listener = vi.fn();
    window.addEventListener('jamie:open-pro-modal', listener);
    render(<MemoryRouter><GroupCard group={{ ...baseGroup, members_count: 5 }} /></MemoryRouter>);
    const lock = await screen.findByLabelText('Mit JAMIE Pro alle Mitglieder sehen');
    await act(async () => { fireEvent.click(lock); });
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener('jamie:open-pro-modal', listener);
  });

  it('calls onClick when the card is clicked', async () => {
    const onClick = vi.fn();
    const { container } = render(<MemoryRouter><GroupCard group={baseGroup} onClick={onClick} /></MemoryRouter>);
    await act(async () => { fireEvent.click(container.firstChild); });
    expect(onClick).toHaveBeenCalled();
  });

  it('does not show Voll badge when group is not full', async () => {
    render(<MemoryRouter><GroupCard group={baseGroup} /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByText('Voll')).not.toBeInTheDocument());
  });

  it('shows boost badge for boosted groups', async () => {
    const boostedGroup = { ...baseGroup, is_boosted: true };
    render(<MemoryRouter><GroupCard group={boostedGroup} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('🚀')).toBeInTheDocument());
  });

  // „☆ Partner" (Tina 16.11.2026): the server flags an official club's own
  // event (is_partner); the card frames it yellow and adds the tab.
  it('a partner event gets the yellow frame class and the „☆ Partner" tab', async () => {
    const partnerEvent = { ...baseGroup, type: 'event', parent_club_id: 7, is_partner: true };
    const { container } = render(<MemoryRouter><GroupCard group={partnerEvent} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Partner')).toBeInTheDocument());
    expect(container.firstChild).toHaveClass('group-card', 'is-partner');
    expect(container.querySelector('.partner-badge--tab')).toBeInTheDocument();
    // Nothing else changes: count, date badge, no extra buttons.
    expect(screen.getByText('3/8 Mitglieder')).toBeInTheDocument();
  });

  it('no partner look without the flag — older server, community or member event, plain group', () => {
    const cases = [
      { ...baseGroup, type: 'event', parent_club_id: 7 },
      { ...baseGroup, type: 'event', parent_club_id: 8, is_partner: false },
      baseGroup,
    ];
    for (const group of cases) {
      const { container, unmount } = render(<MemoryRouter><GroupCard group={group} /></MemoryRouter>);
      expect(container.firstChild).not.toHaveClass('is-partner');
      expect(screen.queryByText('Partner')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('a full partner event keeps its tab next to the Voll chip', () => {
    const fullPartner = { ...baseGroup, type: 'event', parent_club_id: 7, is_partner: true, members_count: 8 };
    const { container } = render(<MemoryRouter><GroupCard group={fullPartner} /></MemoryRouter>);
    expect(container.firstChild).toHaveClass('full', 'is-partner');
    expect(screen.getByText('Voll')).toBeInTheDocument();
    expect(screen.getByText('Partner')).toBeInTheDocument();
  });
});

// Test video 30.11.2026: the date badge cut titles off hard („Weihnachtsf“),
// and two „Weihnachtsfeier“ on the same day were two identical cards.
describe('GroupCard — title beside the badge, time and place', () => {
  it('one word gets the single-line class that ends in „…“; several words keep the two-line clamp', () => {
    const { container, unmount } = render(<MemoryRouter><GroupCard group={{ ...baseGroup, name: 'Weihnachtsfeier' }} /></MemoryRouter>);
    expect(container.querySelector('.card-title')).toHaveClass('card-title--word');
    unmount();
    render(<MemoryRouter><GroupCard group={{ ...baseGroup, name: 'Hakken in Vienna' }} /></MemoryRouter>);
    expect(screen.getByText('Hakken in Vienna')).not.toHaveClass('card-title--word');
  });

  it('a hyphenated name is one word too — it keeps its non-breaking hyphen', () => {
    render(<MemoryRouter><GroupCard group={{ ...baseGroup, name: 'Bar-Hopping' }} /></MemoryRouter>);
    expect(screen.getByText('Bar‑Hopping')).toHaveClass('card-title--word');
  });

  // Tina 02.12.2026: the district, not the address — the card is read by
  // people outside the group.
  it('the area under the member count — district or city, never street or venue', () => {
    const a = { ...baseGroup, id: 3, name: 'Weihnachtsfeier', date: '2026-12-03T00:00:00.000Z', location: 'Obere Augartenstraße 46, 1020 Wien, Österreich' };
    const b = { ...a, id: 5, location: 'Café Kriemhild, Mariahilfer Straße 21, 1060 Wien' };
    const { container } = render(<MemoryRouter><GroupCard group={a} /><GroupCard group={b} /></MemoryRouter>);
    const lines = [...container.querySelectorAll('.card-where-when')].map((n) => n.textContent);
    // A meetup stores only its day: no time, the area alone.
    expect(lines).toEqual(['Wien, 2. Bezirk', 'Wien, 6. Bezirk']);
    expect(container.textContent).not.toMatch(/Augartenstraße|Kriemhild/);
  });

  it('a club event with a time: „18:00 · area“', () => {
    const ev = { ...baseGroup, type: 'event', parent_club_id: 7, date: '2026-12-03T18:00:00.000Z', location: 'Pratersauna, Waldsteingartenstraße 135, 1020 Wien' };
    const { container } = render(<MemoryRouter><GroupCard group={ev} /></MemoryRouter>);
    expect(container.querySelector('.card-where-when').textContent).toBe('18:00 · Wien, 2. Bezirk');
  });

  it('no line without time and place — and none on a club card', () => {
    const { container, unmount } = render(<MemoryRouter><GroupCard group={{ ...baseGroup, location: null }} /></MemoryRouter>);
    expect(container.querySelector('.card-where-when')).toBeNull();
    unmount();
    const club = { ...baseGroup, type: 'club', location: 'Wien', date: null };
    const r = render(<MemoryRouter><GroupCard group={club} /></MemoryRouter>);
    expect(r.container.querySelector('.card-where-when')).toBeNull();
  });
});

// Test video 30.11.2026: the free seats were framed „+“ tiles that looked
// like buttons — but only opened the group, as a tap on the card does.
describe('GroupCard — free seats are a quiet mark, no button', () => {
  it('a small group shows its free seats without any button; a tap on them opens the card', () => {
    const onClick = vi.fn();
    const { container } = render(<MemoryRouter><GroupCard group={{ ...baseGroup, members_count: 1, member_previews: [] }} onClick={onClick} /></MemoryRouter>);
    const seats = container.querySelectorAll('.avatar-slot.empty');
    expect(seats.length).toBeGreaterThan(0);
    for (const seat of seats) {
      expect(seat.querySelector('button')).toBeNull();
      expect(seat).toHaveAttribute('aria-hidden', 'true');
      expect(seat.querySelector('.avatar-open-seat')).toBeTruthy();
    }
    fireEvent.click(seats[0]);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
