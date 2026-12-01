import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import useSheetSwipeDown from '../hooks/useSheetSwipeDown';

// Swipe down closes a bottom sheet (Tobi 01.12.2026: the „+“ sheet only
// closed through „Abbrechen“).

function Sheet({ onClose, open = true }) {
  const ref = useSheetSwipeDown(onClose, open);
  if (!open) return null;
  return <div data-testid="sheet" ref={ref}><button type="button">Option</button></div>;
}

const touch = (x, y) => ({ touches: [{ clientX: x, clientY: y }] });

function drag(el, points) {
  fireEvent.touchStart(el, touch(...points[0]));
  for (const p of points.slice(1)) fireEvent.touchMove(el, touch(...p));
  fireEvent.touchEnd(el, { touches: [] });
}

describe('useSheetSwipeDown', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('closes after a long pull down, once the sheet has slid out', () => {
    const onClose = vi.fn();
    const { getByTestId } = render(<Sheet onClose={onClose} />);
    const el = getByTestId('sheet');
    drag(el, [[100, 300], [100, 320], [100, 420]]);
    expect(el.style.transform).toBe('translateY(100%)');
    expect(onClose).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(250); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('follows the finger and springs back after a short, slow pull', () => {
    const onClose = vi.fn();
    const { getByTestId } = render(<Sheet onClose={onClose} />);
    const el = getByTestId('sheet');
    fireEvent.touchStart(el, touch(100, 300));
    fireEvent.touchMove(el, touch(100, 330));
    expect(el.style.transform).toBe('translateY(30px)');
    act(() => { vi.advanceTimersByTime(300); });   // paused: no flick
    fireEvent.touchEnd(el, { touches: [] });
    expect(el.style.transform).toBe('');
    act(() => { vi.advanceTimersByTime(500); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on a short but fast flick', () => {
    const onClose = vi.fn();
    const { getByTestId } = render(<Sheet onClose={onClose} />);
    const el = getByTestId('sheet');
    fireEvent.touchStart(el, touch(100, 300));
    act(() => { vi.advanceTimersByTime(20); });
    fireEvent.touchMove(el, touch(100, 315));
    act(() => { vi.advanceTimersByTime(20); });
    fireEvent.touchMove(el, touch(100, 345));
    fireEvent.touchEnd(el, { touches: [] });
    act(() => { vi.advanceTimersByTime(250); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores upward and sideways swipes', () => {
    const onClose = vi.fn();
    const { getByTestId } = render(<Sheet onClose={onClose} />);
    const el = getByTestId('sheet');
    drag(el, [[100, 300], [100, 200], [100, 100]]);
    drag(el, [[100, 300], [220, 310], [320, 420]]);
    act(() => { vi.advanceTimersByTime(500); });
    expect(el.style.transform).toBe('');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves the gesture to the browser while the sheet content is scrolled down', () => {
    const onClose = vi.fn();
    const { getByTestId } = render(<Sheet onClose={onClose} />);
    const el = getByTestId('sheet');
    el.scrollTop = 40;
    drag(el, [[100, 300], [100, 330], [100, 450]]);
    act(() => { vi.advanceTimersByTime(500); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('prevents the default of a downward drag, so no scroll and no click follow', () => {
    const { getByTestId } = render(<Sheet onClose={() => {}} />);
    const el = getByTestId('sheet');
    fireEvent.touchStart(el, touch(100, 300));
    const notPrevented = fireEvent.touchMove(el, touch(100, 340));
    expect(notPrevented).toBe(false);
  });
});
