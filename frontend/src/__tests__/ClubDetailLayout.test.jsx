import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import fs from 'node:fs';
import path from 'node:path';
import { AuthContext } from '../context/AuthContext';

// Tina 17.11.2026, on her screenshots of the club page: „Hier sollte ‚Events‘
// der ganze Abschnitt über ‚zum Chat‘ und ‚Club teilen‘ sein.“ The events
// section stands directly under the description, the actions follow it — for
// every viewer. Real German i18n.
const world = { member: true, eventsStatus: 200, image: null, clubType: 'official' };
vi.mock('../utils/platform', () => ({ proUpsellAllowed: () => true }));
vi.mock('../utils/paymentsConfig', () => ({ usePaymentsConfig: () => {} }));
vi.mock('../context/ToastContext', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }) }));
vi.mock('../utils/api', () => ({
  clubs: {
    getById: vi.fn(() => Promise.resolve({ data: {
      id: 7, name: 'Laufclub Prater', owner_id: 99, type: 'club', club_type: world.clubType, is_member: world.member,
      members_count: 12, description: 'Wir laufen.', category: 'Sport', is_private: false,
      image_url: world.image,
    } })),
    getMembers: vi.fn(() => Promise.resolve({ data: { members: [], total_count: 12, gated: false } })),
    getFavorites: vi.fn(() => Promise.resolve({ data: [] })),
    getEvents: vi.fn(() => (world.eventsStatus === 200
      ? Promise.resolve({ data: [] })
      : Promise.reject({ response: { status: world.eventsStatus, data: { code: 'NOT_MEMBER' } } }))),
  },
}));

const { ClubDetail } = await import('../pages/ClubDetail');

const renderClub = async () => {
  render(
    <AuthContext.Provider value={{ user: { id: 1, name: 'Mia', avatar_url: '/a.webp' }, isPro: false }}>
      <MemoryRouter initialEntries={['/club/7']}>
        <Routes><Route path="/club/:id" element={<ClubDetail />} /></Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
  await act(async () => {});
};

// a comes before b in the document
const before = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('ClubDetail — „Events“ stands above „Zum Chat“ and „Club teilen“', () => {
  beforeEach(() => { world.member = true; world.eventsStatus = 200; });

  it('a member: description → events → Zum Chat → Club teilen → Club melden', async () => {
    await renderClub();
    const chat = await screen.findByRole('button', { name: /Zum Chat/ });
    const share = screen.getByRole('button', { name: /Club teilen/ });
    const description = screen.getByText('Wir laufen.');
    const events = document.querySelector('.cd-events');
    const actions = document.querySelector('.cd-actions');
    expect(events).toBeTruthy();
    expect(before(description, events)).toBe(true);
    expect(before(events, actions)).toBe(true);
    expect(actions.contains(chat)).toBe(true);
    expect(actions.contains(share)).toBe(true);
    expect(before(chat, share)).toBe(true);
    expect(before(actions, screen.getByRole('button', { name: 'Club melden' }))).toBe(true);
    // the section is the one with the heading and the empty state
    expect(events.textContent).toContain('Events');
    expect(events.textContent).toContain('Noch keine Events geplant');
  });

  it('a non-member: the locked events box stands above „Club beitreten“ — literally as Tina wrote it', async () => {
    world.member = false;
    world.eventsStatus = 403;
    await renderClub();
    const join = await screen.findByRole('button', { name: 'Club beitreten' });
    const events = document.querySelector('.cd-events');
    const actions = document.querySelector('.cd-actions');
    expect(events.textContent).toContain('Events sind nur für Mitglieder sichtbar');
    expect(events.textContent).toContain('Tritt dem Club bei, um Events zu sehen');
    expect(before(events, actions)).toBe(true);
    expect(actions.contains(join)).toBe(true);
    expect(actions.contains(screen.getByRole('button', { name: /Club teilen/ }))).toBe(true);
    expect(screen.queryByRole('button', { name: /Zum Chat/ })).toBeNull();
  });

  it('the section brings no margin of its own: the page\'s gap sets the distance to both neighbours', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/club-detail.css'), 'utf8');
    const rule = css.match(/\n\.cd-events\s*\{[^}]*\}/)[0];
    expect(rule).toMatch(/margin-top:\s*0;/);
  });
});

