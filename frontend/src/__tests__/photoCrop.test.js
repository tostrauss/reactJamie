import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Every photo in the app is cut from the MIDDLE (2026-12-01). Tina 30.11.:
// "Wieso ist bei Linus immer dieses komische Profilbild? Aber wenn man dann
// auf ihn klickt, ist es normal." His picture is a 9:16 story screenshot; the
// cards showed what sharp's 'attention' crop picked (an awning), the header of
// his profile showed the top third (`object-position: top center`), only the
// full-size view showed him. The server cuts the card thumb from the centre
// now; the CSS must not cut anywhere else, or a card, the header and the own
// profile show three different parts of the same photo again.
// jsdom has no layout, so pin the declarations (cf. pageScrollGuard.test.js).
const STYLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../styles');
const sheets = fs.readdirSync(STYLES).filter((f) => f.endsWith('.css'));
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const CENTRED = /^(center|center center|50%|50% 50%|center 50%|50% center)$/;

describe('photos are cut from the middle everywhere', () => {
  it('no stylesheet pins object-position anywhere but the centre', () => {
    const off = [];
    for (const f of sheets) {
      const css = strip(fs.readFileSync(path.join(STYLES, f), 'utf8'));
      for (const m of css.matchAll(/object-position\s*:\s*([^;}]+)/g)) {
        const value = m[1].trim().replace(/\s*!important$/, '');
        if (!CENTRED.test(value)) off.push(`${f}: object-position: ${value}`);
      }
    }
    expect(off).toEqual([]);
  });

  it("someone else's profile header cuts like the own one", () => {
    const up = strip(fs.readFileSync(path.join(STYLES, 'user-profile.css'), 'utf8'));
    const own = strip(fs.readFileSync(path.join(STYLES, 'profile.css'), 'utf8'));
    const pos = (css, sel) => {
      const m = css.match(new RegExp(`${sel.replaceAll('.', '\\.')}\\s*\\{[^}]*object-position\\s*:\\s*([^;}]+)`));
      return m && m[1].trim();
    };
    expect(pos(up, '.up-hero-img')).toBe('center center');
    expect(pos(own, '.profile-cover')).toBe('center center');
  });
});
