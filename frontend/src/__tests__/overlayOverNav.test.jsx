import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PhotoLightbox } from '../components/PhotoLightbox';

// Test video 01.12.2026: the nav capsule stayed ON TOP of the photo viewer on
// the iPhone and hid the lower edge of the photo. The viewer (z 11000) was
// rendered inside .app-viewport; the capsule (z 1000) is that scroller's
// sibling in #root; and WebKit turned the scroller into a stacking context
// at z 0 because of `-webkit-overflow-scrolling: touch`. Two fixes, pinned
// here: the viewer renders into <body>, and no scroller carries the property
// any more, so the other overlays (sheets, modals) cover the capsule too.
// jsdom paints nothing — the DOM position and the declarations are what we
// can pin (cf. pageScrollGuard.test.js).

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STYLES = path.join(SRC, 'styles');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const globalCss = strip(fs.readFileSync(path.join(STYLES, 'global.css'), 'utf8'));

const zIndexOf = (css, selector) => {
  const m = css.match(new RegExp(`(^|\\n)${selector.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`${selector} not found`);
  const z = m[2].match(/z-index\s*:\s*(\d+)/);
  return z ? Number(z[1]) : null;
};

// The app shell as App.jsx builds it: the page inside .app-viewport, the
// capsule next to it in #root.
function Shell({ children }) {
  return (
    <div id="root">
      <div className="app-viewport">
        <div className="up-page">{children}</div>
      </div>
      <nav className="bottom-nav" />
    </div>
  );
}

afterEach(cleanup);

describe('PhotoLightbox lies over the nav capsule', () => {
  const PHOTOS = ['/media/uploads/a.webp', '/media/uploads/b.webp'];

  it('renders into <body>, not inside the page that opens it', () => {
    const { container } = render(
      <Shell><PhotoLightbox photos={PHOTOS} index={0} onIndex={() => {}} onClose={() => {}} /></Shell>,
    );
    const viewer = screen.getByRole('dialog');
    expect(viewer.className).toBe('lightbox-backdrop');
    expect(viewer.parentElement).toBe(document.body);
    expect(container.querySelector('.app-viewport').contains(viewer)).toBe(false);
    expect(container.querySelector('#root').contains(viewer)).toBe(false);
  });

  it('its z-index is above the capsule and above every modal layer', () => {
    const viewer = zIndexOf(globalCss, '.lightbox-backdrop');
    expect(viewer).toBeGreaterThan(zIndexOf(globalCss, '.bottom-nav'));
    expect(viewer).toBeGreaterThan(zIndexOf(globalCss, '.modal-overlay'));
    // Full-screen overlays need z ≥ 200 (status-bar scrim at 150).
    expect(viewer).toBeGreaterThanOrEqual(200);
  });

  it('renders nothing while closed, and leaves <body> clean after closing', () => {
    const { rerender } = render(
      <Shell><PhotoLightbox photos={PHOTOS} index={null} onIndex={() => {}} onClose={() => {}} /></Shell>,
    );
    expect(document.querySelector('.lightbox-backdrop')).toBeNull();
    rerender(<Shell><PhotoLightbox photos={PHOTOS} index={1} onIndex={() => {}} onClose={() => {}} /></Shell>);
    expect(document.querySelectorAll('.lightbox-backdrop')).toHaveLength(1);
    rerender(<Shell><PhotoLightbox photos={PHOTOS} index={null} onIndex={() => {}} onClose={() => {}} /></Shell>);
    expect(document.querySelector('.lightbox-backdrop')).toBeNull();
  });

  it('still closes on a backdrop tap and Escape, and pages with the arrows', () => {
    const onClose = vi.fn();
    const onIndex = vi.fn();
    render(<Shell><PhotoLightbox photos={PHOTOS} index={0} onIndex={onIndex} onClose={onClose} /></Shell>);
    fireEvent.click(screen.getByRole('button', { name: 'Nächstes Foto' }));
    expect(onIndex).toHaveBeenCalledWith(1);
    fireEvent.click(document.querySelector('.lightbox-img'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('no scroller is a WebKit stacking context', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (
    e.isDirectory()
      ? (e.name === '__tests__' ? [] : walk(path.join(dir, e.name)))
      : [path.join(dir, e.name)]
  ));
  const files = walk(SRC).filter((f) => /\.(css|jsx?)$/.test(f));

  it('no stylesheet or inline style sets -webkit-overflow-scrolling: touch', () => {
    const hits = [];
    for (const f of files) {
      const text = strip(fs.readFileSync(f, 'utf8')).replace(/^\s*\/\/.*$/gm, '');
      if (/-webkit-overflow-scrolling\s*:\s*touch|WebkitOverflowScrolling\s*:/.test(text)) {
        hits.push(path.relative(SRC, f));
      }
    }
    expect(hits).toEqual([]);
  });

  it('the app scroller and the capsule stay where the model says', () => {
    // The capsule is the only z-indexed layer #root adds next to the pages;
    // overlays with a higher z-index cover it once nothing traps them.
    expect(zIndexOf(globalCss, '.bottom-nav')).toBe(1000);
    expect(zIndexOf(globalCss, '.app-viewport')).toBeNull();
  });
});
