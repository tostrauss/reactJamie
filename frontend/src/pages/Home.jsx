import React, { useState, useEffect, useContext, useRef, useCallback, useMemo, Suspense } from "react";
import { lazyWithReload } from "../utils/lazyRetry";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import api, { groups, clubs, deals as dealsApi } from "../utils/api";
import { GroupCard } from "../components/GroupCard";
import { MapErrorBoundary } from "../components/MapErrorBoundary";
import { DealCard } from "../components/DealCard";
import { CommunityCard } from "../components/CommunityCard";
import { ClubCard } from "../components/ClubCard";
import AvatarGateModal from "../components/AvatarGateModal";
import { JamieWordmark } from "../components/JamieWordmark";
import { NotificationBell } from "../components/NotificationBell";
import { AuthContext } from "../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { CATEGORY_HIERARCHY } from "../utils/categories";
import { nextOccurrence, isHappeningSoon, viennaTodayUTC } from "../utils/recurrence";
import { RADIUS_OPTIONS_KM, withinRadius } from "../utils/geo";
import useOnPullRefresh from "../hooks/useOnPullRefresh";
import { GroupAvatar } from "../components/ChatAvatar";
// The rail „Meine Communities“ of the last visit, shown at once on a return
// (test video 30.11.2026: it pushed the page down after loading).
import { cachedMyClubs, rememberMyClubs } from "../utils/myClubsCache";
import "../styles/home.css";

// Robert's spec: every 8th group on the Home/Gruppen tab is a sponsored deal.
// Only kicks in when the user is browsing (no active search/filters) so deal
// slots don't get in the way when someone is hunting for a specific group.
const DEAL_INTERVAL_HOME = 8;

const MapView = lazyWithReload(() => import("../components/MapView"));

