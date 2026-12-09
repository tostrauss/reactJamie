import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// B18: Abzeichen fürs Einladen — abgeleitet aus used_count, ohne Credits.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k, o) => (o ? `${k}:${JSON.stringify(o)}` : k) }),
}));

const { inviteBadges, INVITE_TIERS } = await import('../utils/inviteBadges');
const { default: InviteBadges } = await import('../components/InviteBadges');

describe('inviteBadges', () => {
  it('Stufen ab 1, 5 und 10', () => {
    expect(INVITE_TIERS.map((x) => x.n)).toEqual([1, 5, 10]);
  });

  it('0 Eingeladene: nichts erreicht, nächste Stufe ist 1', () => {
    const r = inviteBadges(0);
    expect(r.tiers.map((x) => x.earned)).toEqual([false, false, false]);
    expect(r.next.n).toBe(1);
  });

  it('5 Eingeladene: zwei Stufen, nächste ist 10; Unsinn zählt als 0', () => {
    const r = inviteBadges(5);
    expect(r.tiers.map((x) => x.earned)).toEqual([true, true, false]);
    expect(r.next.n).toBe(10);
    expect(inviteBadges(undefined).used).toBe(0);
    expect(inviteBadges(-3).used).toBe(0);
  });

  it('ab 10 gibt es keine nächste Stufe', () => {
    expect(inviteBadges(12).next).toBeNull();
  });
});

describe('InviteBadges', () => {
  it('markiert erreichte Stufen und nennt keine Credits oder Boosts', () => {
    const { container } = render(<InviteBadges count={1} />);
    expect(screen.getByTestId('invite-badge-1').className).toContain('is-earned');
    expect(screen.getByTestId('invite-badge-5').className).not.toContain('is-earned');
    expect(container.textContent).not.toMatch(/credit|boost/i);
  });

  it('ohne nächste Stufe fehlt die „Noch …“-Zeile', () => {
    render(<InviteBadges count={10} />);
    expect(screen.queryByText(/invite\.badges\.toNext/)).toBeNull();
  });
});
