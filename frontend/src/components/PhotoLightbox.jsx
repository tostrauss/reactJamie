import { useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

/**
 * Full-screen photo viewer. Tap a thumbnail anywhere → see the photo large.
 *
 * Props:
 *   photos    - string[] of image URLs
 *   index     - currently shown index (controlled)
 *   onIndex   - (newIndex) => void   — move to another photo
 *   onClose   - () => void           — dismiss
 *   renderCaption - optional (index) => node — a line under the photo (e.g.
 *               who shared it + a delete button in the Hall-of-Fame gallery)
 *
 * Render nothing when index is null/undefined. Supports:
 *   • tap backdrop / ✕ to close
 *   • on-screen ‹ › arrows + ← → keys when there's more than one photo
 *   • Esc to close
 *
 * Rendered into <body> through a portal, NOT where the page puts it (test
 * video 01.12.2026: the nav capsule stayed on top of the photo and hid its
 * lower edge). The pages render this inside .app-viewport, the capsule is its
 * sibling in #root — and WebKit turns a scroller with
 * `-webkit-overflow-scrolling: touch` into a stacking context of its own, at
 * z 0, so nothing inside it could rise above the capsule (z 1000), whatever
 * its own z-index. Chrome has no such context, which is why it only showed on
 * the iPhone. From <body> the viewer's z 11000 counts against the whole app,
 * whichever scroller a page opens it from.
 */
export function PhotoLightbox({ photos, index, onIndex, onClose, renderCaption }) {
  const { t } = useTranslation();
  const open = index != null && Array.isArray(photos) && photos.length > 0;
  const count = photos?.length || 0;

  const go = useCallback((dir) => {
    if (!open) return;
    const next = (index + dir + count) % count;
    onIndex(next);
  }, [open, index, count, onIndex]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
    };
    window.addEventListener('keydown', onKey);
    // Lock body scroll while open
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, go, onClose]);

  if (!open) return null;
  const caption = renderCaption ? renderCaption(index) : null;

  return createPortal(
    <div className="lightbox-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <button className="lightbox-close" onClick={onClose} aria-label={t('lightbox.close')}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
          <path d="M18 6L6 18M6 6l12 12"/>
        </svg>
      </button>

      {count > 1 && (
        <button
          className="lightbox-nav lightbox-nav--prev"
          onClick={(e) => { e.stopPropagation(); go(-1); }}
          aria-label={t('lightbox.prevPhoto')}
        >
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6"/>
          </svg>
        </button>
      )}

      {/* Stop propagation on the image so tapping it doesn't close */}
      <img
        className="lightbox-img"
        src={photos[index]}
        alt=""
        onClick={(e) => e.stopPropagation()}
      />

      {count > 1 && (
        <button
          className="lightbox-nav lightbox-nav--next"
          onClick={(e) => { e.stopPropagation(); go(1); }}
          aria-label={t('lightbox.nextPhoto')}
        >
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 18l6-6-6-6"/>
          </svg>
        </button>
      )}

      {caption && (
        <div className="lightbox-caption" onClick={(e) => e.stopPropagation()}>
          {caption}
        </div>
      )}

      {count > 1 && (
        <div className="lightbox-counter">{index + 1} / {count}</div>
      )}
    </div>,
    document.body,
  );
}

export default PhotoLightbox;
