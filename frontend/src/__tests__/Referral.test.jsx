import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import InviteFriends from '../components/InviteFriends';
import ReferralLanding from '../pages/ReferralLanding';
import { readReferral, normalizeReferral, buildInviteUrl, REFERRAL_KEY } from '../utils/referral';

// B06 (Tobi, 09.12.2026): persönlicher Einladungslink + Zähler, keine Credits.

vi.mock('../utils/api', () => ({ boost: { getCredits: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));
vi.mock('../utils/share', () => ({ shareLink: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k, o) => (o?.count !== undefined ? `${k}:${o.count}` : k) }),
}));

import { boost } from '../utils/api';
import { shareLink } from '../utils/share';

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe('Einladungslink /r/:code', () => {
  it('merkt sich den Code und leitet zur Registrierung', () => {
    render(
      <MemoryRouter initialEntries={['/r/jamie-ab12cd34']}>
        <Routes>
          <Route path="/r/:code" element={<ReferralLanding />} />
          <Route path="/register" element={<div>register-page</div>} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByText('register-page')).toBeTruthy();
    expect(readReferral()).toBe('JAMIE-AB12CD34');
  });

  it('ein kaputter Code speichert nichts, die Weiterleitung klappt trotzdem', () => {
    render(
      <MemoryRouter initialEntries={['/r/%3Cscript%3E']}>
        <Routes>
          <Route path="/r/:code" element={<ReferralLanding />} />
          <Route path="/register" element={<div>register-page</div>} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByText('register-page')).toBeTruthy();
    expect(window.localStorage.getItem(REFERRAL_KEY)).toBeNull();
  });

  it('normalisiert Codes und baut die öffentliche URL', () => {
    expect(normalizeReferral(' jamie-1a ')).toBe('JAMIE-1A');
    expect(normalizeReferral('a b')).toBe('');
    expect(buildInviteUrl('JAMIE-1A')).toBe('https://app.jamie-app.com/r/JAMIE-1A');
  });
});

describe('InviteFriends', () => {
  it('zeigt Code und Zähler, teilt den Link, nennt keine Credits', async () => {
    boost.getCredits.mockResolvedValue({ data: { credits: 5, referral_code: 'JAMIE-AB12CD34', referral_used: 2 } });
    shareLink.mockResolvedValue('shared');
    render(<InviteFriends />);
    expect(await screen.findByText('JAMIE-AB12CD34')).toBeTruthy();
    expect(screen.getByText('invite.count:2')).toBeTruthy();
    expect(screen.queryByText(/credit|boost/i)).toBeNull();
    fireEvent.click(screen.getByText('invite.share'));
    await waitFor(() => expect(shareLink).toHaveBeenCalled());
    expect(shareLink.mock.calls[0][0]).toEqual(expect.objectContaining({
      url: 'https://app.jamie-app.com/r/JAMIE-AB12CD34',
      text: 'invite.shareText',
    }));
  });

  it('Zwischenablage-Fallback zeigt den Kopiert-Toast', async () => {
    boost.getCredits.mockResolvedValue({ data: { referral_code: 'JAMIE-X', referral_used: 0 } });
    shareLink.mockResolvedValue('copied');
    render(<InviteFriends />);
    fireEvent.click(await screen.findByText('invite.share'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('invite.copied'));
  });

  it('bei einem Ladefehler bleibt die Karte weg', async () => {
    boost.getCredits.mockRejectedValue(new Error('x'));
    const { container } = render(<InviteFriends />);
    await waitFor(() => expect(boost.getCredits).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});
