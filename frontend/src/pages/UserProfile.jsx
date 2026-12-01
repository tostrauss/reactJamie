import { useState, useEffect, useContext, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { users, friends } from '../utils/api';
import { AuthContext } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { ReportModal } from '../components/ReportModal';
import { UserName } from '../components/UserName';
import VerifiedBadge from '../components/VerifiedBadge';
import { AttendanceTierBadge } from '../components/AttendanceTierBadge';
import { AttendanceTiersCard } from '../components/AttendanceTiersCard';
import { normalizeTier } from '../utils/attendanceTiers';
import { PhotoLightbox } from '../components/PhotoLightbox';
import { ProfilePhotoCarousel } from '../components/ProfilePhotoCarousel';
import { PinnwandMasonry } from '../components/PinnwandMasonry';
import { HallOfFameGrid } from '../components/HallOfFameGrid';
import { FriendMenuSheet } from '../components/FriendMenuSheet';
import { removePendingFriend } from '../utils/friendRequests';
import { isEmojiOnly } from '../utils/emoji';
import '../styles/home.css'; // .home-spinner (Hall-of-Fame loading state)
import '../styles/user-profile.css';

const BackIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
    <path d="M15 18l-6-6 6-6"/>
  </svg>
);

// The loading state in the shape of the page (test video 01.12.2026: a
// spinner on an empty page, while the event page before it showed
// placeholders). Drawn in the page's own classes, so the photo, the name row,
// the interests and the button land exactly where the content will. The back
// button already works — leaving a slow profile must not wait for it.
function UserProfileSkeleton({ onBack }) {
  const { t } = useTranslation();
  return (
    <div className="up-page up-skel" data-testid="user-profile-skeleton">
      <span className="sr-only" role="status">{t('common.loading')}</span>
      <div className="up-scroll-body">
        <div className="up-hero">
          <div className="skeleton up-skel-fill" aria-hidden="true" />
          <div className="up-hero-gradient" />
          <button type="button" className="up-back-btn" onClick={onBack} aria-label={t('common.back')}>
            <BackIcon />
          </button>
        </div>
        <div className="up-identity" aria-hidden="true">
          <div className="skeleton skeleton-line up-skel-place" />
          <div className="skeleton skeleton-line up-skel-name" />
        </div>
        <div className="up-tags" aria-hidden="true">
          {[76, 92, 64].map((w, i) => <div key={i} className="skeleton up-skel-pill" style={{ width: w }} />)}
        </div>
      </div>
      <div className="up-footer" aria-hidden="true">
        <div className="skeleton up-skel-cta" />
      </div>
    </div>
  );
}

