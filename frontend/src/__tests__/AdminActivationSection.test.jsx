import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

vi.mock('../utils/api', () => ({ admin: { getActivation: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k, o) => (o ? `${k} ${JSON.stringify(o)}` : k) }),
}));

import { admin } from '../utils/api';
import { AdminActivationSection, summarize } from '../components/AdminActivationSection';

const week = (o) => ({
  cohort_week: '2026-11-30', signups: 100, onboarded: 80, photo: 60, joined: 20, messaged: 15, attended: 5,
  d7_eligible: 100, d7: 4, median_h_joined: '3.5', median_h_messaged: '10.0', median_h_attended: null, ...o,
});

describe('B09 Aktivierung', () => {
  beforeEach(() => vi.clearAllMocks());

  it('summarize: markiert den größten Absprung (Beitritt: 60 → 20)', () => {
    const s = summarize([week(), week({ cohort_week: '2026-12-07' })]);
    expect(s.signups).toBe(200);
    expect(s.rates).toEqual([80, 60, 20, 15, 5, 4]);
    expect(s.worst).toBe(2);
  });

  it('summarize: D7 ohne reife Nutzer bleibt leer und zählt nicht als Absprung', () => {
    const s = summarize([week({ d7_eligible: 0, d7: 0 })]);
    expect(s.rates[5]).toBeNull();
  });

  it('zeigt den Trichter, lädt je Quelle neu', async () => {
    admin.getActivation.mockResolvedValue({ data: { cohorts: [week()], sources: [{ source: 'instagram', signups: 40 }] } });
    render(<AdminActivationSection />);
    await waitFor(() => expect(screen.getAllByText('80 %').length).toBeGreaterThan(0));
    expect(screen.getByText(/admin.activation.step.joined ▼/)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'instagram' } });
    await waitFor(() => expect(admin.getActivation).toHaveBeenLastCalledWith('instagram'));
  });

  it('leer und Fehler', async () => {
    admin.getActivation.mockResolvedValueOnce({ data: { cohorts: [], sources: [] } });
    const { unmount } = render(<AdminActivationSection />);
    await waitFor(() => expect(screen.getByText('admin.activation.empty')).toBeTruthy());
    unmount();
    admin.getActivation.mockRejectedValueOnce(new Error('x'));
    render(<AdminActivationSection />);
    await waitFor(() => expect(screen.getByText('admin.activation.error')).toBeTruthy());
  });
});
