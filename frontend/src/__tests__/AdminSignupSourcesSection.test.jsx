import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AdminSignupSourcesSection } from '../components/AdminSignupSourcesSection';

// B08 (Tobi, 09.12.2026)
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k, o) => (o?.count !== undefined ? `${k}:${o.count}` : k) }),
}));
vi.mock('../utils/api', () => ({ admin: { getSignupSources: vi.fn() } }));
import { admin } from '../utils/api';

beforeEach(() => vi.clearAllMocks());

describe('AdminSignupSourcesSection', () => {
  it('zeigt Zeilen und Summe, Wechsel auf 7 Tage lädt neu', async () => {
    admin.getSignupSources.mockResolvedValue({ data: { rows: [
      { source: 'flyer', medium: 'print', campaign: 'x', signups: 4 },
      { source: 'unbekannt', medium: '', campaign: '', signups: 6 },
    ] } });
    render(<AdminSignupSourcesSection />);
    expect(await screen.findByText('flyer')).toBeTruthy();
    expect(screen.getByText('10')).toBeTruthy();
    expect(admin.getSignupSources).toHaveBeenLastCalledWith(30);
    fireEvent.click(screen.getByText('admin.signupSources.days:7'));
    await waitFor(() => expect(admin.getSignupSources).toHaveBeenLastCalledWith(7));
  });
  it('leer und Fehler bekommen je einen Hinweis', async () => {
    admin.getSignupSources.mockResolvedValueOnce({ data: { rows: [] } });
    const { unmount } = render(<AdminSignupSourcesSection />);
    expect(await screen.findByText('admin.signupSources.empty')).toBeTruthy();
    unmount();
    admin.getSignupSources.mockRejectedValueOnce(new Error('x'));
    render(<AdminSignupSourcesSection />);
    expect(await screen.findByText('admin.signupSources.error')).toBeTruthy();
  });
});
