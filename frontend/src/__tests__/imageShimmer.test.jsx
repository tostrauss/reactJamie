import { describe, it, expect } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { markLoaded } from '../utils/images';

// Test video 30.11.2026: avatars and covers appeared a moment late, a gap or
// an empty frame in their place. An <img class="img-shimmer"> paints a quiet
// sheen as its own background until markLoaded marks it — on load or error.
describe('img-shimmer', () => {
  it('markLoaded marks the image on load and on error', () => {
    const { container } = render(
      <>
        <img alt="" className="img-shimmer" onLoad={markLoaded} onError={markLoaded} />
        <img alt="" className="img-shimmer" onLoad={markLoaded} onError={markLoaded} />
      </>,
    );
    const [ok, broken] = container.querySelectorAll('img');
    expect(ok).not.toHaveAttribute('data-loaded');
    fireEvent.load(ok);
    fireEvent.error(broken);
    expect(ok).toHaveAttribute('data-loaded', '1');
    expect(broken).toHaveAttribute('data-loaded', '1');
    // Without an event (or a stray call) nothing breaks.
    expect(() => markLoaded(undefined)).not.toThrow();
  });

  it('the sheen only runs while data-loaded is missing, and rests for reduced motion', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/global.css'), 'utf8');
    expect(css).toMatch(/\.img-shimmer:not\(\[data-loaded\]\)\s*\{[^}]*background-color:\s*var\(--bg-hover\)/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.img-shimmer:not\(\[data-loaded\]\)\s*\{\s*animation:\s*none/);
  });
});
