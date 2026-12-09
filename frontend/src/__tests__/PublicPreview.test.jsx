import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import PublicPreview from '../pages/PublicPreview';
import { PENDING_TARGET_KEY } from '../utils/authRedirect';

// B07 (Tobi, 09.12.2026): Vorschau ohne Login. Zeigt nur die Allow-Liste der
// API, „Mitmachen“ merkt das Ziel und führt zur Registrierung.

const api = vi.hoisted(() => ({ group: vi.fn(), club: vi.fn() }));
vi.mock('../utils/api', () => ({ publicPreview: api }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k, o) => (o && o.count !== undefined ? `${k}:${o.count}` : o?.club ? `${k}:${o.club}` : k),
    i18n: { language: 'de' },
  }),
}));

const Where = () => <div data-testid="where">{useLocation().pathname}</div>;
const renderAt = (path, kind = 'group') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/group/:id" element={<PublicPreview kind={kind} />} />
      <Route path="/club/:id" element={<PublicPreview kind={kind} />} />
      <Route path="/register" element={<Where />} />
    </Routes>
  </MemoryRouter>,
);

const full = {
  kind: 'group', id: 7, title: 'Brettspielabend', category: 'Spiele', date: '2026-12-13T18:00:00.000Z',
  area: 'Wien, 6. Bezirk', image: null, memberCount: 5, freeSpots: 3, clubName: 'Spielclub', description: 'Catan!',
};

beforeEach(() => { vi.clearAllMocks(); window.localStorage.clear(); document.head.innerHTML = ''; });

describe('PublicPreview', () => {
  it('zeigt Titel, Bezirk, Plätze und Club — keine Adresse', async () => {
    api.group.mockResolvedValue({ data: full });
    renderAt('/group/7');
    expect(await screen.findByText('Brettspielabend')).toBeTruthy();
    expect(screen.getByText(/Wien, 6\. Bezirk/)).toBeTruthy();
    expect(screen.getByText('publicPreview.spotsLeft:3')).toBeTruthy();
    expect(screen.getByText('publicPreview.byClub:Spielclub')).toBeTruthy();
    expect(document.querySelector('meta[name="robots"]')).toBeNull();
  });

  it('„Mitmachen“ merkt das Ziel und führt zur Registrierung', async () => {
    api.group.mockResolvedValue({ data: full });
    renderAt('/group/7');
    fireEvent.click(await screen.findByText('publicPreview.join'));
    expect(JSON.parse(window.localStorage.getItem(PENDING_TARGET_KEY)).path).toBe('/group/7');
    expect(screen.getByTestId('where').textContent).toBe('/register');
  });

  it('Club nutzt den Club-Endpunkt und zählt Mitglieder', async () => {
    api.club.mockResolvedValue({ data: { ...full, kind: 'club', freeSpots: null, title: 'Spielclub' } });
    renderAt('/club/9', 'club');
    expect(await screen.findByText('Spielclub')).toBeTruthy();
    expect(api.club).toHaveBeenCalledWith('9');
    expect(screen.getByText(/publicPreview.members:5/)).toBeTruthy();
  });

  it('privat: nur „privat“, noindex, kein Ziel gemerkt', async () => {
    api.group.mockResolvedValue({ data: { kind: 'group', id: 7, private: true } });
    renderAt('/group/7');
    expect(await screen.findByText('publicPreview.privateGroup')).toBeTruthy();
    expect(document.querySelector('meta[name="robots"]').content).toBe('noindex');
    fireEvent.click(screen.getByText('publicPreview.discover'));
    expect(window.localStorage.getItem(PENDING_TARGET_KEY)).toBeNull();
  });

  it('abgesagt: Titel und Hinweis, noindex', async () => {
    api.group.mockResolvedValue({ data: { kind: 'group', id: 7, cancelled: true, title: 'Brettspielabend' } });
    renderAt('/group/7');
    expect(await screen.findByText('publicPreview.cancelled')).toBeTruthy();
    expect(document.querySelector('meta[name="robots"]')).not.toBeNull();
  });

  it('unbekannt: freundlicher Text statt Fehler, noindex', async () => {
    api.group.mockRejectedValue({ response: { status: 404, data: { code: 'PUBLIC_NOT_FOUND', error: 'x' } } });
    renderAt('/group/7');
    await waitFor(() => expect(document.querySelector('meta[name="robots"]')).not.toBeNull());
    expect(screen.getByText('publicPreview.discover')).toBeTruthy();
  });
});
