import { memo, useState, useContext } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AuthContext } from '../context/AuthContext';
import { nextOccurrence, parseDateDescriptor } from '../utils/recurrence';
import { purchasesEnabled } from '../utils/platform';
import { usePaymentsConfig } from '../utils/paymentsConfig';
import { thumbUrl } from '../utils/images';
import PartnerBadge from './PartnerBadge';
import { GroupAvatar } from './ChatAvatar';
import { timeAndPlace } from '../utils/place';

// Dispatched on every Pro-gate click (member-preview lock on group cards).
// AppRoutes listens for this and opens <ProModal />. Using a window event
// avoids threading a "showProModal" setter through context just so a card
// deep in a virtualized list can open the upgrade sheet.
export const PRO_MODAL_EVENT = 'jamie:open-pro-modal';
const openProModal = () => window.dispatchEvent(new CustomEvent(PRO_MODAL_EVENT));

// Renders an avatar image with graceful fallback. If the URL is missing, fails
// to load, or returns a non-image response (e.g. SPA index.html for a stale path),
// we drop the <img> entirely and show the initial-letter placeholder instead.
const AvatarImage = memo(({ src, alt, fallbackChar, placeholderStyle }) => {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  if (!src || broken) {
    return (
      <div className="avatar-placeholder" style={placeholderStyle}>
        {(fallbackChar || '?').slice(0, 1).toUpperCase()}
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={`card-img-fade${loaded ? ' loaded' : ''}`}
      onLoad={() => setLoaded(true)}
      onError={() => setBroken(true)}
    />
  );
});

export const GroupCard = memo(({
  group,
  isFavorite,
  isJoined,
  onFavorite,
  onJoin,
  onChat,
  onClick,
  onWaitlist
}) => {
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();
  usePaymentsConfig(); // re-render when the runtime payments config arrives
  const { user, isPro } = useContext(AuthContext) || {};
  const isAdmin = !!user?.is_admin;
  const isClub = group.type === 'club';
  // „☆ Partner" (Tina 16.11.2026): an official club's own event. The server
  // decides (backend utils/clubGate.js partnerSql) — the card only shows it:
  // yellow frame + the tab bottom left. Older servers send no flag → none.
  const isPartner = !!group.is_partner;

  // member_previews is embedded by the backend (up to 4 faces for every
  // viewer). Only the 4th (bottom-right) tile can be the Pro gate; the first
  // three show real avatars or empty "join" slots.
  const memberAvatars = Array.isArray(group.member_previews) ? group.member_previews : [];

  const maxMembers  = group.max_members || 10;
  const isFull      = group.members_count >= maxMembers;
  // Card avatar grid = 2×2 (4 tiles). members_count is the source of truth for
  // how populated the group is; member_previews (max 4 from the backend) are the
  // faces we can actually show.
  const GRID = 4;
  const count = group.members_count || 0;
  // Pro gate on the 4th tile: only when Pro is actually purchasable
  // (purchasesEnabled). Otherwise it advertised Pro while payments are OFF and,
  // combined with the backend's old 3-preview cap, made an 11-member group look
  // like 3 members (Thomas 2026-08-27). Never on native iOS (Apple 3.1.1),
  // clubs, Pro/admins, when nobody is hidden (≤3 members), or for a group the
  // viewer already JOINED — members see the whole roster since 2026-10-22
  // (server getGroupMembers), so they get the "+N" tile like everyone else.
  const showProGate = purchasesEnabled() && !isClub && !isPro && !isAdmin && !isJoined && count > 3;
  // Big group without a gate: reserve the last tile for a "+N" counter (mirrors
  // the detail page) so the group reads as "3 faces + N more", not "3 members".
  const hasOverflow  = !isClub && !showProGate && count > GRID;
  const avatarSlots  = (showProGate || hasOverflow) ? GRID - 1 : GRID;
  const visibleAvatars = isClub ? [] : memberAvatars.slice(0, avatarSlots);
  const overflowCount  = hasOverflow ? Math.max(0, count - visibleAvatars.length) : 0;
  // Empty "join" slots only for small groups (no gate, no overflow tile).
  const emptySpots   = (isClub || showProGate || hasOverflow)
    ? 0
    : Math.max(0, GRID - visibleAvatars.length);

  const locale = (i18n.resolvedLanguage || i18n.language || 'de').startsWith('en') ? 'en-US' : (i18n.resolvedLanguage || i18n.language || 'de').startsWith('it') ? 'it-IT' : ((i18n.resolvedLanguage || i18n.language || 'de').startsWith('fr') ? 'fr-FR' : (i18n.resolvedLanguage || i18n.language || 'de').startsWith('es') ? 'es-ES' : 'de-DE');
  // Recurring groups: badge tracks the next occurrence so a Tuesday meetup
  // never says "Gestern" on Wednesday — it just rolls forward to next Tuesday.
  const displayDate = nextOccurrence(group);
  const descriptor = parseDateDescriptor(displayDate, locale);
  // Badge sits in the corner of the card and shows just the "when" — Heute,
  // Morgen, Gestern, or a short month/day chip for other dates.
  let badgeLabel = null;
  if (descriptor) {
    if (descriptor.kind === 'today')     badgeLabel = t('groups.card.dateHeute');
    else if (descriptor.kind === 'tomorrow')  badgeLabel = t('groups.card.dateMorgen');
    else if (descriptor.kind === 'yesterday') badgeLabel = t('groups.card.dateGestern');
    else                                      badgeLabel = descriptor.date;
  }

  // The card title is the user-entered group title (max 15 chars); the
  // category is shown separately on the map + detail page. Fall back to the
  // category only for legacy groups that have no title. Hyphens → U+2011
  // (non-breaking hyphen) so titles like "Bar-Hopping" don't wrap.
  const title = ((group.name || group.title || group.category) || '').replace(/-/g, '‑');
  // One word that does not fit the line ends in „…" instead of being cut off
  // hard at the card's edge (test video 30.11.2026: „Weihnachtsf").
  const singleWord = !/\s/.test(title.trim());
  // Time (where the meetup has one) and the place's first part — two cards of
  // the same name on the same day were indistinguishable (test video
  // 30.11.2026: two „Weihnachtsfeier" on 3 Dec). Clubs show their place in
  // the row above already.
  const whereWhen = isClub ? '' : timeAndPlace(displayDate, group.location, locale);

  return (
    <div className={`group-card ${isFull ? 'full' : ''}${badgeLabel ? ' has-badge' : ''}${isPartner ? ' is-partner' : ''}`} onClick={onClick}>

      {/* ── Date badge ── */}
      {badgeLabel && <span className="card-badge">{badgeLabel}</span>}

      {/* ── Top text section ── */}
      <div className="card-header">
        <div className="card-text-area">
          <h3 className={`card-title${singleWord ? ' card-title--word' : ''}`}>{title}</h3>
          <div className="card-subtitle-row">
            {isClub ? (
              <>
                <span>{group.members_count || 0} {t('groups.card.members')}</span>
                {group.location && (
                  <span className="card-club-location">📍 {group.location}</span>
                )}
              </>
            ) : (
              <span>{group.members_count}/{maxMembers} {t('groups.card.members')}</span>
            )}
            {!isClub && group.is_private && <span className="card-private-badge">🔒</span>}
            {!isClub && isFull && <span className="card-private-badge">{t('groups.card.full')}</span>}
            {/* Icon-only like the sibling badges (🔒/🚀): the "Wöchentlich"
                text overflowed the narrow card column and got clipped. The
                detail page spells out "Jeden <Wochentag>" in full. */}
            {!isClub && group.is_recurring_weekly && (
              <span
                className="card-private-badge card-recurring-badge"
                title={t('groups.card.weeklyTitle')}
                aria-label={t('groups.card.weeklyTitle')}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="23 4 23 10 17 10"/>
                  <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
                </svg>
              </span>
            )}
            {group.is_boosted && <span className="card-private-badge">🚀</span>}
          </div>
          {whereWhen && <div className="card-where-when">{whereWhen}</div>}
        </div>
        {isClub && (
          <span className={`card-visibility-badge ${group.is_private ? 'private' : 'public'}`}>
            {group.is_private ? t('groups.card.privateBadge') : t('groups.card.publicBadge')}
          </span>
        )}
      </div>

      {/* ── Photo grid ── */}
      <div className="card-photo-grid">
        {isClub ? (
          <div className="avatar-slot card-club-full-image" style={{ gridColumn: '1 / -1', gridRow: '1 / -1', borderRadius: '9px' }}>
            {/* The club's cover, else its symbol — the chat list's picture
                (UI-Paket 30.11.2026), no letter of the category. */}
            <GroupAvatar
              size="fill"
              variant="cover"
              fade
              name={group.name || group.title || ''}
              type="club"
              image={group.image_url}
            />
          </div>
        ) : (
          <>
            {visibleAvatars.map((member) => (
              <div key={member.id} className="avatar-slot">
                <AvatarImage
                  src={thumbUrl(member.avatar_url)}
                  alt={member.name || ''}
                  fallbackChar={member.name}
                />
              </div>
            ))}
            {[...Array(emptySpots)].map((_, idx) => (
              <div key={`empty-${idx}`} className="avatar-slot empty">
                <button
                  className="avatar-gamble"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate(`/group/${group.id}`);
                  }}
                  aria-label={t('groups.card.joinAria')}
                >
                  <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                    <path d="M5 1v8M1 5h8"/>
                  </svg>
                </button>
              </div>
            ))}
            {/* Last tile: "+N" counter for big groups (no Pro gate). Makes an
                11-member group read as "3 faces + 8 more" instead of "3". */}
            {overflowCount > 0 && (
              <div className="avatar-slot avatar-more" aria-hidden="true">
                <span className="avatar-more-count">+{overflowCount}</span>
              </div>
            )}
            {/* 4th (bottom-right) tile: Pro gate for non-Pro non-admin. Only
                this tile is blurred + locked — the others stay clear. */}
            {showProGate && (
              <button
                type="button"
                className="avatar-slot pro-gate"
                onClick={(e) => {
                  e.stopPropagation();
                  openProModal();
                }}
                aria-label={t('groups.card.proGateAria')}
              >
                <span className="avatar-pro-gate-blur" aria-hidden="true" />
                <span className="card-pro-lock-badge" aria-hidden="true">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="4" y="11" width="16" height="10" rx="2.5" />
                    <path d="M8 11V8a4 4 0 1 1 8 0v3" />
                  </svg>
                </span>
              </button>
            )}
          </>
        )}
      </div>

      {/* ── „☆ Partner" tab, bottom left — mirror image of the date badge ── */}
      {isPartner && <PartnerBadge variant="tab" />}

    </div>
  );
});

export default GroupCard;