export const UserProfile = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user: currentUser } = useContext(AuthContext);
  const toast = useToast();
  const { t } = useTranslation();

  const [profile, setProfile]               = useState(null);
  const [loading, setLoading]               = useState(true);
  // Tab held in the URL (?tab=halloffame) so opening a past event and swiping
  // back restores the tab. replace:true keeps the back stack clean.
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') === 'halloffame' ? 'halloffame' : 'pinnwand';
  const setActiveTab = (tab) => setSearchParams(prev => {
    const sp = new URLSearchParams(prev);
    if (tab === 'pinnwand') sp.delete('tab');
    else sp.set('tab', tab);
    return sp;
  }, { replace: true });
  // Abzeichen pill → Hall-of-Fame tab, scrolled to the badge card; focus
  // follows to the card heading (see Profile.jsx).
  const badgeCardRef = useRef(null);
  const [scrollToBadges, setScrollToBadges] = useState(false);
  const openBadges = () => { setActiveTab('halloffame'); setScrollToBadges(true); };
  useEffect(() => {
    if (!scrollToBadges || activeTab !== 'halloffame' || !badgeCardRef.current) return;
    const el = badgeCardRef.current;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    el.scrollIntoView?.({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
    el.querySelector('.attend-card-title')?.focus?.({ preventScroll: true });
    setScrollToBadges(false);
  }, [scrollToBadges, activeTab]);
  const [friendshipStatus, setFriendshipStatus] = useState('none');
  const [friendshipId, setFriendshipId]     = useState(null);
  const [isRequester, setIsRequester]       = useState(false);
  const [actionLoading, setActionLoading]   = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [showBlockConfirm, setShowBlockConfirm] = useState(false);
  // The ⋯ menu in the header (test video 01.12.2026).
  const [showMenu, setShowMenu] = useState(false);
  useEffect(() => { setShowMenu(false); }, [id]);
  // Index into `allPhotos` for the fullscreen viewer; null = closed.
  const [lightboxIndex, setLightboxIndex] = useState(null);
  const [pinnwandLightboxIndex, setPinnwandLightboxIndex] = useState(null);

  // Their Hall of Fame — public events only, server-side (Lea, 18.10.2026: the
  // tab showed nothing but the badges). Loaded once per profile, on first open.
  const [hofEvents, setHofEvents] = useState(null);
  useEffect(() => { setHofEvents(null); }, [id]);
  useEffect(() => {
    if (activeTab !== 'halloffame' || hofEvents !== null) return;
    let cancelled = false;
    users.getHallOfFame(id)
      .then(res => { if (!cancelled) setHofEvents(Array.isArray(res.data) ? res.data : []); })
      .catch(() => { if (!cancelled) setHofEvents([]); });
    return () => { cancelled = true; };
  }, [activeTab, id, hofEvents]);

  useEffect(() => {
    if (currentUser && currentUser.id === parseInt(id)) {
      navigate('/profile', { replace: true });
      return;
    }
    loadProfile();
    checkFriendship();
  }, [id, currentUser]);

  const loadProfile = async () => {
    try {
      setLoading(true);
      const res = await users.getById(id);
      const data = res.data;
      if (typeof data.interests === 'string') { try { data.interests = JSON.parse(data.interests); } catch { data.interests = []; } }
      if (typeof data.photos === 'string')    { try { data.photos    = JSON.parse(data.photos);    } catch { data.photos = []; } }
      if (typeof data.favorite_song === 'string' && data.favorite_song.startsWith('{')) {
        try { data.favorite_song = JSON.parse(data.favorite_song); } catch {}
      }
      setProfile(data);
    } catch {
      toast.error(t('userProfile.toast.loadError'));
    } finally {
      setLoading(false);
    }
  };

  const [blockedByMe, setBlockedByMe] = useState(false);

  const checkFriendship = async () => {
    try {
      const res = await friends.getStatus(id);
      setFriendshipStatus(res.data.status || 'none');
      setFriendshipId(res.data.friendship_id || null);
      setIsRequester(res.data.is_requester || false);
      setBlockedByMe(!!res.data.blocked_by_me);
    } catch {}
  };

  const handleBlock = async () => {
    setActionLoading(true);
    try {
      await friends.block(parseInt(id));
      setFriendshipStatus('blocked');
      setBlockedByMe(true);
      setShowBlockConfirm(false);
      toast.success(t('userProfile.toast.blocked', { name: profile?.name || '' }));
    } catch (err) {
      toast.error(err.response?.data?.error || t('userProfile.toast.blockError'));
    } finally {
      setActionLoading(false);
    }
  };

  const handleUnblock = async () => {
    setActionLoading(true);
    try {
      await friends.unblock(parseInt(id));
      setFriendshipStatus('none');
      setBlockedByMe(false);
      toast.success(t('userProfile.toast.unblocked'));
    } catch (err) {
      toast.error(err.response?.data?.error || t('userProfile.toast.blockError'));
    } finally {
      setActionLoading(false);
    }
  };

  const handleSendFriendRequest = async () => {
    setActionLoading(true);
    try {
      await friends.sendRequest(parseInt(id));
      setFriendshipStatus('pending');
      setIsRequester(true);
    } catch (err) {
      toast.error(err.response?.data?.error || t('userProfile.toast.sendError'));
    } finally { setActionLoading(false); }
  };

  const handleAcceptRequest = async () => {
    if (!friendshipId) return;
    setActionLoading(true);
    try { await friends.respondRequest(friendshipId, 'accept'); removePendingFriend(friendshipId); setFriendshipStatus('accepted'); }
    catch { toast.error(t('userProfile.toast.acceptError')); }
    finally { setActionLoading(false); }
  };

  const handleRejectRequest = async () => {
    if (!friendshipId) return;
    setActionLoading(true);
    try { await friends.respondRequest(friendshipId, 'reject'); removePendingFriend(friendshipId); setFriendshipStatus('none'); setFriendshipId(null); }
    catch { toast.error(t('userProfile.toast.rejectError')); }
    finally { setActionLoading(false); }
  };

  // „Freund entfernen“ lives in the ⋯ menu; the sheet asks first and calls
  // the API itself (FriendMenuSheet), this only follows the result.
  const handleFriendRemoved = () => {
    setFriendshipStatus('none');
    setFriendshipId(null);
    setIsRequester(false);
  };

  if (loading) return <UserProfileSkeleton onBack={() => navigate(-1)} />;

  if (!profile) {
    return (
      <div className="up-page up-loading">
        <div className="up-not-found">
          <div style={{ fontSize: 48 }}>😕</div>
          <p>{t('userProfile.notFound')}</p>
          <button className="up-cta-btn" onClick={() => navigate(-1)}>{t('userProfile.backBtn')}</button>
        </div>
      </div>
    );
  }

  // Age now comes from the API as a computed integer; DOB is never sent.
  const age = profile.age;
  // Header gallery, swiped Tinder-style — profile picture (avatar) first, then
  // wall photos. Deduped so an avatar also saved as photos[0] (new unified
  // model) isn't shown twice. First photo IS the profile picture.
  const allPhotos = [...new Set([profile.avatar_url, ...(profile.photos || [])].filter(Boolean))];
  // Pinnwand = the separate Pinterest-style "vibe check" gallery (NOT the
  // profile-photo carousel above).
  const pinnwandPhotos = profile.pinnwand || [];
  const song = profile.favorite_song;

  // ONE main action in the footer, the rest in the ⋯ menu (test video
  // 01.12.2026): „Nachricht senden“, „Freund entfernen“, „Nutzer melden“ and
  // „Blockieren“ stood over the capsule and took a third of the screen, and
  // „Freund entfernen“ was as big as the main action right beside it.
  const isFriend = friendshipStatus === 'accepted';
  const requestFromThem = friendshipStatus === 'pending' && !isRequester;

  const renderMainAction = () => {
    if (actionLoading) return <button type="button" className="up-cta-btn" disabled>{t('userProfile.actions.loading')}</button>;

    if (blockedByMe) {
      return (
        <button type="button" className="up-cta-btn up-cta-ghost" onClick={handleUnblock}>
          {t('userProfile.actions.unblock')}
        </button>
      );
    }

    if (isFriend) {
      // „Nachricht senden" in the club purple (Tina 07.11.2026): coral is
      // reserved for connecting — friend request, accept.
      return (
        <button type="button" className="up-cta-btn up-cta-purple" onClick={() => navigate(`/dm/${id}`)}>
          {t('userProfile.actions.message')}
        </button>
      );
    }
    if (friendshipStatus === 'pending') {
      if (isRequester) return <button type="button" className="up-cta-btn up-cta-muted" disabled>{t('userProfile.actions.requestSent')}</button>;
      return <button type="button" className="up-cta-btn" onClick={handleAcceptRequest}>{t('userProfile.actions.accept')}</button>;
    }
    // Since 07.11.2026 (Tina): the friend request is the coral primary, for
    // admins too — their DM to anyone sits in the ⋯ menu.
    return (
      <button type="button" className="up-cta-btn" onClick={handleSendFriendRequest}>
        {t('userProfile.actions.sendRequest')}
      </button>
    );
  };

  return (
    <div className="up-page">
    <div className="up-scroll-body">

      {/* ── Hero image / swipeable photo gallery ── */}
      <div className="up-hero">
        {allPhotos.length > 0
          ? <ProfilePhotoCarousel
              photos={allPhotos}
              imgClassName="up-hero-img"
              onPhotoTap={(i) => setLightboxIndex(i)}
            />
          : <div className="up-hero-placeholder">
              <span>{profile.name?.[0]?.toUpperCase()}</span>
            </div>
        }
        <div className="up-hero-gradient" />

        {/* Floating back button */}
        <button type="button" className="up-back-btn" onClick={() => navigate(-1)} aria-label={t('common.back')}>
          <BackIcon />
        </button>

        {/* ⋯ — everything but the main action: remove friend, decline,
            report, block (+ the admin DM). Report and block stay two taps
            away on every profile (store rule). */}
        <button
          type="button"
          className="up-more-btn"
          onClick={() => setShowMenu(true)}
          aria-label={t('userProfile.menuBtn', { name: profile.name })}
          aria-haspopup="dialog"
          aria-expanded={showMenu}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="19" cy="12" r="2" />
          </svg>
        </button>

        {/* Trusted badge — scalloped verified seal */}
        {profile.is_trusted_user && (
          <VerifiedBadge className="up-trusted-overlay" size={46} />
        )}
      </div>

      {/* ── Identity row ── */}
      <div className="up-identity">
        <div className="up-location">
          <span>{profile.location || t('userProfile.locationFallback')}</span>
        </div>
        <div className="up-name-col">
          <div className="up-name-age">
            <UserName className="up-name" name={profile.name?.toUpperCase()} age={age} />
          </div>
          {profile.is_pioneer && <span className="pioneer-tag">{t('common.pioneerBadge')}</span>}
          {/* Abzeichen-Stufe — the level only; their counts stay theirs. */}
          <AttendanceTierBadge tier={profile.attendance_step} variant="pill" onClick={openBadges} />
        </div>
      </div>

      {/* ── Interest tags ── */}
      {profile.interests?.length > 0 && (
        <div className="up-tags">
          {profile.interests.map((tag, i) => (
            <span key={i} className="up-tag">{tag}</span>
          ))}
        </div>
      )}

      {/* ── Bio card ── */}
      {profile.bio && (
        <div className="up-bio-card">
          <h3 className="up-bio-label">{t('userProfile.bioCardTitle')}</h3>
          {/* Emoji only → drawn large, as on the own profile (test video
              30.11.2026): a row of small symbols read like decoration. */}
          <p className={`up-bio-text${isEmojiOnly(profile.bio) ? ' profile-bio--emoji' : ''}`}>{profile.bio}</p>
        </div>
      )}

      {/* ── Tabs: Pinnwand / Hall of Fame ── */}
      <div className="up-tabs">
        <button
          className={`up-tab ${activeTab === 'pinnwand' ? 'up-tab-active' : ''}`}
          onClick={() => setActiveTab('pinnwand')}
        >
          {t('userProfile.tabs.pinnwand')}
        </button>
        <button
          className={`up-tab ${activeTab === 'halloffame' ? 'up-tab-active' : ''}`}
          onClick={() => setActiveTab('halloffame')}
        >
          {t('userProfile.tabs.halloffame')}
        </button>
      </div>

      {/* ── Photo grid ── */}
      {activeTab === 'pinnwand' && (
        pinnwandPhotos.length > 0 ? (
          <PinnwandMasonry
            photos={pinnwandPhotos}
            onOpen={setPinnwandLightboxIndex}
            itemAriaLabel={t('userProfile.viewPhotoAria')}
          />
        ) : (
          <div className="up-photo-grid">
            <p className="up-empty-photos">{t('userProfile.emptyPhotos')}</p>
          </div>
        )
      )}

      {activeTab === 'halloffame' && (
        <>
          {normalizeTier(profile.attendance_step) > 0 && (
            <div className="up-attend-wrap" ref={badgeCardRef}>
              <AttendanceTiersCard tier={profile.attendance_step} />
            </div>
          )}
          {hofEvents === null ? (
            <div className="up-hof-loading"><div className="home-spinner" /></div>
          ) : hofEvents.length > 0 ? (
            <div className="up-hof-events">
              <h3 className="up-hof-title">{t('userProfile.hofEvents')}</h3>
              <HallOfFameGrid events={hofEvents} onOpen={(event) => navigate(`/group/${event.id}`)} />
            </div>
          ) : normalizeTier(profile.attendance_step) > 0 ? null : (
            <div className="up-photo-grid">
              <p className="up-empty-photos">{t('userProfile.emptyHof')}</p>
            </div>
          )}
        </>
      )}

      {/* ── Favorite song ── */}
      {song && (
        <div className="up-song-card">
          {(song.cover || song.image)
            ? <img src={song.cover || song.image} alt="" className="up-song-art" loading="lazy" decoding="async" />
            : <div className="up-song-art up-song-art-placeholder">♪</div>
          }
          <div className="up-song-info">
            <p className="up-song-title">{song.name || song.title || (typeof song === 'string' ? song : '')}</p>
            {song.artist && <p className="up-song-artist">{song.artist}</p>}
          </div>
          <svg className="up-song-spotify" width="20" height="20" viewBox="0 0 24 24" fill="#1DB954">
            <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>
          </svg>
        </div>
      )}

    </div>{/* end up-scroll-body */}

      {/* ── Main action ── */}
      <div className="up-footer">
        {renderMainAction()}
      </div>

      {showMenu && (
        <FriendMenuSheet
          friend={{ friend_id: Number(id), name: profile.name }}
          onClose={() => setShowMenu(false)}
          onRemoved={handleFriendRemoved}
          // Admins can DM anyone without befriending them (backend allows
          // admin-involved threads); for friends it is the main action.
          showMessage={!!currentUser?.is_admin && !isFriend && !blockedByMe}
          showRemove={isFriend && !blockedByMe}
          onReject={requestFromThem && !blockedByMe ? handleRejectRequest : undefined}
          onReport={() => setShowReportModal(true)}
          onBlock={blockedByMe ? undefined : () => setShowBlockConfirm(true)}
        />
      )}

      {showReportModal && (
        <ReportModal type="user" id={parseInt(id)} name={profile.name} onClose={() => setShowReportModal(false)} />
      )}
      {showBlockConfirm && (
        <div className="modal-overlay" onClick={() => setShowBlockConfirm(false)}>
          <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 360 }}>
            <h2 className="modal-title">{t('userProfile.blockConfirm.title', { name: profile.name })}</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: 14, lineHeight: 1.5, marginBottom: 20 }}>
              {t('userProfile.blockConfirm.body')}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button className="up-cta-btn" onClick={handleBlock} disabled={actionLoading} style={{ background: '#e23b3b' }}>
                {actionLoading ? t('userProfile.actions.loading') : t('userProfile.blockConfirm.confirm')}
              </button>
              <button className="up-cta-btn up-cta-ghost" onClick={() => setShowBlockConfirm(false)}>
                {t('common.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      <PhotoLightbox
        photos={allPhotos}
        index={lightboxIndex}
        onIndex={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />
      <PhotoLightbox
        photos={pinnwandPhotos}
        index={pinnwandLightboxIndex}
        onIndex={setPinnwandLightboxIndex}
        onClose={() => setPinnwandLightboxIndex(null)}
      />
    </div>
  );
};

export default UserProfile;