const AgeRangeSlider = ({ value, onChange }) => {
  const MIN = 18, MAX = 70;
  const [lo, hi] = value;
  const trackRef = useRef(null);
  const dragging = useRef(null);
  const loRef = useRef(lo);
  const hiRef = useRef(hi);
  const onChangeRef = useRef(onChange);
  loRef.current = lo;
  hiRef.current = hi;
  onChangeRef.current = onChange;

  const loPercent = ((lo - MIN) / (MAX - MIN)) * 100;
  const hiPercent = ((hi - MIN) / (MAX - MIN)) * 100;

  const handlePointerDown = useCallback((e) => {
    if (!trackRef.current) return;
    e.preventDefault();
    const rect = trackRef.current.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const v = Math.round(MIN + pct * (MAX - MIN));
    dragging.current = Math.abs(v - loRef.current) <= Math.abs(v - hiRef.current) ? 'lo' : 'hi';

    const onMove = (e2) => {
      if (!trackRef.current || !dragging.current) return;
      const r = trackRef.current.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, (e2.clientX - r.left) / r.width));
      const val = Math.round(MIN + p * (MAX - MIN));
      if (dragging.current === 'lo') {
        onChangeRef.current([Math.min(val, hiRef.current - 1), hiRef.current]);
      } else {
        onChangeRef.current([loRef.current, Math.max(val, loRef.current + 1)]);
      }
    };
    const onUp = () => {
      dragging.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  return (
    <div className="age-range-slider" ref={trackRef} onPointerDown={handlePointerDown}>
      <div className="age-range-track">
        <div className="age-range-fill" style={{ left: `${loPercent}%`, right: `${100 - hiPercent}%` }} />
      </div>
      <div className="age-range-thumb" style={{ left: `${loPercent}%` }} />
      <div className="age-range-thumb" style={{ left: `${hiPercent}%` }} />
    </div>
  );
};

export const Home = () => {
  const { user } = useContext(AuthContext);
  const [groupList, setGroupList] = useState([]);
  // Paging for the Gruppen feed (audit 2026-09-15, finding 21). The server
  // clamps a page at 100 rows and EVERY filter below runs client-side over
  // whatever arrived — so once one country's corpus of upcoming, age-matching
  // groups passes 100, picking "Sport" searched only the newest 100 and the
  // feed simply ended at group 100 with no way to continue. Invisible at ~1300
  // users, a wall the moment it is not.
  const GROUPS_PAGE = 100;
  const [groupsHasMore, setGroupsHasMore] = useState(false);
  const [groupsLoadingMore, setGroupsLoadingMore] = useState(false);
  const [clubList, setClubList] = useState([]);
  const [dealList, setDealList] = useState([]);
  const [myClubs, setMyClubs] = useState(() => cachedMyClubs(user?.id) || []);
  // Tab held in the URL (?tab=clubs) so swiping back from a club/group detail
  // restores the tab the user was on. `replace: true` keeps the back stack tidy
  // — tab switches don't add history entries, only cross-page navigations do.
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") || "gruppen";
  // The main tab is labelled "Community" since 22.10.2026, but its URL value
  // stays `clubs`: every saved link, push deep-link and swipe-back depends on
  // it. The segment rides along as its own param so returning from a club
  // detail lands in the segment the person left — the same reason `tab` is in
  // the URL at all.
  const clubSegment = searchParams.get("seg") === "clubs" ? "clubs" : "communities";
  const [searchQuery, setSearchQuery] = useState("");
  // The Communities search is SERVER-side (name/description ILIKE, trigram
  // indexed) and therefore needs its own state: writing into the shared
  // `searchQuery` would re-filter the Gruppen feed and the map on every
  // keystroke. `communityTerm` is the debounced value loadData actually asks
  // the server for.
  const [communityQuery, setCommunityQuery] = useState("");
  const [communityTerm, setCommunityTerm] = useState("");
  const [clubsSearching, setClubsSearching] = useState(false);
  const [favorites, setFavorites] = useState(new Set());
  const [joined, setJoined] = useState(new Set());
  const [loading, setLoading] = useState(true);

  // Committed filters (actively applied to lists)
  const [zeitFilter, setZeitFilter] = useState('alle');
  const [zeitFrom, setZeitFrom] = useState('');
  const [zeitTo, setZeitTo] = useState('');
  const [alterFilter, setAlterFilter] = useState([18, 70]);
  const [sichtFilter, setSichtFilter] = useState('alle');
  const [kategorieFilter, setKategorieFilter] = useState(() => new Set());
  // Umkreis in km, null = kein Limit. Play review „Suzkapu" (02.09.2026):
  // „Filter für Benachrichtigungen etc. bezüglich Umkreis wären wichtig."
  const [umkreisFilter, setUmkreisFilter] = useState(null);

  // Staged filters (selected inside open panel, not yet applied)
  const [showFilters, setShowFilters] = useState(false);
  const [showAvatarGate, setShowAvatarGate] = useState(false);
  const [stagedZeit, setStagedZeit] = useState('alle');
  const [stagedZeitFrom, setStagedZeitFrom] = useState('');
  const [stagedZeitTo, setStagedZeitTo] = useState('');
  const [stagedAlter, setStagedAlter] = useState([18, 70]);
  const [stagedSicht, setStagedSicht] = useState('alle');
  const [stagedKategorie, setStagedKategorie] = useState(() => new Set());
  const [stagedUmkreis, setStagedUmkreis] = useState(null);
  const navigate = useNavigate();
  const toast = useToast();
  const { t } = useTranslation();

  const activeFilterCount = [
    // Zeit only applies to the Gruppen/Karte feeds — clubs have no date filter,
    // so it must not inflate the badge on the Clubs tab.
    activeTab !== 'clubs' && zeitFilter !== 'alle',
    alterFilter[0] !== 18 || alterFilter[1] !== 70,
    sichtFilter !== 'alle',
    kategorieFilter.size > 0,
    umkreisFilter != null,
  ].filter(Boolean).length;

  // Min length 2 (below that the server would scan for a single letter and the
  // answer would be meaningless anyway), debounced 300 ms — the same numbers
  // the admin club search uses.
  const COMMUNITY_SEARCH_MIN = 2;
  useEffect(() => {
    const term = communityQuery.trim();
    const next = term.length >= COMMUNITY_SEARCH_MIN ? term : "";
    if (next === communityTerm) { setClubsSearching(false); return undefined; }
    setClubsSearching(true);
    const h = setTimeout(() => setCommunityTerm(next), 300);
    return () => clearTimeout(h);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityQuery]);

  // The clubs branch refetches per segment and per committed search term;
  // loadSeqRef below drops whichever answer is no longer the current question.
  useEffect(() => {
    loadData();
  }, [activeTab, clubSegment, communityTerm]);

  // Pull-to-refresh re-runs the active tab's fetches (hook keeps the latest
  // closure, so tab switches are picked up without useCallback).
  useOnPullRefresh(() => loadData());

  // Last-write-wins guard: a fast Gruppen→Clubs switch on a slow connection
  // let the STALE tab's response settle last and overwrite the shared
  // favorites/joined sets with the other tab's ids (wrong hearts, joined
  // clubs offering "Beitreten"). Every fetch takes a sequence number; only
  // the newest may write.
  const loadSeqRef = useRef(0);

  const loadData = async () => {
    // The Karte tab renders MapView, which fetches its own pins — the four
    // club/group calls below were fired and their results thrown away.
    if (activeTab === 'karte') { setLoading(false); return; }
    const seq = ++loadSeqRef.current;
    const isStale = () => seq !== loadSeqRef.current;
    setLoading(true);
    try {
      if (activeTab === "gruppen") {
        const [groupsRes, favGroupsRes, joinedGroupsRes, joinedClubsRes, dealsRes] = await Promise.all([
          // upcoming:true so past one-off events leave the feed (the backend
          // keeps weekly-recurring groups via their next occurrence).
          // include_club_events: club events belong in the Gruppen feed too —
          // but only those of PUBLIC clubs (Tobi 2026-09-04). The server decides
          // that against the live parent club; nothing is filtered here, so a
          // private club's events never reach the client at all.
          api.get("/groups", { params: { type: "group", upcoming: "true", include_club_events: "true", limit: GROUPS_PAGE, offset: 0 } }),
          groups.getFavorites().catch(() => ({ data: [] })),
          groups.getJoined().catch(() => ({ data: [] })),
          clubs.getJoined().catch(() => ({ data: [] })),
          dealsApi.getAll().catch(() => ({ data: [] })),
        ]);
        if (isStale()) return;
        setGroupList(groupsRes.data || []);
        // A full page means there is probably another one. The server's ORDER
        // BY carries an explicit `g.id DESC` tie-breaker added specifically so
        // LIMIT/OFFSET paging cannot repeat or skip a row across boundaries.
        setGroupsHasMore((groupsRes.data || []).length >= GROUPS_PAGE);
        setDealList(dealsRes.data || []);
        setFavorites(new Set((favGroupsRes.data || []).map(g => g.id)));
        // The same list the Community tab shows as „Meine Communities“ /
        // „Meine Clubs“. Keeping it here means the rail is already there when
        // the tab opens — before, the page drew „Finde deine Community!“ first
        // and the rail then pushed everything down (test round 18.11.2026).
        // Only a non-empty answer: the call above swallows its errors as [].
        if ((joinedClubsRes.data || []).length > 0) {
          setMyClubs(joinedClubsRes.data);
          rememberMyClubs(user?.id, joinedClubsRes.data);
        }
        setJoined(new Set([
          ...(joinedGroupsRes.data || []).map(g => g.id),
          ...(joinedClubsRes.data || []).map(c => c.id),
        ]));
      } else {
        const [allClubsRes, myClubsRes, favClubsRes, joinedGroupsRes, dealsRes] = await Promise.all([
          // One request per segment: club_type does the splitting on the
          // server, so the 100-row page belongs entirely to the segment on
          // screen. Filtering a shared page here would let one kind starve
          // the other out of the limit. `search` is forwarded only once it
          // reached the minimum length (empty string = no filter).
          clubs.getAll({
            limit: 100,
            club_type: clubSegment === 'clubs' ? 'official' : 'community',
            ...(communityTerm && clubSegment === 'communities' ? { search: communityTerm } : {}),
          }),
          clubs.getJoined().catch(() => ({ data: [] })),
          clubs.getFavorites().catch(() => ({ data: [] })),
          groups.getJoined().catch(() => ({ data: [] })),
          // Deals live above the club list since the Explore deals tab went
          // away. Same tolerant call as the Gruppen branch.
          dealsApi.getAll().catch(() => ({ data: [] })),
        ]);
        if (isStale()) return;
        setClubList(allClubsRes.data || []);
        setDealList(dealsRes.data || []);
        setMyClubs(myClubsRes.data || []);
        rememberMyClubs(user?.id, myClubsRes.data || []);
        setFavorites(new Set((favClubsRes.data || []).map(c => c.id)));
        setJoined(new Set([
          ...(joinedGroupsRes.data || []).map(g => g.id),
          ...(myClubsRes.data || []).map(c => c.id),
        ]));
      }
    } catch (error) {
      if (isStale()) return;
      if (!error.response) {
        toast.error(t('home.toast.serverDown'));
      } else {
        toast.error(t('home.toast.loadError'));
      }
    } finally {
      // A superseded fetch must not clear the skeleton the newer one shows.
      if (!isStale()) { setLoading(false); setClubsSearching(false); }
    }
  };

  // ── Filter helpers ───────────────────────────────────────────────
  const matchesZeit = (item) => {
    if (zeitFilter === 'alle') return true;
    if (!item.date) return true;
    // Use the NEXT occurrence so weekly-recurring groups (whose stored date is
    // in the past but whose card badge reads "Heute"/"Morgen") are matched by
    // the date filters instead of silently dropped.
    const d = nextOccurrence(item) || new Date(item.date);
    // `d` is UTC-TAGGED wall-clock (see the contract note in utils/recurrence).
    // Every boundary below must therefore be built with UTC arithmetic: the old
    // local-getter version put an event at 22:00 Vienna on the NEXT calendar
    // day, so the "Heute" filter hid exactly the events happening tonight while
    // the card next to it was badged "Heute". The 'ganztags' branch below has
    // used getUTC* since it was written — this is the rest of the function
    // catching up to it.
    const today = new Date(viennaTodayUTC());
    const plusDays = (base, n) => {
      const x = new Date(base);
      x.setUTCDate(x.getUTCDate() + n);
      return x;
    };

    if (zeitFilter === 'zeitraum') {
      if (zeitFrom) {
        // <input type="date"> values parse as UTC midnight already.
        const from = new Date(zeitFrom);
        if (d < from) return false;
      }
      if (zeitTo) {
        const to = new Date(zeitTo);
        to.setUTCHours(23, 59, 59, 999);
        if (d > to) return false;
      }
      return true;
    }
    if (zeitFilter === 'heute') {
      return d >= today && d < plusDays(today, 1);
    }
    if (zeitFilter === 'woche') {
      return d >= today && d < plusDays(today, 7);
    }
    if (zeitFilter === 'wochenende') {
      const day = today.getUTCDay();
      const sat = day === 6 ? today : day === 0 ? plusDays(today, -1) : plusDays(today, 6 - day);
      return d >= sat && d < plusDays(sat, 2);
    }
    if (zeitFilter === 'monat') {
      const monthEnd = new Date(today);
      monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
      return d >= today && d < monthEnd;
    }
    if (zeitFilter === 'ganztags') {
      // Date-only events are stored at UTC midnight; local getHours() shifts by
      // the Vienna offset and made every all-day event fail this check (empty
      // list). UTC accessors correctly identify "no specific time" events.
      return d.getUTCHours() === 0 && d.getUTCMinutes() === 0;
    }
    return true;
  };

  const matchesAlter = (item) => {
    const [filterMin, filterMax] = alterFilter;
    if (filterMin === 18 && filterMax === 70) return true;
    // The API never returns min_age/max_age — it returns the group's target
    // range (target_age_min/max) and the actual member-age range (age_min/max).
    // The old code read the non-existent fields, so the slider did nothing.
    const gMin = item.target_age_min ?? item.age_min;
    const gMax = item.target_age_max ?? item.age_max;
    if (gMin == null && gMax == null) return true;
    return (gMin ?? 0) <= filterMax && (gMax ?? 150) >= filterMin;
  };

  const matchesSicht = (item) => {
    if (sichtFilter === 'alle') return true;
    if (sichtFilter === 'oeffentlich') return !item.is_private;
    return !!item.is_private;
  };

  // A group's `category` is a free-text string like "Tennis" or "Brettspiele".
  // We map selected MAIN-category ids (e.g. 'sport') to their sub-category
  // names + main label and check membership case-insensitively.
  const matchesKategorie = (item) => {
    if (kategorieFilter.size === 0) return true;
    // Multi-category: match if ANY of the item's categories falls under a
    // selected main category. Falls back to the single primary `category`.
    const itemCats = (Array.isArray(item.categories) && item.categories.length ? item.categories : [item.category])
      .filter(Boolean).map(c => c.toLowerCase());
    if (itemCats.length === 0) return false;
    for (const mainCatId of kategorieFilter) {
      const cat = CATEGORY_HIERARCHY.find(c => c.id === mainCatId);
      if (!cat) continue;
      const label = cat.label.toLowerCase();
      // Every main category has a generic "Sonstiges" sub, so a group literally
      // categorized "Sonstiges" would match ANY selected main category. Only
      // the dedicated 'sonstiges' main category should claim those.
      const subNames = cat.subs
        .filter(s => s.name !== 'Sonstiges' || cat.id === 'sonstiges')
        .map(s => s.name.toLowerCase());
      if (itemCats.some(ic => ic === label || subNames.includes(ic))) return true;
    }
    return false;
  };

  // Umkreis. FAIL-OPEN on unknowns (see utils/geo.withinRadius): a group
  // without a map pin, or a user whose profile city never geocoded, is KEPT.
  // A filter that empties the feed with no explanation reads as a broken app,
  // not as a strict filter.
  const matchesUmkreis = (item) => withinRadius(item, user, umkreisFilter);

  // Search matches both the user-entered name and the category (e.g.
  // "Beachvolleyball") because the visible card title comes from category for
  // non-Sonstiges groups — typing the visible word has to find the group.
  const matchesSearch = (item) => {
    const q = searchQuery.toLowerCase();
    if (!q) return true;
    return (item.name || '').toLowerCase().includes(q)
        || (item.category || '').toLowerCase().includes(q);
  };

  const filteredGroups = useMemo(() => groupList.filter(g =>
    matchesSearch(g) &&
    matchesZeit(g) && matchesAlter(g) && matchesSicht(g) && matchesKategorie(g) && matchesUmkreis(g)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [groupList, searchQuery, zeitFilter, zeitFrom, zeitTo, alterFilter, sichtFilter, kategorieFilter, umkreisFilter, user?.lat, user?.lng]);

  // Append the next page. Respects loadSeqRef so a tab switch mid-flight can
  // never append a stale page onto a list that has since been replaced.
  //
  // Deliberately NOT forwarding `search` to the server: loadData does not
  // re-run on searchQuery (the client predicate filters instantly, with no
  // skeleton flash), so a search param here would describe a different query
  // than the one the existing rows came from, and page 2 would not belong with
  // page 1. Server-side search needs its own debounced refetch path — worth
  // doing, but it is a change to how the search box behaves, not to paging.
  const loadMoreGroups = async () => {
    if (groupsLoadingMore || !groupsHasMore) return;
    const seq = loadSeqRef.current;
    setGroupsLoadingMore(true);
    try {
      const res = await api.get("/groups", { params: {
        type: "group", upcoming: "true", include_club_events: "true",
        limit: GROUPS_PAGE, offset: groupList.length,
      } });
      if (seq !== loadSeqRef.current) return;
      const page = res.data || [];
      // De-duplicate defensively: a group created between the two requests
      // shifts the offset window by one.
      setGroupList(prev => {
        const seen = new Set(prev.map(g => g.id));
        return [...prev, ...page.filter(g => !seen.has(g.id))];
      });
      setGroupsHasMore(page.length >= GROUPS_PAGE);
    } catch {
      // Keep what we have; the button stays available for another try.
    } finally {
      // Unconditionally — the earlier `if (seq === loadSeqRef.current)` guard
      // meant a tab switch mid-request left this stuck true forever, and the
      // "Mehr laden" button then stayed disabled for the rest of the session.
      // The guard belongs on the STATE WRITES above (appending a stale page),
      // never on releasing a loading flag.
      setGroupsLoadingMore(false);
    }
  };

  // ── "Heute & Morgen" zuerst ──────────────────────────────────────────────
  // Tobi 2026-09-15: the feed leads with what is actually about to happen.
  // The SERVER already returns the rows in this order (groupController
  // IS_IMMINENT_SQL) — that is the part that matters, because the feed is
  // LIMIT-ed and a re-sort here could never surface a group the LIMIT cut off.
  // This split only draws the two headers, using the same rule that paints the
  // card badge, so the block and the badges can never disagree.
  //
  // `.filter` preserves the server order, so within each block the cards stay
  // exactly as the backend ranked them (soonest first, then newest-first).
  const imminentGroups = useMemo(
    () => filteredGroups.filter(isHappeningSoon),
    [filteredGroups],
  );
  const laterGroups = useMemo(
    () => filteredGroups.filter((g) => !isHappeningSoon(g)),
    [filteredGroups],
  );

  // The server returns exactly one segment's clubs, already searched (Tina
  // 22.10.2026 replaced the category pills with a search box). No second
  // client-side pass: it would hide rows the server deliberately matched on
  // their description, and a local filter over a LIMIT-ed page can never find
  // what the page does not contain anyway.
  //
  // One guard stays: withOwnPendingClubs prepends the caller's own
  // not-yet-approved clubs, which are 'official' by definition — in the
  // Communities segment those must not appear.
  const isOfficial = (c) => c.club_type === 'official';
  const segmentClubs = useMemo(
    () => clubList.filter((c) => (clubSegment === 'clubs' ? isOfficial(c) : !isOfficial(c))),
    [clubList, clubSegment],
  );

  // "Meine Clubs" / "Meine Communities": one list from the server
  // (clubs.getJoined), split the same way as the feed.
  const mySegmentClubs = useMemo(
    () => myClubs.filter((c) => (clubSegment === 'clubs' ? isOfficial(c) : !isOfficial(c))),
    [myClubs, clubSegment],
  );

  // ── Filter panel actions ─────────────────────────────────────────
  const openFilters = () => {
    setStagedZeit(zeitFilter);
    setStagedZeitFrom(zeitFrom);
    setStagedZeitTo(zeitTo);
    setStagedAlter(alterFilter);
    setStagedSicht(sichtFilter);
    setStagedKategorie(new Set(kategorieFilter));
    setStagedUmkreis(umkreisFilter);
    setShowFilters(true);
  };

  const applyFilters = () => {
    setZeitFilter(stagedZeit);
    setZeitFrom(stagedZeitFrom);
    setZeitTo(stagedZeitTo);
    setAlterFilter(stagedAlter);
    setSichtFilter(stagedSicht);
    setKategorieFilter(new Set(stagedKategorie));
    setUmkreisFilter(stagedUmkreis);
    setShowFilters(false);
  };

  const resetFilters = () => {
    // Reset and immediately apply — no extra "Anwenden" click needed
    setZeitFilter('alle');
    setZeitFrom('');
    setZeitTo('');
    setAlterFilter([18, 70]);
    setSichtFilter('alle');
    setKategorieFilter(new Set());
    setUmkreisFilter(null);
    setStagedZeit('alle');
    setStagedZeitFrom('');
    setStagedZeitTo('');
    setStagedAlter([18, 70]);
    setStagedSicht('alle');
    setStagedKategorie(new Set());
    setStagedUmkreis(null);
    setShowFilters(false);
  };

  const toggleStagedKategorie = (catId) => {
    setStagedKategorie(prev => {
      const next = new Set(prev);
      if (next.has(catId)) next.delete(catId);
      else next.add(catId);
      return next;
    });
  };

  // Skeleton cards instead of a bare spinner while the feed loads
  // ("Ladezeit überbrücken" — Tina/Tobi meeting 2026-08-04). Each one has the
  // shape of the card that replaces it — a group card's frame, title lines
  // and 2×2 faces; a community/club card's bubble, title and cover across the
  // one column — so nothing jumps when the real cards arrive (test video
  // 30.11.2026: Home stood empty for a second, then the cards jumped in).
  const renderFeedSkeleton = (n = 4, variant = 'group') => (
    <div
      className={`groups-grid${variant === 'group' ? '' : ' clubs-grid'}`}
      data-testid="feed-skeleton"
      data-variant={variant}
    >
      <span className="sr-only" role="status">{t('common.loading')}</span>
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className={`feed-skel-card feed-skel-card--${variant}`} aria-hidden="true">
          {variant !== 'group' && <div className="skeleton feed-skel-bubble" />}
          <div className="skeleton skeleton-line feed-skel-title" style={{ width: `${72 - (i % 3) * 10}%` }} />
          <div className="skeleton skeleton-line skeleton-line--sub" style={{ width: `${46 - (i % 2) * 8}%` }} />
          {variant === 'group' ? (
            <div className="feed-skel-faces">
              {[0, 1, 2, 3].map((k) => <div key={k} className="skeleton" />)}
            </div>
          ) : (
            <div className="skeleton feed-skel-cover" />
          )}
          {variant === 'club' && <div className="skeleton feed-skel-cta" />}
        </div>
      ))}
    </div>
  );

  // Renders one block of the Gruppen feed. `indexOffset` continues the
  // sponsored-deal cadence across the two blocks so splitting the feed into
  // "Heute & Morgen" + "Weitere Gruppen" doesn't reset the counter and double
  // up deal slots (Robert's spec: every 8th card, over the whole feed).
  const renderGroupCards = (list, indexOffset = 0) =>
    list.map((group, i) => {
      const idx = indexOffset + i;
      // Deals only inject into the unfiltered browse feed — when the user
      // searches/filters we skip the sponsored slots so they don't pollute
      // targeted results.
      const isPlainBrowse = !searchQuery.trim() && activeFilterCount === 0;
      const showDealAfter =
        isPlainBrowse &&
        dealList.length > 0 &&
        (idx + 1) % DEAL_INTERVAL_HOME === 0;
      const dealIdx = Math.floor((idx + 1) / DEAL_INTERVAL_HOME) - 1;
      const deal = showDealAfter ? dealList[dealIdx % dealList.length] : null;
      return (
        <React.Fragment key={group.id}>
          <GroupCard
            group={group}
            isFavorite={favorites.has(group.id)}
            isJoined={joined.has(group.id)}
            onFavorite={handleFavorite}
            onJoin={handleJoin}
            onChat={handleChat}
            onWaitlist={handleWaitlist}
            onClick={() => handleCardClick(group.id, group.type)}
          />
          {deal && (
            <DealCard key={`deal-home-${idx}-${deal.id}`} deal={deal} variant="home" />
          )}
        </React.Fragment>
      );
    });

  // ── Event handlers ───────────────────────────────────────────────
  const handleFavorite = async (groupId) => {
    const wasAlreadyFav = favorites.has(groupId);
    setFavorites(prev => {
      const n = new Set(prev);
      n.has(groupId) ? n.delete(groupId) : n.add(groupId);
      return n;
    });
    try {
      if (activeTab === 'clubs') await clubs.toggleFavorite(groupId);
      else await groups.toggleFavorite(groupId);
    } catch {
      setFavorites(prev => {
        const n = new Set(prev);
        wasAlreadyFav ? n.add(groupId) : n.delete(groupId);
        return n;
      });
      toast.error(t('home.toast.favError'));
    }
  };

  const handleJoin = async (groupId) => {
    // Join gate: no profile photo → prompt to upload first (Tina 2026-08-02).
    if (!user?.avatar_url) { setShowAvatarGate(true); return; }
    try {
      if (activeTab === 'clubs') await clubs.join(groupId);
      else await groups.join(groupId);
      setJoined(prev => new Set(prev).add(groupId));
      window.dispatchEvent(new Event('jamie:push-prompt-after-join')); // contextual push ask (NotificationPrompt)
    } catch (err) {
      // Server-side avatar gate (2026-08-04) — local pre-check can be stale.
      if (err.response?.data?.requiresAvatar) { setShowAvatarGate(true); return; }
      toast.error(err.response?.data?.error || t('home.toast.joinError'));
    }
  };

  const handleChat = (groupId) => navigate(`/chat/${groupId}`);

  const handleWaitlist = async (groupId, action) => {
    try {
      if (action === 'join') {
        const res = await groups.joinWaitlist(groupId);
        toast.success(t('home.toast.waitlistJoinedPos', { position: res.data.position }));
      } else {
        await groups.leaveWaitlist(groupId);
        toast.info(t('home.toast.waitlistLeft'));
      }
      loadData();
    } catch (error) {
      toast.error(error.response?.data?.error || t('home.toast.waitlistError'));
    }
  };

  // Clubs use a dedicated detail page; groups stay on /group/:id. Without the
  // type hint we'd hit /group/:id, fetch, then redirect — wasted round-trip.
  const handleCardClick = (id, type) =>
    navigate(type === 'club' ? `/club/${id}` : `/group/${id}`);

  const handleTabSwitch = (tab) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      if (tab === 'gruppen') next.delete('tab');
      else next.set('tab', tab);
      return next;
    }, { replace: true });
    if (tab !== 'karte') setSearchQuery('');
  };

  // ── Render helpers ───────────────────────────────────────────────
  const FilterPill = ({ value, label, current, onSelect }) => (
    <button
      className={`filter-pill${current === value ? ' active' : ''}`}
      onClick={() => onSelect(value)}
    >
      {label}
    </button>
  );

  // Switching segment keeps the tab but clears the search — the box only
  // exists in the Communities segment, and carrying a term into the Clubs list
  // would filter nothing the person can see.
  const handleSegmentSwitch = (seg) => {
    if (seg === clubSegment) return;
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'clubs');
      if (seg === 'communities') next.delete('seg');
      else next.set('seg', seg);
      return next;
    }, { replace: true });
    setCommunityQuery('');
  };

  return (
    <div className={`home-container${activeTab === 'karte' ? ' home-container--map' : ''}`}>

      {/* ── Sticky header (logo + tabs + search + categories) ──────── */}
      <div className="home-sticky-header">
        <div className="home-header">
          <JamieWordmark size="header" />
          {/* Top right, out of the flow so the wordmark stays centred
              (Robert / Lea, 18.10.2026: news and deals went unnoticed). */}
          <NotificationBell />
        </div>
        <div className="tabs-container">
          <button
            className={`tab ${activeTab === 'gruppen' ? 'active' : ''}`}
            onClick={() => handleTabSwitch('gruppen')}
          >
            {t('home.tabs.groups')}
          </button>
          <button
            className={`tab ${activeTab === 'clubs' ? 'active' : ''}`}
            onClick={() => handleTabSwitch('clubs')}
          >
            {t('home.tabs.clubs')}
          </button>
          <button
            className={`tab ${activeTab === 'karte' ? 'active' : ''}`}
            onClick={() => handleTabSwitch('karte')}
          >
            {t('home.tabs.map')}
          </button>
        </div>

        {/* Sticky search bar — Gruppen tab only. The whole bar is a button that
            opens the filter sheet (Tina 2026-07-27) — group discovery is filter-
            driven, not free-text. Deliberately NOT an <input>: tapping a
            read-only input still focuses it on iOS, which shoves the sticky
            header via the visual viewport and doesn't restore on close (the
            "page dragged down" bug). A plain div can't focus.
            The Clubs tab moved its search + category bar into the scroll content
            below Meine Clubs (Tina/Tobi 2026-09-03). */}
        {activeTab === 'gruppen' && (
          <div className="home-search-area">
            <div className="search-container">
              {/* A button, and it looks like one (test video 30.11.2026: the
                  row passed for a text field and opened a sheet; whether a
                  filter was on could not be seen). The icon and „Filter“ on
                  the left, „2 aktiv“ on the right while filters apply. A
                  <button> never focuses a keyboard on iOS, like the div before. */}
              <button
                type="button"
                className={`home-filter-btn${activeFilterCount > 0 ? ' has-active' : ''}`}
                aria-haspopup="dialog"
                aria-label={activeFilterCount > 0
                  ? `${t('home.search.filterAria')} – ${t('home.filter.activeCount', { count: activeFilterCount })}`
                  : t('home.search.filterAria')}
                onClick={openFilters}
              >
                <svg className="home-filter-btn-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <line x1="4" y1="6" x2="20" y2="6"/>
                  <line x1="8" y1="12" x2="16" y2="12"/>
                  <line x1="12" y1="18" x2="12" y2="18" strokeWidth="3"/>
                  <circle cx="9" cy="6" r="2" fill="currentColor" stroke="none"/>
                  <circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"/>
                </svg>
                <span className="home-filter-btn-label">{t('home.filter.title')}</span>
                {activeFilterCount > 0 && (
                  <span className="home-filter-btn-count" data-testid="filter-active-count">
                    {t('home.filter.activeCount', { count: activeFilterCount })}
                  </span>
                )}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ── Scrollable content ─────────────────────────────────────── */}
      <div className={`home-content${activeTab === 'karte' ? ' home-content--map' : ''}`}>

        {/* Also fires on a MISSING BIRTH DATE, not just unfinished onboarding.
            Google accounts created before 2026-09-15 could finish onboarding
            without ever being asked for one — those users have
            onboarding_completed = TRUE and no age, so the unfinished-onboarding
            check alone would never reach them. Onboarding now asks. */}
        {user && (user.onboarding_completed === false || !user.date_of_birth) ? (
          <div className="profile-warning-banner">
            <div className="profile-warning-title">{t('home.profileBanner.title')}</div>
            <p className="profile-warning-text">
              {t('home.profileBanner.text')}
            </p>
            <button className="profile-warning-button" onClick={() => navigate("/onboarding")}>
              {t('home.profileBanner.button')}
            </button>
          </div>
        ) : user && !user.avatar_url ? (
          /* Finished profile, no picture: joining is still refused
             (requiresAvatar), yet the banner above only knows the onboarding
             flag and the birth date — so Home said nothing, typically after
             „Überspringen" on onboarding's photo prompt (Tina's checklist
             10.10.2026: „Achtung, dein Profil ist nicht vollständig…"). */
          <div className="profile-warning-banner">
            <div className="profile-warning-title">{t('home.profileBanner.avatarTitle')}</div>
            <p className="profile-warning-text">
              {t('home.profileBanner.avatarText')}
            </p>
            <button className="profile-warning-button" onClick={() => navigate("/profile/edit")}>
              {t('home.profileBanner.avatarButton')}
            </button>
          </div>
        ) : null}

        {/* GRUPPEN */}
        {activeTab === 'gruppen' && (
          <div className="groups-feed">
            {loading ? renderFeedSkeleton(6) : filteredGroups.length > 0 ? (
              <>
                {/* Headers only appear when there IS something imminent —
                    otherwise the feed looks exactly as it always did instead
                    of carrying a lonely "Weitere Gruppen" label. */}
                {imminentGroups.length > 0 && (
                  <>
                    <div className="section-header">
                      <h2 className="section-heading">{t('home.sections.imminent')}</h2>
                      <span className="section-count">{imminentGroups.length}</span>
                    </div>
                    <div className="groups-grid">
                      {renderGroupCards(imminentGroups, 0)}
                    </div>
                  </>
                )}
                {laterGroups.length > 0 && (
                  <>
                    {imminentGroups.length > 0 && (
                      <div className="section-header groups-section-header--later">
                        <h2 className="section-heading">{t('home.sections.laterGroups')}</h2>
                        <span className="section-count">{laterGroups.length}</span>
                      </div>
                    )}
                    <div className="groups-grid">
                      {renderGroupCards(laterGroups, imminentGroups.length)}
                    </div>
                  </>
                )}
                {/* The feed used to simply stop at row 100 with no way on.
                    Appended pages re-split into the two blocks above, because
                    a later page can contain something happening tomorrow. */}
                {groupsHasMore && (
                  <button
                    className="groups-load-more"
                    onClick={loadMoreGroups}
                    disabled={groupsLoadingMore}
                  >
                    {groupsLoadingMore ? t('home.loadMoreLoading') : t('home.loadMore')}
                  </button>
                )}
              </>
            ) : (
              <div className="empty-state">
                <div className="empty-icon">🔍</div>
                <p>{t('home.empty.groups')}</p>
                <button className="empty-hint" onClick={() => navigate('/create-group')}>
                  {t('home.empty.groupsCta')}
                </button>
              </div>
            )}
          </div>
        )}

        {/* COMMUNITY — the label changed, the URL value is still ?tab=clubs */}
        {activeTab === 'clubs' && (
          <div className="clubs-feed">
            {/* Segmented pills, first element of the feed: they decide what
                everything below them even means. */}
            <div className="community-seg" role="tablist" aria-label={t('home.tabs.clubs')}>
              {['communities', 'clubs'].map(seg => (
                <button
                  key={seg}
                  type="button"
                  role="tab"
                  aria-selected={clubSegment === seg}
                  className={`community-seg-btn${clubSegment === seg ? ' active' : ''}`}
                  onClick={() => handleSegmentSwitch(seg)}
                >
                  {t(`home.segments.${seg}`)}
                </button>
              ))}
            </div>

            {/* "Mine", filtered to the segment on screen — a rail of official
                clubs under the Communities pill would contradict the pill.
                Hidden when empty, as before. */}
            {mySegmentClubs.length > 0 && (
              <div className="clubs-section">
                <div className="section-header">
                  <h2 className="section-heading">
                    {t(clubSegment === 'clubs' ? 'home.sections.myClubs' : 'home.sections.myCommunities')}
                  </h2>
                  <span className="section-count">{mySegmentClubs.length}</span>
                </div>
                <div className="my-clubs-scroll">
                  {mySegmentClubs.map(club => (
                    <div key={club.id} className="my-club-card" onClick={() => handleCardClick(club.id, 'club')}>
                      {/* The club picture of every other place (cards, chat
                          list): it shimmers until loaded, a logo that does
                          not fit the square is shown whole, and without a
                          picture the club symbol — no coral letter (test
                          video 30.11.2026). The name stands below. */}
                      <div className="my-club-image">
                        <GroupAvatar
                          size="fill"
                          variant="cover"
                          fade
                          label=""
                          name={club.name || club.title || ''}
                          type="club"
                          image={club.image_url}
                        />
                      </div>
                      <div className="my-club-info">
                        <h4>{club.name || club.title}</h4>
                        <span className="my-club-members">{club.member_count || club.members_count || 0} {t('groups.card.members')}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── COMMUNITIES ─────────────────────────────────────────── */}
            {clubSegment === 'communities' && (
              <div className="clubs-section">
                <div className="community-hero">
                  <h2 className="community-hero-title">{t('home.communityHero.title')}</h2>
                  <p className="community-hero-sub">{t('home.communityHero.subtitle')}</p>
                </div>

                {/* A search box instead of the category pills (Tina). A real
                    <input>, and deliberately HERE in the scroll content rather
                    than in the sticky header: focusing a field up there shoves
                    the header via the visual viewport on iOS and never restores
                    it (the "page dragged down" bug the header comment names). */}
                <input
                  className="clubs-search"
                  type="search"
                  placeholder={t('home.search.communityPlaceholder')}
                  value={communityQuery}
                  onChange={(e) => setCommunityQuery(e.target.value)}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck="false"
                />
                {communityQuery.trim().length > 0 && communityQuery.trim().length < COMMUNITY_SEARCH_MIN && (
                  <p className="clubs-search-hint">{t('home.search.minChars')}</p>
                )}
                {clubsSearching && communityQuery.trim().length >= COMMUNITY_SEARCH_MIN && (
                  <p className="clubs-search-hint">{t('home.search.searching')}</p>
                )}

                {loading ? renderFeedSkeleton(3, 'community') : segmentClubs.length > 0 ? (
                  <div className="groups-grid clubs-grid">
                    {segmentClubs.map(club => (
                      <CommunityCard
                        key={club.id}
                        community={club}
                        onClick={() => handleCardClick(club.id, 'club')}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty-state">
                    <div className="empty-icon">🔍</div>
                    <p>
                      {communityTerm
                        ? t('home.search.noResults', { query: communityTerm })
                        : t('home.empty.communities')}
                    </p>
                    <button className="empty-hint" onClick={() => navigate('/create-club?type=community')}>
                      {t('home.empty.communitiesCta')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* ── CLUBS ───────────────────────────────────────────────── */}
            {clubSegment === 'clubs' && (
              <div className="clubs-section">
                <div className="community-hero">
                  <h2 className="community-hero-title">{t('home.clubsHero.title')}</h2>
                  <p className="community-hero-sub">{t('home.clubsHero.subtitle')}</p>
                </div>

                {/* The hero CTA opens the GLOBAL event discovery, which shows
                    every club's events on purpose — the three event gates stay
                    deliberately different (project_club_event_privacy). A
                    single card's button opens that one club instead. Since
                    the test video of 30.11.2026 this one says „Alle Events
                    entdecken“: both read „Events entdecken“ and looked like
                    the same target (Tobi: Tina's card button stays). */}
                <button className="club-events-cta" onClick={() => navigate('/events')}>
                  {t('home.clubEventsDiscoverAll')}
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 18l6-6-6-6" />
                  </svg>
                </button>

                {/* Deals sit ABOVE the list: a deal has no club relation in the
                    database, so there is no club for it to sit under. */}
                {/* A club's deal an admin released into the Gruppen feed for
                    its event's day (feed_event_id, D-1) belongs to that feed
                    only — not up here. */}
                {dealList.some(deal => deal.feed_event_id == null) && (
                  <div className="deal-rows">
                    {dealList.filter(deal => deal.feed_event_id == null).map(deal => (
                      <DealCard key={`deal-club-${deal.id}`} deal={deal} variant="clubList" />
                    ))}
                  </div>
                )}

                {loading ? renderFeedSkeleton(2, 'club') : segmentClubs.length > 0 ? (
                  <div className="groups-grid clubs-grid">
                    {segmentClubs.map(club => (
                      <ClubCard
                        key={club.id}
                        club={club}
                        onOpen={() => handleCardClick(club.id, 'club')}
                      />
                    ))}
                  </div>
                ) : (
                  /* Straight after the deploy nothing is official yet — an
                     admin has to classify first. The deals above already make
                     the segment worth opening, so this says what is coming
                     instead of offering to found a club. */
                  <div className="empty-state">
                    <div className="empty-icon">🏆</div>
                    <p>{t('home.empty.officialClubs')}</p>
                    <p className="empty-sub">{t('home.empty.officialClubsHint')}</p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* KARTE */}
        {activeTab === 'karte' && (
          <Suspense fallback={<div className="home-loading"><div className="home-spinner" /></div>}>
            <MapErrorBoundary fallbackClassName="home-loading">
              <MapView />
            </MapErrorBoundary>
          </Suspense>
        )}

      </div>


      {/* ── Filter bottom sheet ─────────────────────────────────────── */}
      {showFilters && (
        <div className="filter-overlay" onClick={() => setShowFilters(false)}>
          <div className="filter-sheet" onClick={e => e.stopPropagation()}>

            {/* Drag handle */}
            <div className="filter-sheet-handle" />

            {/* Fixed header — NOT part of the scroll region (2026-07-22: with
                the title+X inside .filter-sheet-scroll, reaching the X after
                scrolling down required scrolling all the way back to the top,
                which fought with iOS momentum/rubber-band scrolling — "immer
                dragging down, kann X nie erreichen". Pinning it outside the
                scroll area makes it unconditionally visible/tappable from any
                scroll position, no scrolling needed at all. */}
            <div className="filter-sheet-header">
              <h2 className="filter-sheet-title">{t('home.filter.title')}</h2>
              <button className="filter-close-btn" onClick={() => setShowFilters(false)} aria-label={t('home.filter.close')}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18"/>
                  <line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>

            {/* Scrollable sections */}
            <div className="filter-sheet-scroll">
              {/* Zeitraum — groups only. Shown FIRST (Tina 2026-07-27): time
                  period before categories. */}
              {activeTab === 'gruppen' && (
                <div className="filter-section">
                  <h3 className="filter-section-title">{t('home.filter.time.title')}</h3>
                  <div className="filter-pills">
                    {[
                      { value: 'alle',       label: t('home.filter.time.all') },
                      { value: 'heute',      label: t('home.filter.time.today') },
                      { value: 'woche',      label: t('home.filter.time.week') },
                      { value: 'wochenende', label: t('home.filter.time.weekend') },
                      { value: 'monat',      label: t('home.filter.time.month') },
                      { value: 'ganztags',   label: t('home.filter.time.allDay') },
                      { value: 'zeitraum',   label: t('home.filter.time.custom') },
                    ].map(opt => (
                      <FilterPill key={opt.value} value={opt.value} label={opt.label} current={stagedZeit} onSelect={setStagedZeit} />
                    ))}
                  </div>
                  {stagedZeit === 'zeitraum' && (
                    <div className="filter-date-range">
                      <div className="filter-date-field">
                        <label>{t('home.filter.time.from')}</label>
                        <input type="date" value={stagedZeitFrom} onChange={e => setStagedZeitFrom(e.target.value)} className="filter-date-input" />
                      </div>
                      <div className="filter-date-field">
                        <label>{t('home.filter.time.to')}</label>
                        <input type="date" value={stagedZeitTo} onChange={e => setStagedZeitTo(e.target.value)} className="filter-date-input" />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Kategorien — both groups and clubs */}
              <div className="filter-section">
                <h3 className="filter-section-title">{t('home.filter.categories')}</h3>
                <div className="filter-pills">
                  {CATEGORY_HIERARCHY.map(cat => {
                    const selected = stagedKategorie.has(cat.id);
                    return (
                      <button
                        key={cat.id}
                        className={`filter-pill${selected ? ' active' : ''}`}
                        onClick={() => toggleStagedKategorie(cat.id)}
                        type="button"
                      >
                        {cat.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Alter — Regler */}
              <div className="filter-section">
                <div className="filter-section-title-row">
                  <h3 className="filter-section-title">{t('home.filter.age.title')}</h3>
                  <span className="filter-age-value">
                    {stagedAlter[0] === 18 && stagedAlter[1] === 70
                      ? t('home.filter.age.all')
                      : `${stagedAlter[0]} – ${stagedAlter[1] === 70 ? '70+' : stagedAlter[1]}`}
                  </span>
                </div>
                <AgeRangeSlider value={stagedAlter} onChange={setStagedAlter} />
              </div>

              {/* Umkreis — Play review „Suzkapu" (02.09.2026).
                  Only offered once the profile city has geocoded: without our
                  own coordinates every option would be a no-op, and a filter
                  that visibly does nothing is worse than no filter. The
                  Settings row explains the same gap in words. */}
              {user?.lat != null && user?.lng != null && (
                <div className="filter-section">
                  <h3 className="filter-section-title">{t('home.filter.radius.title')}</h3>
                  <div className="filter-pills">
                    <FilterPill
                      value={null}
                      label={t('home.filter.radius.all')}
                      current={stagedUmkreis}
                      onSelect={setStagedUmkreis}
                    />
                    {RADIUS_OPTIONS_KM.map(km => (
                      <FilterPill
                        key={km}
                        value={km}
                        label={t('home.filter.radius.km', { km })}
                        current={stagedUmkreis}
                        onSelect={setStagedUmkreis}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Sichtbarkeit */}
              <div className="filter-section">
                <h3 className="filter-section-title">{t('home.filter.visibility.title')}</h3>
                <div className="filter-pills">
                  {[
                    { value: 'alle',        label: t('home.filter.visibility.all') },
                    { value: 'oeffentlich', label: t('home.filter.visibility.public') },
                    { value: 'privat',      label: t('home.filter.visibility.private') },
                  ].map(opt => (
                    <FilterPill key={opt.value} value={opt.value} label={opt.label} current={stagedSicht} onSelect={setStagedSicht} />
                  ))}
                </div>
              </div>

              {/* Actions — part of the SAME scroll region as the filter
                  sections (not a pinned/sticky footer). A sticky footer
                  relies on the sheet's flex math shrinking exactly right on
                  every viewport, which kept clipping this button on some
                  devices even after fixes; putting it in normal scroll flow
                  makes it unconditionally reachable — just scroll to the
                  bottom (Tina, 2026-07-21: still cut off after the min-height
                  fix). */}
              <div className="filter-actions">
                <button className="filter-reset-btn" onClick={resetFilters}>
                  {t('home.filter.reset')}
                </button>
                <button className="filter-apply-btn" onClick={applyFilters}>
                  {t('home.filter.apply')}
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

      <AvatarGateModal isOpen={showAvatarGate} onClose={() => setShowAvatarGate(false)} />
    </div>
  );
};

export default Home;
