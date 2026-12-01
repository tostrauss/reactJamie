import { useEffect, useRef } from 'react';

// Swipe DOWN to close a bottom sheet (Tobi 01.12.2026, TestFlight 1.4.7: the
// „+“ sheet shows a grab handle, but only „Abbrechen“ closed it). The sheet
// follows the finger and, let go far or fast enough, slides out and closes;
// otherwise it springs back.
//
// Touch events, not pointer events (unlike useSwipeDismiss): a sheet may
// scroll, and on iOS the browser cancels a pointer the moment it claims the
// vertical pan. A non-passive touchmove can decide per gesture instead — the
// sheet is only dragged when its content is scrolled to the top and the
// finger moves down; every other gesture stays the browser's (scrolling the
// sheet, sideways swipes). A mouse has the backdrop and the button.
//
// What is easy to get wrong:
//  - `animation: none` from the first drag on: slideUp animates transform and
//    would fight the finger in its first 300 ms.
//  - The exit ends on a timer, not transitionend: under Reduce Motion every
//    transition is cut to 0.01 ms (global.css).
//  - No click follows a drag: the touchmoves are preventDefault-ed, so the
//    browser never synthesises one — an option under the finger is not opened.

const SLOP = 8;               // px before the gesture locks to an axis
const COMMIT_DY = 90;         // px downward that close on release…
const FLICK_SPEED = 0.5;      // …or a flick this fast (px/ms over the last ~100 ms)
const FLICK_MIN_DY = 24;      //    once it travelled at least this far
const VELOCITY_WINDOW = 100;  // ms
const EXIT_MS = 200;
const SPRING_MS = 200;

export default function useSheetSwipeDown(onClose, enabled = true) {
  const ref = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return undefined;

    let g = null;            // { x0, y0, dy, dragging, samples }
    let leaving = false;
    let exitTimer = null;

    const paint = (dy, ms) => {
      el.style.transition = ms ? `transform ${ms}ms ease` : 'none';
      el.style.transform = dy ? `translateY(${dy}px)` : '';
    };

    const onStart = (e) => {
      if (leaving || e.touches.length !== 1) { g = null; return; }
      const t = e.touches[0];
      g = { x0: t.clientX, y0: t.clientY, dy: 0, dragging: false, samples: [[Date.now(), t.clientY]] };
    };

    const onMove = (e) => {
      if (!g) return;
      const t = e.touches[0];
      const dx = t.clientX - g.x0;
      const dy = t.clientY - g.y0;
      if (!g.dragging) {
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
        // Sideways, upward, or the sheet's own content is scrolled down: not
        // ours — the browser scrolls.
        if (Math.abs(dx) > Math.abs(dy) || dy < 0 || el.scrollTop > 0) { g = null; return; }
        g.dragging = true;
        el.style.animation = 'none';
        el.style.willChange = 'transform';
      }
      if (e.cancelable) e.preventDefault();
      g.dy = Math.max(0, dy);
      g.samples.push([Date.now(), t.clientY]);
      if (g.samples.length > 12) g.samples.shift();
      paint(g.dy, 0);
    };

    const springBack = () => {
      paint(0, SPRING_MS);
      el.style.willChange = '';
    };

    const onEnd = () => {
      const cur = g;
      g = null;
      if (!cur || !cur.dragging) return;
      const now = Date.now();
      const [tEnd, yEnd] = cur.samples[cur.samples.length - 1];
      const base = cur.samples.find(([ts]) => now - ts <= VELOCITY_WINDOW);
      const speed = base && tEnd > base[0] ? (yEnd - base[1]) / (tEnd - base[0]) : 0;
      const flick = cur.dy >= FLICK_MIN_DY && speed >= FLICK_SPEED;
      if (cur.dy >= COMMIT_DY || flick) {
        leaving = true;
        el.style.transition = `transform ${EXIT_MS}ms ease-in`;
        el.style.transform = 'translateY(100%)';
        exitTimer = setTimeout(() => closeRef.current?.(), EXIT_MS);
      } else {
        springBack();
      }
    };

    const onCancel = () => {
      const cur = g;
      g = null;
      if (cur?.dragging) springBack();
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onCancel);
    return () => {
      clearTimeout(exitTimer);
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onCancel);
    };
  }, [enabled]);

  return ref;
}
