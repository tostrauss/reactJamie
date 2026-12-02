import { useState, useEffect, useContext, Suspense } from 'react';
import { useParams, useNavigate, useLocation, Navigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { serverErrorMessage } from '../utils/apiError';
import { GoogleMap, Marker, useLoadScript } from '@react-google-maps/api';
import { MapErrorBoundary } from '../components/MapErrorBoundary';
import { groups, clubs, reviews } from '../utils/api';
import { AuthContext } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { ReportModal } from '../components/ReportModal';
import { MapsChooser } from '../components/MapsChooser';
import { UserName } from '../components/UserName';
import VerifiedBadge from '../components/VerifiedBadge';
import StarIcon from '../components/StarIcon';
import GroupDetailPills from '../components/GroupDetailPills';
import EventDealRow from '../components/EventDealRow';
import DetailSkeleton from '../components/DetailSkeleton';
import { markLoaded, thumbUrl, chatImageUrl } from '../utils/images';
import { AttendanceTierBadge } from '../components/AttendanceTierBadge';
import { EventReviewModal } from '../components/EventReviewModal';
import AvatarGateModal from '../components/AvatarGateModal';
import DailyLimitModal from '../components/DailyLimitModal';
import { ChatNudgeSheet } from '../components/ChatNudgeSheet';
import { nextOccurrence, utcDayStart, viennaTodayUTC } from '../utils/recurrence';
import { formatEventDate, eventDateLocale } from '../utils/eventDate';
import { REVIEW_MAX_PARTICIPANTS } from '../utils/attendanceTiers';
import { shareLink } from '../utils/share';
import { openCalendar } from '../utils/calendarExport';
import { proUpsellAllowed } from '../utils/platform';
import { usePaymentsConfig } from '../utils/paymentsConfig';
import { groupAgeLabel } from '../utils/ageRange';
import '../styles/group-detail.css';

// Lazy-load: pulls Stripe SDK only when the owner opens the modal.
import { lazyWithReload } from '../utils/lazyRetry';
const BoostModal = lazyWithReload(() => import('../components/BoostModal').then(m => ({ default: m.BoostModal })));

// Stable empty libraries array — recreating this triggers a Google Maps reload
const MAP_LIBRARIES = [];

// Returns "{min}-{max}" with 60+ cap, or null if either bound is missing.

// Local YYYY-MM-DD (timezone-safe) — used as the date input `min` so past
// event dates can't be picked (a past date hides the event from the map).
const localTodayStr = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const GROUP_MAP_STYLES = [
  { elementType: 'geometry',           stylers: [{ color: '#1a1a2e' }] },
  { elementType: 'labels.icon',        stylers: [{ visibility: 'off' }] },
  { elementType: 'labels.text.fill',   stylers: [{ color: '#7b7b9a' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#1a1a2e' }] },
  { featureType: 'road',         elementType: 'geometry.fill', stylers: [{ color: '#2d2d4e' }] },
  { featureType: 'road.highway', elementType: 'geometry',      stylers: [{ color: '#3d3d6b' }] },
  { featureType: 'water',        elementType: 'geometry',      stylers: [{ color: '#0d1b2a' }] },
  { featureType: 'poi.park',     elementType: 'geometry',      stylers: [{ color: '#162030' }] },
];

function GroupMiniMap({ lat, lng }) {
  const { t } = useTranslation();
  const [chooserOpen, setChooserOpen] = useState(false);
  const { isLoaded } = useLoadScript({
    googleMapsApiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? '',
    libraries: MAP_LIBRARIES,
  });
  if (!isLoaded) return <div className="gd-mini-map gd-mini-map--loading" />;
  const pos = { lat, lng };
  return (
    <>
      <div className="gd-mini-map">
        <GoogleMap
          mapContainerClassName="gd-mini-map-canvas"
          center={pos}
          zoom={14}
          options={{
            styles: GROUP_MAP_STYLES,
            // The canvas colour before the tiles arrive — Google's default is
            // a light grey, which flashed white on the dark page (test video
            // 30.11.2026). The styled geometry's own colour, as MapView does.
            backgroundColor: GROUP_MAP_STYLES[0].stylers[0].color,
            disableDefaultUI: true,
            // Static location preview — the tap layer below opens the directions
            // chooser instead of letting the user pan this tiny map.
            gestureHandling: 'none',
            clickableIcons: false,
          }}
        >
          <Marker position={pos} />
        </GoogleMap>
        {/* Tap anywhere on the map → choose Apple Maps / Google Maps */}
        <button
          type="button"
          className="gd-mini-map-tap"
          onClick={() => setChooserOpen(true)}
          aria-label={t('map.openDirectionsAria')}
        >
          <span className="gd-mini-map-route">🧭 {t('map.routeLabel')}</span>
        </button>
      </div>
      {chooserOpen && (
        <MapsChooser lat={lat} lng={lng} onClose={() => setChooserOpen(false)} />
      )}
    </>
  );
}

// Google Calendar export — see utils/calendarExport.js for the +2h fix.

// "Heute"/"Morgen" instead of the literal date when the event is that close
// (Tina, 2026-06-12) — same behavior the Home cards already have. Reuses the
// groups.card.* keys so card and detail page always say the same word.
// UTC on both sides — `d` is a Vienna wall-clock value tagged UTC, exactly as
// formatEventDate already assumes. Reading it with the local getters put
// a 22:00 event on the next calendar day, so this header said "Morgen" while
// the info row four lines down said "15. Sep, 22:00" — two contradictory days
// on one screen (finding 18).
const relativeDayLabel = (d, t) => {
  const diff = Math.round((utcDayStart(d) - viennaTodayUTC()) / 86400000);
  if (diff === 0) return t('groups.card.dateHeute');
  if (diff === 1) return t('groups.card.dateMorgen');
  return null;
};

const formatHeaderDate = (dateStr, locale, t) => {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d)) return null;
  const rel = relativeDayLabel(d, t);
  if (rel) return rel;
  const weekday = d.toLocaleDateString(locale, { weekday: 'long', timeZone: 'UTC' });
  const day = d.getUTCDate();
  const month = d.getUTCMonth() + 1;
  return `${weekday} - ${day}.${month}.`;
};

const formatShortDate = (dateStr, t) => {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d)) return null;
  const rel = relativeDayLabel(d, t);
  if (rel) return rel;
  return `${d.getUTCDate()}.${d.getUTCMonth() + 1}.`;
};

