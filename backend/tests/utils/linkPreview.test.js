import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
vi.mock('../../src/config/database.js', () => ({ default: { query: (...a) => query(...a) } }));

import { escapeHtml, placeArea, buildPreview, injectMeta, renderIndexFor } from '../../src/utils/linkPreview.js';
import { invalidatePrefix } from '../../src/utils/cache.js';

const BASE = 'https://app.jamie-app.com';
const HTML = `<html><head><title>JAMIE</title>
<meta property="og:url" content="https://app.jamie-app.com/" />
<meta property="og:title" content="JAMIE - Social Activity App" />
<meta property="og:description" content="Standard" />
<meta property="og:image" content="https://app.jamie-app.com/og-image.png" />
<meta name="twitter:title" content="x" />
<meta name="twitter:description" content="x" />
<meta name="twitter:image" content="https://app.jamie-app.com/og-image.png" />
</head></html>`;

const group = (over = {}) => ({
  id: 7, type: 'group', name: 'Brunch', date: new Date('2026-12-13T11:00:00Z'),
  location: 'Café Kriemhild, Mariahilfer Straße 21, 1060 Wien', image_url: null,
  max_members: 8, members_count: 5, ...over,
});

beforeEach(() => { query.mockReset(); invalidatePrefix('og:'); });

describe('escapeHtml', () => {
  it('maskiert alles, womit man ein Attribut verlassen könnte', () => {
    expect(escapeHtml(`"><script>alert('x')</script>&`)).toBe('&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;');
  });
});

describe('buildPreview', () => {
  it('zeigt Bezirk statt Adresse, Zeit und freie Plätze', () => {
    const m = buildPreview('group', group(), BASE);
    expect(m.description).toMatch(/^.+13\. Dez.*, 11:00 · Wien, 6\. Bezirk · 3 Plätze frei$/);
    expect(m.description).not.toMatch(/Mariahilfer|Kriemhild/);
    expect(m.image).toBe(`${BASE}/og-image.png`);
  });
  it('nimmt das Titelbild, wenn es eine https-URL ist, und lehnt fremde Schemata ab', () => {
    expect(buildPreview('group', group({ image_url: 'https://app.jamie-app.com/media/a.webp' }), BASE).image).toBe('https://app.jamie-app.com/media/a.webp');
    expect(buildPreview('group', group({ image_url: 'javascript:alert(1)' }), BASE).image).toBe(`${BASE}/og-image.png`);
  });
  it('Deal: Label und Kategorie, keine Adresse', () => {
    const m = buildPreview('deal', { id: 3, name: 'Bar X', deal_label: '2 für 1', category: 'Lokal', address: 'Geheimgasse 1', photos: [] }, BASE);
    expect(m.description).toBe('2 für 1 · Lokal');
  });
});

describe('placeArea', () => {
  it('liefert nur Bezirk oder Stadt', () => {
    expect(placeArea('Stephansplatz 3, 1010 Wien, Österreich')).toBe('Wien, 1. Bezirk');
    expect(placeArea('Stephansplatz 3')).toBe('');
  });
});

describe('renderIndexFor', () => {
  it('setzt Meta-Tags und escaped den Titel', async () => {
    query.mockResolvedValue({ rows: [group({ name: '"><b>Hack</b>' })] });
    const out = await renderIndexFor('/group/7', HTML, BASE);
    expect(out).toContain('og:title" content="&quot;&gt;&lt;b&gt;Hack&lt;/b&gt;"');
    expect(out).toContain('og:url" content="https://app.jamie-app.com/group/7"');
    expect(out).not.toContain('<b>Hack');
  });
  it('privat/abgesagt/unbekannt (keine Zeile) → Standard-HTML', async () => {
    query.mockResolvedValue({ rows: [] });
    expect(await renderIndexFor('/club/9', HTML, BASE)).toBe(HTML);
    expect(query.mock.calls[0][0]).toMatch(/is_private = FALSE/);
    expect(query.mock.calls[0][0]).toMatch(/is_active = TRUE/);
    expect(query.mock.calls[0][0]).toMatch(/approval_status = 'approved'/);
  });
  it('andere Pfade fragen die DB nicht', async () => {
    expect(await renderIndexFor('/group/7/edit', HTML, BASE)).toBe(HTML);
    expect(await renderIndexFor('/', HTML, BASE)).toBe(HTML);
    expect(query).not.toHaveBeenCalled();
  });
  it('DB-Ausfall → Standard-HTML, kein Fehler', async () => {
    query.mockRejectedValue(new Error('down'));
    expect(await renderIndexFor('/group/7', HTML, BASE)).toBe(HTML);
  });
  it('cached: zweiter Aufruf trifft die DB nicht', async () => {
    query.mockResolvedValue({ rows: [group()] });
    await renderIndexFor('/group/7', HTML, BASE);
    await renderIndexFor('/group/7', HTML, BASE);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('injectMeta', () => {
  it('lässt fehlende Tags in Ruhe', () => {
    expect(injectMeta('<head></head>', { title: 'a', description: 'b', image: 'c', url: 'd' })).toBe('<head></head>');
  });
});
