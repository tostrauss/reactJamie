import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import '../styles/detail-skeleton.css';

// The loading state of the two detail pages (test video 30.11.2026: a group
// opened with a bare „Laden...", a community with „Lade Club…"). One
// skeleton for both, drawn in the page's OWN layout classes (group-detail.css
// or club-detail.css, both loaded by the page that renders this), so the top
// bar, the hero and the first lines stand exactly where the content lands:
//
//   group  top bar · 2×2 member grid · button · info card
//   club   top bar · 16:9 cover · member strip · title, chips, text
//
// The back button already works — leaving a page that is slow to load must
// not wait for it. No word about a club or a group: while it loads, the page
// does not know whether it shows a community or a club.
const BackIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
    <path d="M19 12H5M12 19l-7-7 7-7" />
  </svg>
);

const Lines = ({ widths }) => widths.map((w, i) => (
  <div key={i} className="skeleton skeleton-line detail-skel-line" style={{ width: `${w}%` }} />
));

export function DetailSkeleton({ variant = 'group' }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const status = <span className="sr-only" role="status">{t('common.loading')}</span>;

  if (variant === 'club') {
    return (
      <div className="cd-page detail-skel" data-testid="detail-skeleton" data-variant="club">
        {status}
        <div className="cd-scroll">
          <div className="cd-top-bar">
            <button type="button" className="cd-back-btn" onClick={() => navigate(-1)} aria-label={t('common.back')}>
              <BackIcon />
            </button>
            <div className="detail-skel-top"><div className="skeleton skeleton-line detail-skel-top-title" /></div>
            <span className="detail-skel-top-slot" aria-hidden="true" />
          </div>
          <div className="cd-cover" aria-hidden="true"><div className="skeleton detail-skel-fill" /></div>
          <div className="cd-member-strip-wrap" aria-hidden="true">
            <div className="cd-member-strip detail-skel-strip">
              {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton detail-skel-chip" />)}
            </div>
          </div>
          <div className="cd-body" aria-hidden="true">
            <div className="skeleton skeleton-line detail-skel-heading" style={{ width: '72%' }} />
            <div className="detail-skel-pills">
              {[64, 52, 70].map((w, i) => <div key={i} className="skeleton detail-skel-pill" style={{ width: w }} />)}
            </div>
            <div><Lines widths={[92, 86, 95, 60]} /></div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="gd-page detail-skel" data-testid="detail-skeleton" data-variant="group">
      {status}
      <div className="gd-scroll">
        <div className="gd-top-bar">
          <button type="button" className="gd-back-btn" onClick={() => navigate(-1)} aria-label={t('common.back')}>
            <BackIcon />
          </button>
          <div className="detail-skel-top"><div className="skeleton skeleton-line detail-skel-top-title" /></div>
          <span className="detail-skel-top-slot" aria-hidden="true" />
        </div>
        <div className="gd-photo-grid-wrapper" aria-hidden="true">
          <div className="gd-photo-grid detail-skel-grid">
            {[0, 1, 2, 3].map((i) => <div key={i} className="detail-skel-tile"><div className="skeleton detail-skel-fill" /></div>)}
          </div>
        </div>
        <div className="detail-skel-cta" aria-hidden="true"><div className="skeleton detail-skel-cta-pill" /></div>
        <div className="gd-body" aria-hidden="true">
          <div className="detail-skel-card">
            <Lines widths={[58, 40]} />
            <div className="skeleton skeleton-line detail-skel-heading" style={{ width: '66%' }} />
            <Lines widths={[94, 88, 70]} />
          </div>
        </div>
      </div>
    </div>
  );
}

export default DetailSkeleton;