const today = () => {
  const d = new Date();
  return d.toISOString().split('T')[0];
};
const nowTime = () => {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export const GroupDetail = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useContext(AuthContext);
  const toast = useToast();
  const { t, i18n } = useTranslation();
  usePaymentsConfig(); // re-render when the runtime payments config arrives
  const dateLocale = eventDateLocale(i18n.resolvedLanguage || i18n.language);

  const [group, setGroup] = useState(null);
  const [members, setMembers] = useState([]);
  // Pro gate (parity with the Home card): non-Pro non-members get only the
  // first 3 members + total_count; the next grid slot renders as a locked tile.
  const [membersGated, setMembersGated] = useState(false);
  const [membersTotal, setMembersTotal] = useState(null);
  const [loading, setLoading] = useState(true);
  const [isJoined, setIsJoined] = useState(false);
  const [joinRequestStatus, setJoinRequestStatus] = useState(null);
  // Attempt budget spent (two rejections). Separate from the status: after ONE
  // rejection the person may still ask again, so the CTA must stay live.
  const [joinBlocked, setJoinBlocked] = useState(false);
  const [joinBusy, setJoinBusy] = useState(false);
  const [waitlistStatus, setWaitlistStatus] = useState(null);
  const [waitlistPosition, setWaitlistPosition] = useState(null);
  const [waitlistLoading, setWaitlistLoading] = useState(false);
  const [isFavorited, setIsFavorited] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [showBoostModal, setShowBoostModal] = useState(false);
  const [showAvatarGate, setShowAvatarGate] = useState(false);
  // 'join' | null — the "Tageslimit erreicht" sheet (Tina 28.10.2026).
  const [dailyLimitVariant, setDailyLimitVariant] = useState(null);
  // 'created' | 'joined' | null — Tina's „bring them into the chat" sheet
  // (notification concept 03.11.2026). 'created' arrives via router state from
  // CreateGroup; 'joined' follows a direct join of a group or event.
  const [chatNudge, setChatNudge] = useState(null);
  const routerLocation = useLocation();
  // CreateGroup hands over { justCreated: true }. Consumed once and wiped from
  // the history entry, so back/forward or a reload never shows it again.
  useEffect(() => {
    if (!routerLocation.state?.justCreated) return;
    setChatNudge('created');
    navigate(routerLocation.pathname, { replace: true, state: null });
  }, [routerLocation.state, routerLocation.pathname, navigate]);
  const closeChatNudge = () => {
    if (chatNudge === 'joined') window.dispatchEvent(new Event('jamie:push-prompt-after-join'));
    setChatNudge(null);
  };
  // Post-event attendance review, re-openable from the event page (the auto-
  // popup is one-shot; this is the way back in after skipping/closing).
  const [reviewPayload, setReviewPayload] = useState(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  // Which group the review check below has settled for, and whether it
  // offered a review. The not-held pill waits for it (no flash while it
  // loads), and stays away for good once a review was offered — after its
  // modal closes too (review 16.11.2026).
  const [reviewCheck, setReviewCheck] = useState({ groupId: null, offered: false });
  // The owner's „Hat nicht stattgefunden“ on a big past meetup is on its way.
  const [notHeldBusy, setNotHeldBusy] = useState(false);

  // Club events state
  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [showCreateEvent, setShowCreateEvent] = useState(false);
  const [eventForm, setEventForm] = useState({ name: '', description: '', date: today(), time: nowTime(), location: '', max_members: 20 });
  const [eventSubmitting, setEventSubmitting] = useState(false);
  const [joiningEventId, setJoiningEventId] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    const fetchData = async () => {
      setLoading(true);
      try {
        let groupRes, membersRes;
        try {
          // Both at once, and no favourites list on top: the three calls ran
          // one after another and the placeholders stood for ~4.5 s (test
          // video 02.12.2026). The server already answers is_favorite on the
          // entity itself.
          [groupRes, membersRes] = await Promise.all([
            groups.getById(id),
            groups.getMembers(id).catch(() => ({ data: [] })),
          ]);
        } catch {
          [groupRes, membersRes] = await Promise.all([
            clubs.getById(id),
            clubs.getMembers(id).catch(() => ({ data: [] })),
          ]);
        }
        if (controller.signal.aborted) return;
        const entity = groupRes.data;
        const isClubType = entity.type === 'club';
        setIsFavorited(!!entity.is_favorite);
        setGroup(entity);
        setIsJoined(!!entity.is_member);
        setJoinRequestStatus(entity.join_request_status || null);
        setJoinBlocked(!!entity.join_request_blocked);
        setWaitlistStatus(entity.waitlist_status || null);
        setWaitlistPosition(entity.waitlist_position || null);
        // Groups endpoint returns { members, total_count, gated } for Pro-gating;
        // clubs endpoint still returns a flat array. Normalize to an array.
        const memberData = membersRes.data;
        if (Array.isArray(memberData)) {
          setMembers(memberData);
          setMembersGated(false);
          setMembersTotal(null);
        } else {
          setMembers(memberData?.members || []);
          setMembersGated(!!memberData?.gated);
          setMembersTotal(memberData?.total_count ?? null);
        }

        if (isClubType) {
          setEventsLoading(true);
          clubs.getEvents(id)
            .then(r => { if (!controller.signal.aborted) setEvents(r.data || []); })
            .catch(() => {})
            .finally(() => { if (!controller.signal.aborted) setEventsLoading(false); });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          toast.error(t('groups.detail.toast.loadError'));
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    fetchData();
    return () => controller.abort();
  }, [id]);

  // Am I allowed to (re)open the post-event attendance review for this event?
  // Only for one-off group events I'm a member of that ended 6h+ ago and that I
  // haven't reviewed yet. The endpoint 404s otherwise → button stays hidden.
  useEffect(() => {
    const ended = group?.date && (new Date(group.date).getTime() + 6 * 60 * 60 * 1000 < Date.now());
    if (!group || group.type !== 'group' || !isJoined || group.is_recurring_weekly || !ended) {
      setReviewPayload(null);
      setReviewCheck({ groupId: group?.id ?? null, offered: false });
      return;
    }
    let cancelled = false;
    reviews.getForGroup(group.id)
      .then(r => {
        if (cancelled) return;
        setReviewPayload(r.data);
        setReviewCheck({ groupId: group.id, offered: true });
      })
      .catch(() => {
        if (cancelled) return;
        setReviewPayload(null);
        // A re-run after the review was answered 404s — it was offered all the same.
        setReviewCheck(c => (c.groupId === group.id ? c : { groupId: group.id, offered: false }));
      });
    return () => { cancelled = true; };
  }, [group, isJoined]);

  // „Hat nicht stattgefunden“ straight from the event page (Tina 16.11.2026,
  // decision 4): „Wer war dabei?“ — the review modal, the only way to this
  // flag until now — is asked only about meetups of at most
  // REVIEW_MAX_PARTICIPANTS people, so the owner of a bigger one had no way
  // to say it never happened, and it stayed in Memories and the Hall of Fame.
  // The server's not_held branch runs before its size gate (reviewController
  // submitReview); an owner's report flags the meetup for everyone. No undo
  // exists — hence the confirm.
  const handleNotHeld = async () => {
    if (notHeldBusy) return;
    if (!window.confirm(t('groups.detail.notHeld.confirm', { name: group?.name || group?.title || '' }))) return;
    setNotHeldBusy(true);
    try {
      await reviews.notHeld(group.id);
      setGroup(g => ({ ...g, did_not_take_place: true }));
      toast.success(t('groups.detail.notHeld.done'));
    } catch (error) {
      // 409: the server already has the owner's answer (another tab, another
      // device) — the pill cannot work any more, so it goes.
      if (error?.response?.status === 409) setGroup(g => ({ ...g, has_reviewed: true }));
      toast.error(serverErrorMessage(error, t, 'errors.generic'));
    } finally {
      setNotHeldBusy(false);
    }
  };

  const handleFavoriteToggle = async () => {
    const wasFav = isFavorited;
    setIsFavorited(!wasFav);
    try {
      group?.type === 'club' ? await clubs.toggleFavorite(id) : await groups.toggleFavorite(id);
    } catch {
      setIsFavorited(wasFav);
      toast.error(t('groups.detail.toast.favError'));
    }
  };

  // Re-fetch the roster and re-derive the Pro-gate state. Hand-patching the
  // members array after join/leave left gated/total stale. Joining lifts the
  // gate (members see everyone since 2026-10-22), leaving brings it back —
  // either way the server's `gated` flag is the only truth here.
  const refreshMembers = async (isClub) => {
    try {
      const res = isClub ? await clubs.getMembers(id) : await groups.getMembers(id);
      const data = res.data;
      if (Array.isArray(data)) {
        setMembers(data);
        setMembersGated(false);
        setMembersTotal(null);
      } else {
        setMembers(data?.members || []);
        setMembersGated(!!data?.gated);
        setMembersTotal(data?.total_count ?? null);
      }
    } catch { /* keep the optimistic local state */ }
  };

  const handleJoinToggle = async () => {
    // Join gate: no profile photo → prompt to upload first (Tina 2026-08-02).
    if (!isJoined && !user?.avatar_url) { setShowAvatarGate(true); return; }
    if (joinBusy) return;   // the round trip below is 3-4 requests long
    // Leaving confirms, like every other destructive action in the app
    // (delete group, delete event, delete club, remove member, remove friend).
    // It was the one outlier, on a button that sits right under the map where
    // a thumb brushes it while scrolling — and it is not a quiet local toggle:
    // the server posts a permanent "… hat die Gruppe verlassen 👋" system
    // message into the chat everyone reads and hands the freed seat to the
    // waitlist immediately. On a full group that cannot be undone, because
    // re-joining then answers "Group is full". The wording names the real cost,
    // which is the rejoin cap rather than the chat message.
    // Placed in the handler, not on the button, so all call sites are covered.
    if (isJoined) {
      const isClubEntity = group?.type === 'club';
      const msg = isClubEntity
        ? t('clubDetail.confirmLeave')
        : t('groups.detail.delete.confirmLeave');
      if (!window.confirm(msg)) return;
    }
    setJoinBusy(true);
    try {
      const isClub = group?.type === 'club';
      if (isJoined) {
        isClub ? await clubs.leave(id) : await groups.leave(id);
        setIsJoined(false);
        setJoinRequestStatus(null);
        setJoinBlocked(false);
        setMembers(prev => prev.filter(m => m.id !== user.id));
        const response = isClub ? await clubs.getById(id) : await groups.getById(id);
        setGroup(response.data);
        await refreshMembers(isClub);
      } else {
        const res = isClub ? await clubs.join(id) : await groups.join(id);
        // A direct join of a group/event first shows „Sag kurz Hallo"; the
        // contextual push ask (NotificationPrompt) then waits until that sheet
        // closes, so the two never stack.
        const helloSheet = !isClub && res.data?.status !== 'pending';
        if (!helloSheet) window.dispatchEvent(new Event('jamie:push-prompt-after-join'));
        if (res.data?.status === 'pending') {
          setJoinRequestStatus('pending');
          toast.success(t('groups.detail.toast.requestSent'));
        } else {
          setIsJoined(true);
          if (helloSheet) setChatNudge('joined');
          setMembers(prev => [...prev, { id: user.id, name: user.name, avatar_url: user.avatar_url }]);
          const response = isClub ? await clubs.getById(id) : await groups.getById(id);
          setGroup(response.data);
          await refreshMembers(isClub);
        }
      }
    } catch (error) {
      // Server-side avatar gate (2026-08-04): the local pre-check above can
      // miss a stale `user` (avatar removed on another device) — the backend
      // 403s with requiresAvatar, route that into the same prompt.
      if (error.response?.data?.requiresAvatar) { setShowAvatarGate(true); return; }
      // Daily limit for free accounts (2 groups/events per Vienna day,
      // utils/dailyLimits.js on the server). Tina 28.10.2026: the "Tageslimit
      // erreicht" sheet comes FIRST — info before any upsell, so nobody reads
      // the refusal as "I can never join groups again". The sheet itself shows
      // the Pro section only where buying is possible (App Review 3.1.1).
      if (error.response?.data?.code === 'DAILY_JOIN_LIMIT') {
        setDailyLimitVariant('join');
        return;
      }
      // Page was open before the owner used up our last attempt - flip to the
      // honest state rather than leaving a live button that keeps 403ing.
      if (error.response?.data?.code === 'JOIN_REQUEST_BLOCKED') setJoinBlocked(true);
      toast.error(serverErrorMessage(error, t, 'groups.detail.toast.joinLeaveError'));
    } finally {
      setJoinBusy(false);
    }
  };

  const handleJoinWaitlist = async () => {
    setWaitlistLoading(true);
    try {
      const isClub = group?.type === 'club';
      const res = isClub ? await clubs.joinWaitlist(id) : await groups.joinWaitlist(id);
      setWaitlistStatus('waiting');
      setWaitlistPosition(res.data?.position || null);
      toast.success(res.data?.position
        ? t('groups.detail.toast.waitlistJoinedPos', { position: res.data.position })
        : t('groups.detail.toast.waitlistJoined')
      );
    } catch (err) {
      toast.error(err.response?.data?.error || t('groups.detail.toast.waitlistError'));
    } finally {
      setWaitlistLoading(false);
    }
  };

  const handleLeaveWaitlist = async () => {
    setWaitlistLoading(true);
    try {
      const isClub = group?.type === 'club';
      isClub ? await clubs.leaveWaitlist(id) : await groups.leaveWaitlist(id);
      setWaitlistStatus(null);
      setWaitlistPosition(null);
      toast.success(t('groups.detail.toast.waitlistLeft'));
    } catch (err) {
      toast.error(err.response?.data?.error || t('groups.detail.toast.waitlistLeaveError'));
    } finally {
      setWaitlistLoading(false);
    }
  };

  // Admin takedown. Separate from handleDelete on purpose: different confirm
  // wording (this removes something that is NOT yours, for everyone), and it
  // must not be reachable through the owner path's club/event branching.
  const handleAdminDelete = async () => {
    const label = group?.type === 'club' ? t('groups.detail.report.club') : group?.name;
    if (!window.confirm(t('groups.detail.adminDelete.confirm', { name: label }))) return;
    try {
      if (group?.type === 'club') await clubs.delete(id);
      else if (group?.type === 'event' && group?.parent_club_id) await clubs.deleteEvent(group.parent_club_id, id);
      else await groups.delete(id);
      toast.success(t('groups.detail.adminDelete.done'));
      navigate('/home');
    } catch (error) {
      toast.error(serverErrorMessage(error, t, 'groups.detail.delete.errorGroup'));
    }
  };

  const handleDelete = async () => {
    const isClubType = group?.type === 'club';
    const isEventType = group?.type === 'event';
    const confirmMsg = isClubType ? t('groups.detail.delete.confirmClub') : t('groups.detail.delete.confirmGroup');
    if (!window.confirm(confirmMsg)) return;
    try {
      if (isClubType) {
        await clubs.delete(id);
      } else if (isEventType && group?.parent_club_id) {
        // Club events: dedicated endpoint so the club owner/manager (not only
        // the creator) may delete, and it busts the clubs/discover/MAP caches
        // — groups.delete is owner-only and would 403 a manager, leaving a
        // ghost pin on the map.
        await clubs.deleteEvent(group.parent_club_id, id);
      } else {
        await groups.delete(id);
      }
      toast.success(isClubType ? t('groups.detail.delete.deletedClub') : t('groups.detail.delete.deletedGroup'));
      navigate('/home');
    } catch (error) {
      toast.error(error.response?.data?.error || (isClubType ? t('groups.detail.delete.errorClub') : t('groups.detail.delete.errorGroup')));
    }
  };

  const handleJoinEvent = async (eventId) => {
    if (!user) { navigate('/login'); return; }
    setJoiningEventId(eventId);
    try {
      const res = await groups.join(eventId);
      window.dispatchEvent(new Event('jamie:push-prompt-after-join')); // contextual push ask (NotificationPrompt)
      if (res.data?.status === 'pending') {
        toast.success(t('groups.detail.events.requestSent'));
      } else {
        toast.success(t('groups.detail.events.joinedToast'));
        setEvents(prev => prev.map(e =>
          e.id === eventId
            ? { ...e, is_member: true, members_count: (e.members_count || 0) + 1 }
            : e
        ));
      }
    } catch (err) {
      toast.error(serverErrorMessage(err, t, 'groups.detail.events.joinError'));
    } finally {
      setJoiningEventId(null);
    }
  };

  const handleLeaveEvent = async (eventId) => {
    if (!window.confirm(t('groups.detail.events.confirmLeave'))) return;
    setJoiningEventId(eventId);
    try {
      await groups.leave(eventId);
      setEvents(prev => prev.map(e =>
        e.id === eventId
          ? { ...e, is_member: false, members_count: Math.max(0, (e.members_count || 1) - 1) }
          : e
      ));
    } catch (err) {
      toast.error(err.response?.data?.error || t('groups.detail.events.leaveError'));
    } finally {
      setJoiningEventId(null);
    }
  };

  const handleCreateEvent = async (e) => {
    e.preventDefault();
    if (!eventForm.name.trim()) { toast.error(t('groups.detail.events.errorNameRequired')); return; }
    if (!eventForm.date) { toast.error(t('groups.detail.events.errorDateRequired')); return; }
    const eventDateTime = new Date(`${eventForm.date}T${eventForm.time || '00:00'}`);
    if (eventDateTime <= new Date()) { toast.error(t('groups.detail.events.errorDateFuture')); return; }
    setEventSubmitting(true);
    try {
      const res = await clubs.createEvent(id, {
        name: eventForm.name.trim(),
        description: eventForm.description.trim() || undefined,
        date: eventForm.date,
        time: eventForm.time || undefined,
        location: eventForm.location.trim() || undefined,
        max_members: parseInt(eventForm.max_members, 10) || 20,
      });
      const newEvent = res.data;
      newEvent.is_member = true;
      setEvents(prev => [newEvent, ...prev].sort((a, b) => new Date(a.date) - new Date(b.date)));
      setShowCreateEvent(false);
      setEventForm({ name: '', description: '', date: today(), time: nowTime(), location: '', max_members: 20 });
      toast.success(t('groups.detail.events.createdToast'));
    } catch (err) {
      toast.error(err.response?.data?.error || t('groups.detail.events.createError'));
    } finally {
      setEventSubmitting(false);
    }
  };

  const handleDeleteEvent = async (eventId) => {
    if (!window.confirm(t('groups.detail.events.confirmDelete'))) return;
    try {
      await clubs.deleteEvent(id, eventId);
      setEvents(prev => prev.filter(e => e.id !== eventId));
      toast.success(t('groups.detail.events.deletedToast'));
    } catch (err) {
      toast.error(err.response?.data?.error || t('groups.detail.events.deleteError'));
    }
  };

  if (loading) return <DetailSkeleton variant="group" />;
  if (!group) return <div className="gd-loading">{t('groups.detail.notFound')}</div>;

  // Clubs use a dedicated detail page — forward existing /group/:id URLs so old
  // navigation, share links, and notifications keep working.
  if (group.type === 'club') return <Navigate to={`/club/${id}`} replace />;

  const isClub = group.type === 'club';
  const isEvent = group.type === 'event';
  const isOwner = user && Number(group.owner_id) === Number(user.id);
  const isMember = isJoined;
  const canCreateEvent = isClub && user && isMember;
  const maxSlots = Math.min(group.max_members || 4, 4);
  const filledSlots = members.slice(0, maxSlots);
  // Locked tile in the next free slot when the roster is Pro-gated and more
  // members exist than were returned — same rule as the Home card's 4th tile.
  // Nicht in der iOS-App ohne Kaufweg: kein Pro-Werbe-Lock (Apple 3.1.1).
  const showGateSlot =
    proUpsellAllowed() && membersGated && (membersTotal ?? 0) > filledSlots.length && filledSlots.length < maxSlots;
  const emptySlots = Math.max(0, maxSlots - filledSlots.length - (showGateSlot ? 1 : 0));
  // Recurring events show the *next* occurrence everywhere (header chip,
  // info row) so "Wann?" never reads as a date in the past.
  const displayDateISO = (() => {
    const d = nextOccurrence(group);
    return d ? d.toISOString() : group.date;
  })();
  const headerDate = formatHeaderDate(displayDateISO, dateLocale, t);
  const shortDate = formatShortDate(displayDateISO, t);
  // The event's (Vienna) day is over → „Kalender" has nothing left to add,
  // and on a past event it was the pill that pushed the row past the screen
  // (S3, Tina 15.11.2026). Weekly groups keep it: displayDateISO is already
  // their next occurrence. Vienna day, like the „Heute" label — the server's
  // own past-check (CURRENT_DATE on Railway) runs on the UTC day; the up to
  // 2 h between the two only decide when after midnight the pill goes.
  const dayOver = !!displayDateISO && utcDayStart(new Date(displayDateISO)) < viennaTodayUTC();
  // The owner's own one-off meetup, over by the server's rule for the flag
  // (submitReview: its date before the server's day — UTC on Railway — and
  // 6 h past its start; earlier the server answers 400). Then the page may
  // offer „Hat nicht stattgefunden“ (handleNotHeld) or show that it was.
  const ownPastMeetup = group.type === 'group' && isOwner && isJoined && !group.is_recurring_weekly
    && !!group.date && utcDayStart(new Date(group.date)) < utcDayStart(new Date())
    && new Date(group.date).getTime() + 6 * 60 * 60 * 1000 <= Date.now();
  // Only where „Wer war dabei?“ is not asked: more than REVIEW_MAX_PARTICIPANTS
  // people (the owner counts, like on the card) — and never where the server
  // offered a review (its modal carries the same button; after the modal the
  // owner's answer is on record), nor before that check has settled. Not
  // once the owner has answered (has_reviewed): submitReview refuses a second
  // answer, this one included, with 409.
  // Counted as the server counts for „Wer war dabei?“ (review_participants,
  // for the owner only): also whoever left after the day began. On
  // members_count alone, 9 at the event of whom 2 left afterwards made 7 —
  // no pill, and no popup either (review 16.11.2026). members_count still
  // where a server does not send it.
  const offerNotHeld = ownPastMeetup && !group.did_not_take_place && !group.has_reviewed
    && reviewCheck.groupId === group.id && !reviewCheck.offered
    && (group.review_participants ?? group.members_count ?? 0) > REVIEW_MAX_PARTICIPANTS;

  return (
    <div className="gd-page">
      <div className="gd-scroll">
        {/* Top header */}
        <div className="gd-top-bar">
          <button className="gd-back-btn" onClick={() => navigate(-1)}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M19 12H5M12 19l-7-7 7-7"/>
            </svg>
          </button>
          <h1 className="gd-top-title">
            {isEvent
              ? (group.name || group.category)
              : (headerDate || group.name || group.category)
            }
          </h1>
          {/* Manage (gear) — opens the edit/verwalten page. Shows for the owner
              AND, for club events, the parent club's owner/managers (backend
              sets group.is_manager). Sits next to the favourite heart. */}
          {(isOwner || group.is_manager) && (
            <button
              className="gd-fav-top"
              onClick={() => navigate(`/group/${group.id}/edit`)}
              aria-label={t('groups.detail.manage')}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
              </svg>
            </button>
          )}
          <button
            className={`gd-fav-top${isFavorited ? ' active' : ''}`}
            onClick={handleFavoriteToggle}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill={isFavorited ? '#FD7666' : 'none'} stroke={isFavorited ? '#FD7666' : 'currentColor'} strokeWidth="2">
              <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
            </svg>
          </button>
        </div>

        {/* Photo grid */}
        <div className="gd-photo-grid-wrapper">
          {isClub && group.image_url ? (
            <div className="gd-club-cover">
              <img src={group.image_url} alt={group.name} loading="lazy" />
            </div>
          ) : (
            <div className="gd-photo-grid">
              {filledSlots.map((member) => (
                <div
                  key={member.id}
                  className="gd-photo-slot filled"
                  onClick={() => navigate(`/user/${member.id}`)}
                >
                  {member.avatar_url
                    ? <img src={chatImageUrl(member.avatar_url)} alt={member.name} loading="lazy" decoding="async"
                        className="img-shimmer" onLoad={markLoaded} onError={markLoaded} />
                    : <div className="gd-photo-placeholder">{(member.name || '?')[0].toUpperCase()}</div>
                  }
                  {/* Abzeichen-Stufe in the free top-right corner — NOT in the
                      name row below, which already overflows at 320px. */}
                  <AttendanceTierBadge tier={member.attendance_step} variant="corner" className="gd-photo-tier" />
                  <div className="gd-photo-bottom">
                    {/* Photo grid: age is shown only as the name-superscript
                        (corner chip removed) — single source of truth. */}
                    <UserName
                      className="gd-photo-name"
                      name={(member.name || '').toUpperCase()}
                      age={member.age}
                    />
                    {member.is_trusted_user && (
                      <VerifiedBadge className="gd-photo-check" size={16} />
                    )}
                  </div>
                </div>
              ))}
              {showGateSlot && (
                <button
                  type="button"
                  className="gd-photo-slot gd-pro-gate"
                  onClick={() => window.dispatchEvent(new Event('jamie:open-pro-modal'))}
                  aria-label={t('groups.card.proGateAria')}
                >
                  <span className="gd-pro-gate-blur" aria-hidden="true" />
                  <span className="gd-pro-gate-lock" aria-hidden="true">
                    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="4" y="11" width="16" height="10" rx="2.5" />
                      <path d="M8 11V8a4 4 0 1 1 8 0v3" />
                    </svg>
                  </span>
                </button>
              )}
              {[...Array(emptySlots)].map((_, i) => (
                <div key={`empty-${i}`} className="gd-photo-slot empty">
                  <span className="gd-photo-plus">+</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Anfragen / Chat / Waitlist button */}
        {(() => {
          const isFull = group.members_count >= group.max_members;
          // Event owner: render both "Chat öffnen" and "Bearbeiten" side by
          // side. Previously only Bearbeiten showed and the owner had no way
          // to reach their own event chat.
          if (isEvent && isOwner) {
            // A private event (Beitritt per Anfrage, 30.09.) is answered by
            // its creator — who had no way from here into the list
            // (16.11.2026). The same button a private group's owner gets
            // below; a third button wraps onto its own line.
            const pendingCount = group.pending_request_count || 0;
            const showRequests = !!group.joins_by_request && pendingCount > 0;
            return (
              <div className={`gd-anfragen-row${showRequests ? ' gd-anfragen-row--wrap' : ''}`} style={{ gap: 10 }}>
                <button className="gd-anfragen-btn joined" onClick={() => navigate(`/chat/${group.id}`)}>
                  {t('groups.detail.actions.openChat')}
                </button>
                <button className="gd-anfragen-btn joined" onClick={() => navigate(`/group/${group.id}/edit`)}>
                  {t('groups.detail.actions.editEvent')}
                </button>
                {showRequests && (
                  <button className="gd-anfragen-btn joined" onClick={() => navigate(`/group/${group.id}/requests`)}>
                    {t('groupRequests.manageCta')} ({pendingCount})
                  </button>
                )}
              </div>
            );
          }
          // The event's club was deleted, rejected or cancelled. Members keep
          // the page and the chat (the soft delete exists to preserve that),
          // but nobody new can join — the server refuses with CLUB_GONE, and a
          // button that always errors is worse than none. Checked before
          // isJoined so a member still sees their chat button below.
          if (group.parent_club_gone && !isJoined) {
            return (
              <div className="gd-anfragen-row">
                <button className="gd-anfragen-btn" disabled style={{ opacity: 0.6, cursor: 'default' }}>
                  {t('groups.detail.actions.clubGone')}
                </button>
              </div>
            );
          }
          if (isJoined) {
            // A private group's owner gets a second button into the
            // review-all "Anfragen-Übersicht" (2026-09-07) — only while requests
            // are actually waiting (Tobi 2026-09-07: hide it at 0). Only private
            // groups have join requests; events join directly, so exclude them.
            const pendingCount = group.pending_request_count || 0;
            // Since 30.09.2026 also private events in a PUBLIC club (server flag
            // joins_by_request; an older server doesn't send it → groups only).
            const joinsByRequest = group.joins_by_request ?? (group.is_private && !isEvent);
            // Owner only, like the list behind it (getJoinRequests). A club's
            // owner/co-manager on a member's private EVENT has is_manager —
            // edit and delete — but got a button that only 403'd „Keine
            // Berechtigung" (16.11.2026). Groups have no co-managers.
            const showRequests = isOwner && joinsByRequest && pendingCount > 0;
            return (
              <div className="gd-anfragen-row" style={showRequests ? { gap: 10 } : undefined}>
                <button className="gd-anfragen-btn joined" onClick={() => navigate(`/chat/${group.id}`)}>
                  {t('groups.detail.actions.openChat')}
                </button>
                {showRequests && (
                  <button className="gd-anfragen-btn joined" onClick={() => navigate(`/group/${group.id}/requests`)}>
                    {t('groupRequests.manageCta')}{pendingCount > 0 ? ` (${pendingCount})` : ''}
                  </button>
                )}
              </div>
            );
          }
          if (joinRequestStatus === 'pending') {
            return (
              <div className="gd-anfragen-row">
                <button className="gd-anfragen-btn" disabled style={{ opacity: 0.6, cursor: 'default' }}>
                  {t('groups.detail.actions.requestPending')}
                </button>
              </div>
            );
          }
          if (waitlistStatus === 'notified') {
            return (
              <div className="gd-anfragen-row" style={{ flexDirection: 'column', gap: '8px' }}>
                <button className="gd-anfragen-btn" onClick={handleJoinToggle}>
                  {t('groups.detail.actions.spotFreeJoin')}
                </button>
                <button onClick={handleLeaveWaitlist} disabled={waitlistLoading} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.4)', fontSize: '12px', cursor: 'pointer', padding: '4px' }}>
                  {t('groups.detail.actions.leaveWaitlist')}
                </button>
              </div>
            );
          }
          if (waitlistStatus === 'waiting') {
            return (
              <div className="gd-anfragen-row" style={{ flexDirection: 'column', gap: '8px' }}>
                <button className="gd-anfragen-btn" disabled style={{ opacity: 0.6, cursor: 'default' }}>
                  {waitlistPosition
                    ? t('groups.detail.actions.waitlistPositionFmt', { position: waitlistPosition })
                    : t('groups.detail.actions.waitlistGeneric')}
                </button>
                <button onClick={handleLeaveWaitlist} disabled={waitlistLoading} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.4)', fontSize: '12px', cursor: 'pointer', padding: '4px' }}>
                  {waitlistLoading ? t('groups.detail.actions.loadingShort') : t('groups.detail.actions.leaveWaitlist')}
                </button>
              </div>
            );
          }
          // Below the two waitlist arms on purpose: those hold the app's ONLY
          // "Warteliste verlassen" control, and a blocked applicant who is
          // already queued would otherwise be stuck on that waitlist with no
          // way off it. Still ABOVE isFull, because the isFull arm offers
          // "Warteliste beitreten" — which the server now refuses — and above
          // the fallback CTA, which is the pulsing button this rule exists to
          // take away.
          if (joinBlocked) {
            return (
              <div className="gd-anfragen-row">
                <button className="gd-anfragen-btn" disabled style={{ opacity: 0.6, cursor: 'default' }}>
                  {t('groups.detail.actions.requestBlocked')}
                </button>
              </div>
            );
          }
          if (isFull) {
            return (
              <div className="gd-anfragen-row">
                <button className="gd-anfragen-btn" onClick={handleJoinWaitlist} disabled={waitlistLoading}>
                  {waitlistLoading ? t('groups.detail.actions.loadingShort') : t('groups.detail.actions.joinWaitlist')}
                </button>
              </div>
            );
          }
          return (
            <div className="gd-anfragen-row">
              <button className="gd-anfragen-btn cta-pulse" onClick={handleJoinToggle}>
                {(group.joins_by_request ?? group.is_private) ? t('groups.detail.actions.joinPrivate') : t('groups.detail.actions.joinPublic')}
              </button>
            </div>
          );
        })()}

        {/* Teilnehmer-Bubbles — small Meetup-style teaser under the action
            button (Tina, 2026-06-12): visible avatars + "+N" + "Alle sehen".
            Gated viewers with hidden members go straight to the ProModal —
            this row is the active Pro tease; everyone else gets the list. */}
        {members.length > 0 && (() => {
          const teaserTotal = membersTotal ?? group.members_count ?? members.length;
          const bubbleMembers = members.slice(0, 3);
          const teaserExtra = Math.max(0, teaserTotal - bubbleMembers.length);
          return (
            <button
              type="button"
              className="gd-members-teaser"
              onClick={() =>
                // iOS ohne Kaufweg: immer zur (server-seitig limitierten)
                // Mitgliederliste statt zum Pro-Modal (Apple 3.1.1).
                membersGated && teaserExtra > 0 && proUpsellAllowed()
                  ? window.dispatchEvent(new Event('jamie:open-pro-modal'))
                  : navigate(`/group/${id}/members`)
              }
            >
              <span className="gd-members-teaser-bubbles" aria-hidden="true">
                {bubbleMembers.map(m =>
                  m.avatar_url ? (
                    <img key={m.id} src={thumbUrl(m.avatar_url)} alt="" className="gd-members-teaser-bubble img-shimmer" loading="lazy"
                      onLoad={markLoaded} onError={markLoaded} />
                  ) : (
                    <span key={m.id} className="gd-members-teaser-bubble gd-members-teaser-bubble--ph">
                      {(m.name || '?')[0]?.toUpperCase()}
                    </span>
                  )
                )}
                {teaserExtra > 0 && (
                  <span className="gd-members-teaser-bubble gd-members-teaser-bubble--more">+{teaserExtra}</span>
                )}
              </span>
              <span className="gd-members-teaser-label">
                {group.max_members
                  ? t('groups.detail.membersTeaser.countWithMax', { current: teaserTotal, max: group.max_members })
                  : t('groups.detail.membersTeaser.count', { count: teaserTotal })}
              </span>
              <span className="gd-members-teaser-cta">{t('groups.detail.membersTeaser.seeAll')}</span>
            </button>
          );
        })()}

        <div className="gd-body">
          {/* Partner event (server flag, backend utils/clubGate.js partnerSql):
              the head card is framed in the partner yellow (Tina 16.11.2026). */}
          <div className={`gd-content-card${group.is_partner ? ' gd-content-card--partner' : ''}`}>
            {/* Info row */}
            <div className="gd-info-row">
              {group.skill_level && group.skill_level !== 'Alle Levels' && (
                <span className="gd-info-item">
                  <StarIcon size={13} fill="#FD7666" stroke="none" />
                  {t('groups.detail.info.level', { level: group.skill_level })}
                </span>
              )}
              {shortDate && (
                <span className="gd-info-item">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
                  </svg>
                  {t('groups.detail.info.when', { when: shortDate })}
                </span>
              )}
              {group.is_recurring_weekly && (
                <span className="gd-info-item" style={{ color: '#FD7666' }}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="23 4 23 10 17 10"/>
                    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
                  </svg>
                  {t('groups.detail.info.weekly', {
                    weekday: new Date(group.date).toLocaleDateString(dateLocale, { weekday: 'long' })
                  })}
                </span>
              )}
              {/* No Teilnehmer item here — the bubbles teaser above the info
                  card is the single participants element (incl. capacity);
                  two of them read as clutter (Tobi, 2026-06-12). */}
              {(() => {
                const ageRange = groupAgeLabel(group);
                return ageRange ? (
                  <span className="gd-info-item">
                    🎂 {t('groups.detail.info.age', { range: ageRange })}
                  </span>
                ) : null;
              })()}
              {group.location && (
                <span className="gd-info-item">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/>
                    <circle cx="12" cy="10" r="3"/>
                  </svg>
                  {t('groups.detail.info.location', { location: group.location })}
                </span>
              )}
            </div>

            {/* Category eyebrow above the title — the title is now the
                user-entered name (see below), so the category is surfaced here
                as its own label (kept visible per product spec, mirrors the map
                popup's category chip). A partner event gets „☆ Partner" next
                to it, also without a category (Tina 16.11.2026, P2). */}
            <GroupDetailPills category={group.category} isPartner={!!group.is_partner} />

            {/* Group title — the user-entered title (max 15 chars). Falls back
                to the category only for legacy groups created before titles
                were shown. */}
            <h2 className="gd-group-title">
              {group.name || group.title || group.category || ''}
            </h2>

            {/* The deal an admin hung on this event (P4 v1, Tina 16.11.2026):
                between title and description, a tap opens its redeem page.
                Server-embedded only while it can be redeemed. */}
            <EventDealRow deal={group.deal} />

            {/* Description */}
            {group.description && (
              <p className="gd-description">{group.description}</p>
            )}

            {/* Ticket link for paid events — between the description and the
                map (Tina/Tobi 2026-09-03). Opens the organiser's own shop in a
                new tab; JAMIE never processes the payment. rel=noopener keeps
                the target page from reaching back via window.opener. */}
            {group.ticket_url && (
              <a
                className="gd-ticket-btn"
                href={group.ticket_url}
                target="_blank"
                rel="noopener noreferrer nofollow"
              >
                <span className="gd-ticket-btn-icon" aria-hidden="true">🎟️</span>
                <span className="gd-ticket-btn-text">{t('groups.ticketButton')}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </a>
            )}

            {/* Location mini-map */}
            {group.lat != null && group.lng != null && (
              <div className="gd-map-section">
                <MapErrorBoundary>
                  <GroupMiniMap lat={Number(group.lat)} lng={Number(group.lng)} />
                </MapErrorBoundary>
              </div>
            )}

            {/* Boost: owner — and app admins since 31.10.2026, also for
                EVENTS (the server authorizes owner || is_admin and takes
                target_type 'event'; the feeds sort boosted events). Alone in
                its row since the test video of 30.11.2026: „Verlassen" stood
                just as big right next to it, one slip away. */}
            {isJoined && (isOwner || user?.is_admin) && (
              <div className="gd-owner-actions">
                <button className="gd-boost-btn" onClick={() => setShowBoostModal(true)}>
                  {t('groups.detail.actions.boost')}
                </button>
              </div>
            )}

            {/* Leaving or deleting: a small text button of its own, apart from
                Boost — both still ask first (handleJoinToggle, handleDelete).
                Club events: the parent club's owner/managers may delete too
                (group.is_manager), not just the creator — mirrors the edit gear. */}
            {isJoined && (
              (isOwner || (isEvent && group.is_manager))
                ? (
                  <button className="gd-quiet-btn gd-quiet-btn--danger" onClick={handleDelete}>
                    {isClub ? t('groups.detail.delete.club') : isEvent ? t('groups.detail.delete.event') : t('groups.detail.delete.group')}
                  </button>
                ) : (
                  <button className="gd-quiet-btn gd-quiet-btn--danger" onClick={handleJoinToggle}>
                    {isEvent ? t('groups.detail.delete.leaveEvent') : t('groups.detail.delete.leaveGroup')}
                  </button>
                )
            )}

            {/* Not for the owner — reporting your own group right under
                „Gruppe löschen“ made no sense (test video 02.12.2026). */}
            {!isOwner && (
              <button className="gd-report-btn" onClick={() => setShowReportModal(true)}>
                {isClub ? t('groups.detail.report.club') : t('groups.detail.report.group')}
              </button>
            )}

            {/* Platform-admin moderation. Deliberately OUTSIDE the owner-actions
                block above, which only renders for members — an admin acting on
                a report is almost never a member of the thing they are removing,
                so that button could never reach them. Visually separated and
                explicitly labelled as an admin action, so it can't be mistaken
                for the owner's own delete. */}
            {user?.is_admin && !isOwner && (
              <button className="gd-admin-delete" onClick={handleAdminDelete}>
                {t('groups.detail.adminDelete.action')}
              </button>
            )}
          </div>

          {/* ── Club Events Section ─────────────────────────────────── */}
          {isClub && (
            <div className="gd-events-section">
              <div className="gd-events-header">
                <h3 className="gd-events-title">{t('groups.detail.events.title')}</h3>
                {canCreateEvent && (
                  <button
                    className="gd-events-add-btn"
                    onClick={() => setShowCreateEvent(v => !v)}
                  >
                    {showCreateEvent ? '✕' : '+'}
                  </button>
                )}
              </div>

              {/* Create event form */}
              {showCreateEvent && (
                <form className="gd-event-form" onSubmit={handleCreateEvent}>
                  <input
                    className="gd-event-input"
                    type="text"
                    placeholder={t('groups.detail.events.formNamePlaceholder')}
                    value={eventForm.name}
                    onChange={e => setEventForm(f => ({ ...f, name: e.target.value }))}
                    required
                  />
                  <textarea
                    className="gd-event-input gd-event-textarea"
                    placeholder={t('groups.detail.events.formDescPlaceholder')}
                    value={eventForm.description}
                    onChange={e => setEventForm(f => ({ ...f, description: e.target.value }))}
                    rows={2}
                  />
                  <div className="gd-event-row">
                    <input
                      className="gd-event-input"
                      type="date"
                      value={eventForm.date}
                      min={localTodayStr()}
                      onChange={e => setEventForm(f => ({ ...f, date: e.target.value }))}
                      required
                    />
                    <input
                      className="gd-event-input"
                      type="time"
                      value={eventForm.time}
                      onChange={e => setEventForm(f => ({ ...f, time: e.target.value }))}
                    />
                  </div>
                  <div className="gd-event-row">
                    <input
                      className="gd-event-input"
                      type="text"
                      placeholder={t('groups.detail.events.formLocationPlaceholder')}
                      value={eventForm.location}
                      onChange={e => setEventForm(f => ({ ...f, location: e.target.value }))}
                    />
                    <input
                      className="gd-event-input gd-event-input--sm"
                      type="number"
                      min={2}
                      max={500}
                      placeholder={t('groups.detail.events.formMaxPlaceholder')}
                      value={eventForm.max_members}
                      onChange={e => setEventForm(f => ({ ...f, max_members: e.target.value }))}
                    />
                  </div>
                  <button
                    type="submit"
                    className="gd-event-submit-btn"
                    disabled={eventSubmitting}
                  >
                    {eventSubmitting ? t('groups.detail.events.creating') : t('groups.detail.events.create')}
                  </button>
                </form>
              )}

              {/* Event list */}
              {eventsLoading ? (
                <p className="gd-events-empty">{t('groups.detail.events.loading')}</p>
              ) : events.length === 0 ? (
                <p className="gd-events-empty">{t('groups.detail.events.empty')}</p>
              ) : (
                <div className="gd-events-list">
                  {events.map(ev => {
                    const dateParts = formatEventDate(ev.date, dateLocale);
                    const evIsOwner = user && Number(ev.owner_id) === Number(user.id);
                    return (
                      <div key={ev.id} className="gd-event-card" onClick={() => navigate(`/group/${ev.id}`)}>
                        {dateParts ? (
                          <div className="gd-event-date-badge">
                            <span className="gd-event-date-day">{dateParts.day}</span>
                            <span className="gd-event-date-month">{dateParts.month}</span>
                          </div>
                        ) : (
                          <div className="gd-event-date-badge gd-event-date-badge--empty">
                            <span className="gd-event-date-day">?</span>
                          </div>
                        )}
                        <div className="gd-event-info">
                          <p className="gd-event-name">{ev.name}</p>
                          {dateParts?.time && (
                            <p className="gd-event-time">
                              {dateParts.time}{t('groups.detail.events.uhr') ? ` ${t('groups.detail.events.uhr')}` : ''}{ev.location ? ` · ${ev.location}` : ''}
                            </p>
                          )}
                          <p className="gd-event-meta">{t('groups.detail.events.participants', { current: ev.members_count || 0, max: ev.max_members })}</p>
                        </div>
                        <div className="gd-event-actions" onClick={e => e.stopPropagation()}>
                          {ev.date && (
                            <button
                              className="gd-event-cal-btn"
                              title={t('groups.detail.events.calendarAdd')}
                              onClick={() => openCalendar(ev)}
                            >
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
                                <line x1="16" y1="2" x2="16" y2="6"/>
                                <line x1="8" y1="2" x2="8" y2="6"/>
                                <line x1="3" y1="10" x2="21" y2="10"/>
                              </svg>
                            </button>
                          )}
                          {evIsOwner ? (
                            <button
                              className="gd-event-join-btn gd-event-join-btn--danger"
                              onClick={() => handleDeleteEvent(ev.id)}
                            >
                              {t('groups.detail.events.delete')}
                            </button>
                          ) : ev.is_member ? (
                            <button
                              className="gd-event-join-btn gd-event-join-btn--joined"
                              disabled={joiningEventId === ev.id}
                              onClick={() => handleLeaveEvent(ev.id)}
                            >
                              {t('groups.detail.events.joined')}
                            </button>
                          ) : (
                            <button
                              className="gd-event-join-btn"
                              disabled={joiningEventId === ev.id}
                              onClick={() => handleJoinEvent(ev.id)}
                            >
                              {joiningEventId === ev.id ? '…' : t('groups.detail.events.join')}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Share + Calendar buttons */}
          <div className="gd-bottom-actions">
            <button className="gd-action-pill" onClick={async () => {
              const title = (group.category && group.category.toLowerCase() !== 'sonstiges')
                ? group.category
                : (group.name || group.category);
              const result = await shareLink({ title, url: window.location.href });
              if (result === 'copied') toast.success(t('groups.detail.shareLinkCopied'));
            }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/>
                <polyline points="16 6 12 2 8 6"/>
                <line x1="12" y1="2" x2="12" y2="15"/>
              </svg>
              {isEvent ? t('groups.detail.shareEvent') : t('groups.detail.share')}
            </button>

            {group.date && isJoined && !dayOver && (
              <button className="gd-action-pill" onClick={() => openCalendar(group)}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
                  <line x1="16" y1="2" x2="16" y2="6"/>
                  <line x1="8" y1="2" x2="8" y2="6"/>
                  <line x1="3" y1="10" x2="21" y2="10"/>
                </svg>
                {t('groups.detail.calendar')}
              </button>
            )}

            {reviewPayload && reviewPayload.members?.length > 0 && (
              <button className="gd-action-pill" onClick={() => setReviewOpen(true)}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
                  <polyline points="22 4 12 14.01 9 11.01"/>
                </svg>
                {t('groups.detail.reviewAttendance')}
              </button>
            )}

            {/* Owner of a big past meetup (Tina 16.11.2026): quieter than the
                pills beside it — a correction, not an invitation. */}
            {offerNotHeld && (
              <button
                type="button"
                className="gd-action-pill gd-action-pill--quiet"
                onClick={handleNotHeld}
                disabled={notHeldBusy}
              >
                {t('eventReview.notHeld')}
              </button>
            )}
            {ownPastMeetup && group.did_not_take_place && (
              <p className="gd-not-held-state">✓ {t('groups.detail.notHeld.state')}</p>
            )}
          </div>
        </div>
      </div>

      {reviewOpen && reviewPayload && (
        <EventReviewModal
          pendingReviews={[reviewPayload]}
          onDone={() => { setReviewOpen(false); setReviewPayload(null); }}
        />
      )}

      {showReportModal && (
        <ReportModal
          type="group"
          id={parseInt(id)}
          name={group.name || group.title}
          onClose={() => setShowReportModal(false)}
        />
      )}

      {showBoostModal && (
        <Suspense fallback={null}>
          <BoostModal
            targetType={isEvent ? 'event' : isClub ? 'club' : 'group'}
            targetId={parseInt(id)}
            targetName={group.name || group.category || ''}
            onClose={() => setShowBoostModal(false)}
          />
        </Suspense>
      )}
      <AvatarGateModal isOpen={showAvatarGate} onClose={() => setShowAvatarGate(false)} />
      {dailyLimitVariant && (
        <DailyLimitModal variant={dailyLimitVariant} onClose={() => setDailyLimitVariant(null)} />
      )}
      {chatNudge && group && (
        <ChatNudgeSheet
          variant={chatNudge}
          groupName={group.name || group.title}
          onChat={() => { closeChatNudge(); navigate(`/chat/${group.id}`); }}
          onClose={closeChatNudge}
        />
      )}
    </div>
  );
};

export default GroupDetail;