// Test video 30.11.2026: a community spoke of a „Club“ — „Club beitreten“,
// „Club teilen“, „Events sind nur für Clubmitglieder sichtbar“. Only
// club_type 'official' is a club; NULL and 'community' are communities.
describe('ClubDetail — a community says „Community“, never „Club“', () => {
  beforeEach(() => { world.member = false; world.eventsStatus = 403; world.image = null; });

  it.each([['club_type NULL', null], ["club_type 'community'", 'community']])('%s: join, share, report and the locked hint', async (_l, type) => {
    world.clubType = type;
    try {
      await renderClub();
      expect(await screen.findByRole('button', { name: 'Community beitreten' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Community teilen/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Community melden' })).toBeInTheDocument();
      const events = document.querySelector('.cd-events');
      expect(events.textContent).toContain('Events sind nur für Mitglieder sichtbar');
      expect(events.textContent).toContain('Tritt der Community bei, um Events zu sehen');
      // No button and no line of the page names a club.
      for (const b of screen.getAllByRole('button')) expect(b.textContent).not.toMatch(/Club/);
      expect(events.textContent).not.toMatch(/Club/);
    } finally {
      world.clubType = 'official';
    }
  });

  it('a member of a community: „Community verlassen“, and the confirm names the community', async () => {
    world.clubType = null;
    world.member = true;
    world.eventsStatus = 200;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await renderClub();
      fireEvent.click(await screen.findByRole('button', { name: 'Community verlassen' }));
      expect(confirm).toHaveBeenCalledWith('Community wirklich verlassen? Du kannst dieser Community insgesamt nur zweimal beitreten.');
    } finally {
      confirm.mockRestore();
      world.clubType = 'official';
    }
  });
});

// The cover (UI-Paket 30.11.2026): the club's picture as it was, else the club
// symbol of the chat list (components/ChatAvatar.jsx) instead of a coral letter.
describe('ClubDetail — the cover', () => {
  beforeEach(() => { world.member = true; world.eventsStatus = 200; world.image = null; });

  it('without a picture: the club symbol, no letter', async () => {
    await renderClub();
    await screen.findByRole('button', { name: /Zum Chat/ });
    const cover = document.querySelector('.cd-cover .ga');
    expect(cover.dataset.stage).toBe('symbol');
    expect(cover.querySelector('[data-glyph="club"]')).toBeTruthy();
    expect(cover.textContent).toBe('');
    expect(document.querySelector('.cd-cover-placeholder')).toBeNull();
  });

  it('with a picture: the original file, loaded at once; a dead link falls back to the symbol', async () => {
    world.image = '/media/uploads/prater.webp';
    await renderClub();
    await screen.findByRole('button', { name: /Zum Chat/ });
    const img = document.querySelector('.cd-cover img');
    expect(img.getAttribute('src')).toBe('/media/uploads/prater.webp');
    expect(img.getAttribute('loading')).toBe('eager');
    expect(img.getAttribute('alt')).toBe('Laufclub Prater');
    fireEvent.error(img);
    expect(document.querySelector('.cd-cover .ga').dataset.stage).toBe('symbol');
  });
});

// Test video 30.11.2026: a community opened with „Lade Club…" — a bare text
// that also named the wrong type. Now the page's own skeleton, no word at all.
describe('ClubDetail — loading skeleton instead of „Lade Club…"', () => {
  it('while the club loads: skeleton with cover and member strip, a back button, no text', async () => {
    const { clubs } = await import('../utils/api');
    clubs.getById.mockImplementationOnce(() => new Promise(() => {}));
    render(
      <AuthContext.Provider value={{ user: { id: 1, name: 'Mia', avatar_url: '/a.webp' }, isPro: false }}>
        <MemoryRouter initialEntries={['/club/7']}>
          <Routes><Route path="/club/:id" element={<ClubDetail />} /></Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    const skeleton = screen.getByTestId('detail-skeleton');
    expect(skeleton.dataset.variant).toBe('club');
    expect(skeleton.querySelector('.cd-cover .skeleton')).toBeTruthy();
    expect(skeleton.querySelectorAll('.detail-skel-chip').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Zurück' })).toBeInTheDocument();
    expect(screen.queryByText(/Lade Club/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Club/)).not.toBeInTheDocument();
  });
});

// Test video 30.11.2026: the name stood twice on one screen — in the top bar
// and big under the cover. The bar's name appears once the big one is gone.
describe('ClubDetail — the bar\'s name only after the big title has scrolled away', () => {
  it('hidden while the big title is in view, shown once it has gone under the bar', async () => {
    const observers = [];
    const Original = window.IntersectionObserver;
    window.IntersectionObserver = class {
      constructor(cb, opts) { this.cb = cb; this.opts = opts; observers.push(this); }
      observe(el) { this.el = el; }
      disconnect() {}
    };
    try {
      world.member = true; world.eventsStatus = 200; world.clubType = 'official';
      await renderClub();
      const barTitle = await screen.findByRole('heading', { level: 1 });
      expect(barTitle).toHaveClass('cd-top-title--hidden');
      const io = observers.find((o) => o.el?.classList.contains('cd-title'));
      expect(io.opts.rootMargin).toBe('-72px 0px 0px 0px');
      await act(async () => { io.cb([{ isIntersecting: false }]); });
      expect(barTitle).not.toHaveClass('cd-top-title--hidden');
      await act(async () => { io.cb([{ isIntersecting: true }]); });
      expect(barTitle).toHaveClass('cd-top-title--hidden');
    } finally {
      window.IntersectionObserver = Original;
    }
  });

  it('without IntersectionObserver both stay as before', async () => {
    const Original = window.IntersectionObserver;
    delete window.IntersectionObserver;
    try {
      await renderClub();
      expect(await screen.findByRole('heading', { level: 1 })).not.toHaveClass('cd-top-title--hidden');
    } finally {
      if (Original) window.IntersectionObserver = Original;
    }
  });
});
