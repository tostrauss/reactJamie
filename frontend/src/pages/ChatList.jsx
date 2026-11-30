import { useState, useEffect, useContext, useRef, useMemo, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { groups, clubs, directMessages, friends as friendsApi } from '../utils/api';
import { thumbUrl } from '../utils/images';
import { SocketContext } from '../context/SocketContext';
import { AuthContext } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { RequestCard } from '../components/RequestCard';
import { ChatAvatar } from '../components/ChatAvatar';
import { ensureGroupFaces, needsGroupFaces, useGroupFaces } from '../utils/groupPreviews';
import { setPendingFriends, removePendingFriend } from '../utils/friendRequests';
import useOnPullRefresh from '../hooks/useOnPullRefresh';
import { proUpsellAllowed } from '../utils/platform';
import { usePaymentsConfig } from '../utils/paymentsConfig';
import '../styles/chat.css';
import '../styles/profile.css';

// Neubau 2026-08-04 (Tina/Tobi meeting): the old Gruppen/Clubs/Freunde top
// tabs are GONE. Three main tabs instead:
//   Chats     — ONE merged list (groups + clubs + DMs) with 5 filter bubbles:
//               Alle · Gruppen · Clubs · Freunde · Ungelesen
//   Anfragen  — aggregated join-request swipe deck across every owned/managed
//               group+club ("swipen soll süchtig machen" — Tina), plus the
//               incoming friend requests (Lea, 18.10.2026); segments
//               Alle · Beitritte · Freunde since 16.11.2026 (Ziel 4)
//   Verwalten — the caller's own groups/clubs with edit + request shortcuts
const MAIN_TABS = ['chats', 'anfragen', 'verwalten'];
const FILTERS = ['alle', 'gruppen', 'clubs', 'freunde', 'ungelesen'];
// Segments over the Anfragen deck (Ziel 4, Tina 16.11.2026): every card, only
// the join requests, only the friend requests.
const REQUEST_KINDS = ['alle', 'beitritte', 'freunde'];
// Old deep links / back-navigation used ?tab=gruppen|clubs|freunde — map them
// onto the Chats tab with the matching filter bubble so nothing 404s.
const LEGACY_TAB_TO_FILTER = { gruppen: 'gruppen', clubs: 'clubs', freunde: 'freunde' };

export const ChatList = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') || 'chats';
  const activeTab = MAIN_TABS.includes(rawTab) ? rawTab : 'chats';
  const filter = FILTERS.includes(searchParams.get('filter'))
    ? searchParams.get('filter')
    : (LEGACY_TAB_TO_FILTER[rawTab] || 'alle');
  const requestKind = REQUEST_KINDS.includes(searchParams.get('kind')) ? searchParams.get('kind') : 'alle';
  // Tab + filter (Chats) or segment (Anfragen, ?kind=) live in the URL so
  // swiping back from a chat or a profile restores the exact view.
  // replace:true keeps the back stack clean.
  const setParams = (tab, nextFilter) => setSearchParams(() => {
    const sp = new URLSearchParams();
    if (tab !== 'chats') sp.set('tab', tab);
    if (tab === 'chats' && nextFilter && nextFilter !== 'alle') sp.set('filter', nextFilter);
    if (tab === 'anfragen' && nextFilter && nextFilter !== 'alle') sp.set('kind', nextFilter);
    return sp;
  }, { replace: true });

  const [groupChats, setGroupChats]     = useState([]);
  const [privateChats, setPrivateChats] = useState([]);
  const [loading, setLoading]           = useState(true);
  const [showHidden, setShowHidden]     = useState(false);
  const [search, setSearch]             = useState('');
  const [menuChat, setMenuChat]         = useState(null); // long-pressed chat
  const longPress                       = useRef({ timer: null, fired: false, x: 0, y: 0 });

  // ── Anfragen deck state ────────────────────────────────────────────────
  // `requests` is the raw server snapshot; `processedIds` are the ones handled
  // THIS session. The deck derives from both, so a live refetch (socket ping,
  // pull-to-refresh) can replace `requests` at any moment without corrupting
  // the deck position — no index to go stale.
  const [requests, setRequests]           = useState([]);
  // Incoming friend requests share the deck since 18.10.2026 — Lea: „Man
  // bemerkt die Freundschaftsanfragen nicht, nur wenn man aufs eigene Profil
  // schaut.“ Own snapshot, same processedIds rules as the join requests.
  const [friendRequests, setFriendRequests] = useState([]);
  const [requestsLoading, setRequestsLoading] = useState(true);
  const [processedIds, setProcessedIds]   = useState(() => new Set());
  // "Überspringen" (Tina, 07.11.2026): park a card at the END of the deck
  // without deciding — declining just to see the next person costs the asker
  // one of their two request attempts (join_attempt budget), so the deck needs
  // a third way out. Session-local only; a reload shows the card first again.
  const [skippedKeys, setSkippedKeys]     = useState(() => new Set());
  const [processing, setProcessing]       = useState(false);
  const [dragX, setDragX]                 = useState(0);
  const dragStartX                        = useRef(null);
  // Live drag distance in a ref: onCardEnd must read the CURRENT offset, not the
  // `dragX` state, which lags a fast flick (down→move→up in one tick before React
  // re-renders) → the closure still saw 0 and the swipe was a silent no-op.
  const dragXRef                          = useRef(0);

  const navigate = useNavigate();
  const { socket } = useContext(SocketContext);
  // „Überspringen“ in the Anfragen deck is a JAMIE Pro feature (Tina + Tobi,
  // 17.11.2026: zahlen muss man, „wenn man auf ‚Überspringen‘ klickt, bei der
  // Auswahl, wer in der Gruppe sein darf“). Pro and app admins skip as
  // before; everyone else gets the Pro offer on the tap. No provider (a bare
  // render) reads as a free account.
  const { user, isPro } = useContext(AuthContext) || {};
  const canSkip = !!isPro || !!user?.is_admin;
  usePaymentsConfig(); // re-render when the runtime payments config arrives
  const toast = useToast();
  const { t, i18n } = useTranslation();
  const lang = i18n.resolvedLanguage || i18n.language || 'de';
  const dateLocale = lang.startsWith('en') ? 'en-US' : lang.startsWith('it') ? 'it-IT' : lang.startsWith('fr') ? 'fr-FR' : lang.startsWith('es') ? 'es-ES' : 'de-DE';

  useEffect(() => {
    loadData();
    loadRequests();
  }, []);

  // Members' faces for the chats without a picture (UI-Paket 30.11.2026):
  // asked once for all of them AFTER the list has arrived — the rows show
  // their symbol first, the faces fade in. Never per row, never on the
  // footer bar's counter path (utils/groupPreviews.js).
  const faceIds = groupChats
    .filter(c => needsGroupFaces({ type: c.type, image: c.avatar, clubImage: c.clubAvatar }))
    .map(c => c.id);
  const faces = useGroupFaces(faceIds);

  // Pull-to-refresh: re-fetch chats + requests (stale unread/request counts
  // were the complaint — Tina 2026-08-02), and the faces with them.
  useOnPullRefresh(() => {
    loadData();
    loadRequests();
    if (faceIds.length) ensureGroupFaces(faceIds, { force: true });
  });

  // Clear the search when switching main tabs so each starts unfiltered.
  useEffect(() => { setSearch(''); }, [activeTab]);

  useEffect(() => {
    if (!socket) return;
    // receive_message is room-scoped (only fires with the chat OPEN, i.e.
    // never on this page) — group_message_notification is the per-user nudge
    // the backend sends to every member and is what actually updates rows here.
    socket.on('receive_message', handleNewGroupMessage);
    socket.on('group_message_notification', handleGroupNotification);
    socket.on('new_dm_notification', handleNewDM);
    // Live join-request signal (2026-08-04): backend pings the owner's user
    // room on every new request — THE fix for the frozen "Anfragen (1)" badge.
    socket.on('join_request_update', handleJoinRequestUpdate);
    // Same for friend requests (18.10.2026): pinged once a request to us is
    // stored, and after we answered one on another device.
    socket.on('friend_request_update', handleFriendRequestUpdate);
    return () => {
      socket.off('receive_message', handleNewGroupMessage);
      socket.off('group_message_notification', handleGroupNotification);
      socket.off('new_dm_notification', handleNewDM);
      socket.off('join_request_update', handleJoinRequestUpdate);
      socket.off('friend_request_update', handleFriendRequestUpdate);
    };
  }, [socket]);

  // silent=true refreshes the rows WITHOUT flipping the skeleton state — used
  // by socket handlers (first-ever DM) so the visible list doesn't flash to
  // placeholders while the user is looking at it (review finding 2026-08-04).
  const loadData = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [joinedRes, dmsRes] = await Promise.all([
        groups.getJoined().catch(() => null),
        directMessages.getConversations().catch(() => null),
      ]);

      // Club events (type='event') are chats of their own and get a row like
      // a group (filter "Gruppen"). They used to be filtered out on the
      // assumption that the club row covered them — it never did: the club
      // row shows only the club's own chat, so a busy event chat stayed
      // invisible here and in the unread badge (Tina 08.10.2026, "JAMIE x
      // Mon Ami Halloween").
      setGroupChats((joinedRes?.data || [])
        .map(g => {
          return {
            id: g.id,
            name: g.name || g.title,
            // Sender + text separat, damit der Absender im Preview leicht
            // fetter gerendert werden kann (Tobi 2026-08-05).
            lastSender: g.last_message ? (g.last_message_sender || '') : '',
            // A voice message stores a URL in content — show a label, never
            // "/media/uploads/abc.webm", as the chat-list preview.
            lastText: g.last_message_type === 'voice' ? t('chat.voice.label')
              : g.last_message_type === 'image' ? t('chat.photo.label')
              : (g.last_message || ''),
            // ts = raw last-activity epoch for the merged sort across kinds.
            // The server's preview skips join/leave lines (Video-Befunde
            // 30.11.2026): a chat with nothing else sorts by when one joined
            // it (joined_at, newer servers), so a chat just joined comes first.
            ts: Math.max(
              g.last_message_time ? new Date(g.last_message_time).getTime() : 0,
              g.joined_at ? new Date(g.joined_at).getTime() || 0 : 0,
            ),
            time: g.last_message_time ? formatTime(g.last_message_time) : '',
            unread: g.unread_count || 0,
            avatar: g.image_url,
            // An event without a picture shows its club's (UI-Paket
            // 30.11.2026) — sent only while the club lives.
            clubAvatar: g.parent_club_image || null,
            type: g.type,
            isOwner: g.role === 'owner',
            is_private: g.is_private,
            members: g.members_count || 0,
            maxMembers: g.max_members || null,
            pendingRequests: g.pending_request_count || 0,
            archived: !!g.archived,
          };
        }));

      setPrivateChats((dmsRes?.data || []).map(dm => ({
        id: dm.other_user_id,
        name: dm.other_user_name,
        lastSender: '', // 1:1-Chat — Absender ist klar, kein Prefix
        lastText: dm.last_message_type === 'voice' ? t('chat.voice.label')
          : dm.last_message_type === 'image' ? t('chat.photo.label')
          : (dm.last_message_text || ''),
        ts: dm.last_message_at ? new Date(dm.last_message_at).getTime() : 0,
        time: dm.last_message_at ? formatTime(dm.last_message_at) : '',
        unread: dm.unread_count || 0,
        avatar: dm.other_user_avatar,
        isDM: true,
        archived: !!dm.is_archived,
      })));
    } catch {
      // Both fetches already .catch(() => null) — nothing actionable here.
    } finally {
      setLoading(false);
    }
  };

  // Each kind refetches on its own: a socket ping for one never reloads the
  // other, and a failed fetch keeps that kind's last snapshot.
  const loadJoinRequests = useCallback(async () => {
    try {
      const res = await groups.getAllRequests();
      setRequests(res.data || []);
    } catch {
      // Non-fatal: tab shows its empty state; toast only spams here.
    }
  }, []);

  const loadFriendRequests = useCallback(async () => {
    try {
      const res = await friendsApi.getPending();
      setFriendRequests(res.data || []);
      // The same list feeds the footer bar's dot and the „Anfragen“ block of
      // the Friends page (utils/friendRequests.js) — one state for all three.
      setPendingFriends(res.data || []);
    } catch {
      // Same as above — the deck keeps what it has.
    }
  }, []);

  const loadRequests = useCallback(async () => {
    await Promise.all([loadJoinRequests(), loadFriendRequests()]);
    setRequestsLoading(false);
  }, [loadJoinRequests, loadFriendRequests]);

  const formatTime = (dateStr) => {
    const date = new Date(dateStr);
    const now = new Date();
    const diffDays = Math.floor((now - date) / 86400000);
    if (diffDays === 0) return date.toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' });
    if (diffDays === 1) return t('chat.list.dateYesterday');
    if (diffDays < 7)  return date.toLocaleDateString(dateLocale, { weekday: 'short' });
    return date.toLocaleDateString(dateLocale, { day: '2-digit', month: '2-digit' });
  };

  // Patch a chat row AND move it to the top — the merged list is ordered by
  // last-message time, so a chat that just received a message belongs at 0.
  const bumpToTop = (list, id, patch) => {
    const idx = list.findIndex(c => c.id === id);
    if (idx === -1) return list;
    return [
      { ...list[idx], ...patch, ts: Date.now() },
      ...list.slice(0, idx),
      ...list.slice(idx + 1),
    ];
  };

  // „Jenny hat die Gruppe verlassen 👋“ and „… ist der Gruppe beigetreten 🎉“
  // are no news for the list (Video-Befunde 30.11.2026, Tobi: Variante B):
  // they neither replace the preview, nor move the chat up, nor count as
  // unread — the server's list says the same after a reload. Every other line
  // (JAMIE's nudges, a poll's result) is handled as before.
  const isJoinLeaveLine = (data) => data?.message_type === 'system'
    && (data.system_kind === 'join' || data.system_kind === 'leave');

  const handleNewGroupMessage = (data) => {
    if (isJoinLeaveLine(data)) return;
    setGroupChats(prev => {
      const id = data.group_id || data.groupId;
      const row = prev.find(c => c.id === id);
      if (!row) return prev;
      return bumpToTop(prev, id, {
        lastSender: data.user_name || '',
        lastText: data.message_type === 'voice' ? t('chat.voice.label')
          : data.message_type === 'image' ? t('chat.photo.label')
          : (data.content || ''),
        time: formatTime(new Date().toISOString()),
        unread: (row.unread || 0) + 1,
      });
    });
  };

  const handleGroupNotification = (data) => {
    if (isJoinLeaveLine(data)) return;
    setGroupChats(prev => {
      const row = prev.find(c => c.id === data.group_id);
      if (!row) return prev;
      return bumpToTop(prev, data.group_id, {
        lastSender: data.user_name || '',
        lastText: data.message_type === 'voice' ? t('chat.voice.label')
          : data.message_type === 'image' ? t('chat.photo.label')
          : (data.content || ''),
        time: formatTime(new Date().toISOString()),
        unread: (row.unread || 0) + 1,
      });
    });
  };

  const handleNewDM = (data) => {
    const preview = data.message_type === 'voice' ? t('chat.voice.label')
      : data.message_type === 'image' ? t('chat.photo.label')
      : (typeof data.message === 'string' ? data.message : (data.message?.content || ''));
    setPrivateChats(prev => {
      const row = prev.find(c => c.id === data.senderId);
      // First-ever DM from a new friend has no row yet — refetch (silently,
      // no skeleton flash over the visible list) so it appears.
      if (!row) { loadData(true); return prev; }
      return bumpToTop(prev, data.senderId, {
        lastText: preview,
        time: formatTime(new Date().toISOString()),
        unread: (row.unread || 0) + 1,
      });
    });
  };

  const handleJoinRequestUpdate = (data) => {
    // Refetch the deck (cheap, deduped by processedIds — never corrupts the
    // deck position) and bump the per-chat chip immediately.
    loadJoinRequests();
    if (data?.group_id) {
      setGroupChats(prev => prev.map(c =>
        c.id === data.group_id ? { ...c, pendingRequests: (c.pendingRequests || 0) + 1 } : c
      ));
    }
  };

  // The payload names no one on purpose — the pending list is the truth.
  const handleFriendRequestUpdate = () => { loadFriendRequests(); };

  const openChat = (chat) => chat.isDM ? navigate(`/dm/${chat.id}`) : navigate(`/chat/${chat.id}`);

  // ── Anfragen deck ──────────────────────────────────────────────────────
  // Dedupe key includes updated_at: a re-submitted request REUSES its row id
  // (backend ON CONFLICT upsert), so id alone would keep the fresh incarnation
  // invisible for the rest of the session (review finding 2026-08-04). Stale
  // refetch races still dedupe correctly — a stale row carries the OLD
  // updated_at and stays filtered. A re-sent or restored friend request reuses
  // its row the same way; the kind prefix keeps a friend request and a join
  // request with the same id apart (two tables, two sequences).
  const reqKey = (r) => `${r.kind || 'join'}:${r.id}:${r.updated_at}`;

  // RequestCard renders the join-request payload (user_*). A friend request
  // carries the same facts as requester_* — mapped once here, so the card,
  // the next-card preview and the toasts need no second shape.
  const friendCards = useMemo(() => [...friendRequests]
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    .map(f => ({
      kind: 'friend',
      id: f.id,
      updated_at: f.updated_at,
      user_id: f.requester_id,
      user_name: f.requester_name,
      user_avatar: f.requester_avatar,
      user_age: f.requester_age,
      user_trusted: f.requester_trusted,
      user_interests: f.requester_interests,
      user_attendance_step: f.requester_attendance_step,
    })), [friendRequests]);

  // Order: friend requests FIRST, then the join requests as before — each
  // kind oldest first, the deck's "wer am längsten wartet, kommt zuerst dran".
  // Friend requests lead because they are what went unnoticed (Lea), there
  // are only ever a few, and a swipe each costs a club owner nothing; behind
  // a backlog of 30 join requests they would be buried again.
  const deckAll = useMemo(() => {
    const base = [...friendCards, ...requests].filter(r => !processedIds.has(reqKey(r)));
    if (!skippedKeys.size) return base;
    // Skipped cards go to the back, in skip order (Set keeps insertion order);
    // re-skipping the same card moves it to the end again, so the deck rotates.
    const fresh = base.filter(r => !skippedKeys.has(reqKey(r)));
    const parked = [...skippedKeys]
      .map(k => base.find(r => reqKey(r) === k))
      .filter(Boolean);
    return [...fresh, ...parked];
  }, [friendCards, requests, processedIds, skippedKeys]);
  // The segment's share of it (Ziel 4, 16.11.2026) — same order, so skipping
  // inside a segment rotates within it. The tab dot, the counts and the
  // progress always read the whole deck.
  const deck = useMemo(() => (requestKind === 'alle'
    ? deckAll
    : deckAll.filter(r => (r.kind === 'friend') === (requestKind === 'freunde'))), [deckAll, requestKind]);
  const friendCount = deckAll.filter(r => r.kind === 'friend').length;
  const joinCount = deckAll.length - friendCount;
  const current = deck[0];
  const nextReq = deck[1];
  const sessionDone = processedIds.size;

  const markProcessed = (id) => setProcessedIds(prev => new Set(prev).add(id));
  const unmarkProcessed = (id) => setProcessedIds(prev => {
    const next = new Set(prev);
    next.delete(id);
    return next;
  });

  const isFriend = (r) => r.kind === 'friend';

  // Route the action to the right API by card kind — friend requests to the
  // friendship endpoints; club requests to the club one, since co-managers
  // may handle those and the group endpoint would 403. All take
  // accept / reject / undo.
  const respond = (r, action) => (isFriend(r)
    ? friendsApi.respondRequest(r.id, action)
    : (r.group_type === 'club' ? clubs : groups).handleRequest(r.group_id, r.id, action));

  // A friend request's error never shows the server text (the friendship
  // endpoints answer in English). 404 = no longer open: answered on another
  // device, expired after 30 days, or the sender is gone. Say that, and
  // refetch so the stale card leaves the deck.
  const friendRequestFailed = (err, fallbackKey) => {
    toast.error(err.response?.status === 404 ? t('chat.list.toast.requestGone') : t(fallbackKey));
    loadFriendRequests();
  };

  const decrementChatChip = (groupId) => setGroupChats(prev => prev.map(c =>
    c.id === groupId ? { ...c, pendingRequests: Math.max(0, (c.pendingRequests || 0) - 1) } : c
  ));

  const deckAccept = async () => {
    if (processing || !current) return;
    const r = current;
    setProcessing(true);
    try {
      await respond(r, 'accept');
      markProcessed(reqKey(r));
      if (isFriend(r)) removePendingFriend(r.id);
      if (!isFriend(r)) decrementChatChip(r.group_id);
      resetDrag();
      // A join toast names the group or event (Ziel 4, 16.11.2026) — with
      // several of them in the deck „Max wurde angenommen!“ left open where.
      toast.success(isFriend(r)
        ? t('chat.list.toast.friendAccepted', { name: r.user_name })
        : t('chat.list.toast.requestAccepted', { name: r.user_name, group: r.group_name }));
    } catch (err) {
      if (isFriend(r)) friendRequestFailed(err, 'chat.list.toast.requestAcceptError');
      else toast.error(err.response?.data?.error || t('chat.list.toast.requestAcceptError'));
    } finally {
      setProcessing(false);
    }
  };

  // No API call, no effect on the asker — purely reorders the local deck
  // (which is why the Pro rule lives here and nowhere on the server).
  const deckSkip = () => {
    if (processing || !current || deck.length < 2) return;
    // A free account: the card stays in front and the Pro offer opens with
    // its own first row („Anfragen überspringen“, Tobi 18.11.2026), so the
    // sheet says why it came. App.jsx owns the sheet and its platform rules.
    if (!canSkip) {
      window.dispatchEvent(new CustomEvent('jamie:open-pro-modal', { detail: { feature: 'skipRequests' } }));
      return;
    }
    const k = reqKey(current);
    setSkippedKeys(prev => {
      const next = new Set(prev);
      next.delete(k); // re-add moves it to the end → full rotation
      next.add(k);
      return next;
    });
    resetDrag();
  };

  const deckDecline = async () => {
    if (processing || !current) return;
    const r = current;
    setProcessing(true);
    try {
      const res = await respond(r, 'reject');
      markProcessed(reqKey(r));
      if (isFriend(r)) removePendingFriend(r.id);
      if (!isFriend(r)) decrementChatChip(r.group_id);
      resetDrag();
      // attempts_left 0: that was the asker's second rejection, so they can
      // never ask for this group again (utils/joinAttempts.js) — the toast
      // says so while „Rückgängig“ can still take it back (Ziel 4, 16.11.).
      const lastAttempt = !isFriend(r) && res?.data?.attempts_left === 0;
      // Undoable — revert a mis-swipe (established pattern, Tobi 2026-07-31).
      toast.showUndo(
        isFriend(r)
          ? t('chat.list.toast.friendDeclined', { name: r.user_name })
          : t(lastAttempt ? 'chat.list.toast.requestDeclinedLast' : 'chat.list.toast.requestDeclined',
            { name: r.user_name, group: r.group_name }),
        async () => {
          try {
            await respond(r, 'undo');
            unmarkProcessed(reqKey(r));
            // Restore the chip AND refetch: if a socket ping refreshed the
            // snapshot between decline and undo, the rejected row is gone from
            // `requests` — without the refetch the card would never reappear
            // (review finding 2026-08-04). Note the undone row keeps its
            // updated_at from the undo, so the refetched incarnation is
            // visible regardless of the local unmark. Friend requests: the
            // same, without a chip.
            if (isFriend(r)) {
              loadFriendRequests();
            } else {
              setGroupChats(prev => prev.map(c =>
                c.id === r.group_id ? { ...c, pendingRequests: (c.pendingRequests || 0) + 1 } : c
              ));
              loadJoinRequests();
            }
          } catch {
            toast.error(t('chat.list.toast.requestDeclineError'));
          }
        },
        t('common.undo')
      );
    } catch (err) {
      if (isFriend(r)) friendRequestFailed(err, 'chat.list.toast.requestDeclineError');
      else toast.error(err.response?.data?.error || t('chat.list.toast.requestDeclineError'));
    } finally {
      setProcessing(false);
    }
  };

  // Swipe: right = accept, left = decline (same thresholds as the old modal).
  const SWIPE_THRESHOLD = 90;
  const resetDrag = () => { dragStartX.current = null; dragXRef.current = 0; setDragX(0); };
  const onCardDown = (e) => {
    if (processing) return;
    dragStartX.current = e.clientX;
    dragXRef.current = 0;
    // Keep pointermove/up firing even if the finger leaves the card bounds.
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* not supported */ }
  };
  const onCardMove = (e) => {
    if (dragStartX.current == null) return;
    const dx = e.clientX - dragStartX.current;
    dragXRef.current = dx;
    setDragX(dx);
  };
  const onCardEnd = () => {
    if (dragStartX.current == null) return;
    const dx = dragXRef.current;
    resetDrag();
    if (dx > SWIPE_THRESHOLD) deckAccept();
    else if (dx < -SWIPE_THRESHOLD) deckDecline();
  };

  // ── Long-press to hide (Chats tab) ─────────────────────────────────────
  const startPress = (chat, e) => {
    longPress.current.fired = false;
    const pt = e.touches?.[0] || e;
    longPress.current.x = pt?.clientX ?? 0;
    longPress.current.y = pt?.clientY ?? 0;
    clearTimeout(longPress.current.timer);
    longPress.current.timer = setTimeout(() => {
      longPress.current.fired = true;
      if (navigator.vibrate) { try { navigator.vibrate(15); } catch { /* ignore */ } }
      setMenuChat({ chat });
    }, 450);
  };
  const movePress = (e) => {
    const pt = e.touches?.[0] || e;
    if (Math.abs((pt?.clientX ?? 0) - longPress.current.x) > 10 ||
        Math.abs((pt?.clientY ?? 0) - longPress.current.y) > 10) {
      clearTimeout(longPress.current.timer);
    }
  };
  const endPress = () => clearTimeout(longPress.current.timer);
  const guardedOpen = (chat) => () => {
    if (longPress.current.fired) { longPress.current.fired = false; return; }
    openChat(chat);
  };
  const pressProps = (chat) => ({
    onPointerDown: (e) => startPress(chat, e),
    onPointerMove: movePress,
    onPointerUp: endPress,
    onPointerLeave: endPress,
  });

  const setChatArchivedLocal = (chat, archived) => {
    if (chat.isDM) setPrivateChats(prev => prev.map(c => c.id === chat.id ? { ...c, archived } : c));
    else setGroupChats(prev => prev.map(c => c.id === chat.id ? { ...c, archived } : c));
  };

  const archiveChat = async (chat, archived) => {
    setMenuChat(null);
    setChatArchivedLocal(chat, archived); // optimistic
    try {
      if (chat.isDM) await directMessages.archiveConversation(chat.id, archived);
      else await groups.archiveChat(chat.id, archived);
    } catch {
      setChatArchivedLocal(chat, !archived); // revert
      toast.error(t('chat.list.toast.archiveError'));
    }
  };

  // ── Merged + filtered chat list ────────────────────────────────────────
  const allChats = useMemo(
    () => [...groupChats, ...privateChats].sort((a, b) => (b.ts || 0) - (a.ts || 0)),
    [groupChats, privateChats]
  );
  const byFilter = (c) => {
    if (filter === 'gruppen')   return !c.isDM && c.type !== 'club';
    if (filter === 'clubs')     return c.type === 'club';
    if (filter === 'freunde')   return !!c.isDM;
    if (filter === 'ungelesen') return (c.unread || 0) > 0;
    return true; // alle
  };
  const filteredChats = allChats.filter(byFilter);
  const visibleChats  = filteredChats.filter(c => !c.archived);
  const hiddenChats   = filteredChats.filter(c => c.archived);

  // When the visible list is empty but hidden chats exist, open the section
  // rather than making the user also discover a collapsed toggle to get back
  // to the conversations they just tidied away. Runs on the transition only,
  // so a deliberate collapse afterwards sticks.
  useEffect(() => {
    if (visibleChats.length === 0 && hiddenChats.length > 0) setShowHidden(true);
  }, [visibleChats.length, hiddenChats.length]);

  const searchQuery     = search.trim().toLowerCase();
  const filteredVisible = searchQuery
    ? visibleChats.filter(c => (c.name || '').toLowerCase().includes(searchQuery))
    : visibleChats;

  // Bubble badges = unread sums (a number next to a filter universally reads
  // as "new messages"); the Ungelesen bubble counts chats instead.
  const sumUnread    = (pred) => allChats.filter(c => !c.archived && pred(c)).reduce((s, c) => s + (c.unread || 0), 0);
  const groupsUnread = sumUnread(c => !c.isDM && c.type !== 'club');
  const clubsUnread  = sumUnread(c => c.type === 'club');
  const dmsUnread    = sumUnread(c => !!c.isDM);
  const unreadChats  = allChats.filter(c => !c.archived && (c.unread || 0) > 0).length;
  // Chats-Reiter zeigt nur einen orangen Punkt (kein Zähler), wenn IRGENDWO
  // etwas Ungelesenes liegt — reines "da ist was neu"-Signal (Tobi 2026-08-05).
  // Summe deckt sich mit dem Bottom-Nav-Chat-Badge (App.jsx unreadCount).
  const hasUnread    = (groupsUnread + clubsUnread + dmsUnread) > 0;

  // Events are managed on their own page (GroupDetail), not from this tab —
  // its links and edit route are for groups and clubs.
  const ownedEntities = groupChats.filter(c => c.isOwner && c.type !== 'event');

  const emptyStateForFilter = () => {
    // "Noch keine Chats" directly above three hidden ones is a contradiction —
    // say what is actually true and drop the CTA, since the fix is the
    // "Einblenden" button rendered right below rather than joining a group.
    if (hiddenChats.length > 0) {
      return { icon: '🙈', text: t('chat.list.empty.allHidden'), cta: null };
    }
    if (filter === 'gruppen')   return { icon: '💬', text: t('chat.list.empty.noGroupChats'), cta: t('chat.list.empty.joinGroupHint'), to: '/home' };
    if (filter === 'clubs')     return { icon: '🏆', text: t('chat.list.empty.noClubChats'), cta: t('chat.list.empty.discoverClubsHint'), to: '/home' };
    if (filter === 'freunde')   return { icon: '💬', text: t('chat.list.empty.noChats'), cta: t('chat.list.empty.toFriends'), to: '/explore?tab=friends' };
    if (filter === 'ungelesen') return { icon: '🎉', text: t('chat.list.empty.noUnread'), cta: null };
    return { icon: '💬', text: t('chat.list.empty.noChatsAll'), cta: t('chat.list.empty.joinGroupHint'), to: '/home' };
  };

  // ── Renderers ──────────────────────────────────────────────────────────
  // Type distinction via avatar RING instead of text badges (Tobi 2026-08-05
  // after local testing): coral ring = Gruppe, lila ring = Club, DMs plain.
  // Rows get a tighter two-line layout in return. Without a picture: the
  // club's, the members' faces or the type's symbol — one component for the
  // chat rows, the hidden rows and Verwalten (UI-Paket 30.11.2026); a direct
  // chat keeps the person's initial.
  const renderAvatar = (chat) => (
    <ChatAvatar
      name={chat.name}
      type={chat.type}
      image={chat.avatar}
      clubImage={chat.clubAvatar}
      members={chat.isDM ? undefined : faces[chat.id]}
      isDM={!!chat.isDM}
      ring
    />
  );

  const renderChatRow = (chat) => (
    <div key={`${chat.isDM ? 'dm' : 'g'}-${chat.id}`} className="chat-item" {...pressProps(chat)} onClick={guardedOpen(chat)}>
      <div className="chat-avatar-wrapper">
        {renderAvatar(chat)}
      </div>
      <div className="chat-info">
        <div className="chat-top-row">
          <span className="chat-name">{chat.name}</span>
          <span className="chat-time">{chat.time}</span>
        </div>
        <div className="chat-bottom-row">
          <p className="chat-last-message">
            {chat.lastSender && <span className="chat-last-sender">{chat.lastSender}: </span>}
            {chat.lastText}
          </p>
          {chat.unread > 0 && <span className="unread-badge">{chat.unread}</span>}
        </div>
      </div>
    </div>
  );

  const renderSkeletonRows = (n = 7) => (
    <div className="chat-list" aria-hidden="true">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="chat-item chat-item--skeleton">
          <div className="skeleton skeleton-avatar" />
          <div className="chat-info">
            <div className="skeleton skeleton-line" style={{ width: `${55 - (i % 3) * 10}%` }} />
            <div className="skeleton skeleton-line skeleton-line--sub" style={{ width: `${75 - (i % 4) * 8}%` }} />
          </div>
        </div>
      ))}
    </div>
  );

  const renderHiddenSection = () => hiddenChats.length > 0 && (
    <div className="hidden-chats">
      <button className="hidden-chats-toggle" onClick={() => setShowHidden(s => !s)}>
        <span>{t('chat.list.sections.hidden')} ({hiddenChats.length})</span>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
             className={showHidden ? 'chevron-up' : ''}>
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </button>
      {showHidden && (
        <div className="hidden-chats-content">
          {hiddenChats.map(chat => (
            <div key={`${chat.isDM ? 'dm' : 'g'}-${chat.id}`} className="chat-item chat-item--hidden">
              <div className="chat-item-main" onClick={() => openChat(chat)}>
                <div className="chat-avatar-wrapper">
                  {renderAvatar(chat)}
                </div>
                <div className="chat-info">
                  <div className="chat-top-row"><span className="chat-name">{chat.name}</span></div>
                  <div className="chat-bottom-row">
                    <p className="chat-last-message">
                      {chat.lastSender && <span className="chat-last-sender">{chat.lastSender}: </span>}
                      {chat.lastText}
                    </p>
                  </div>
                </div>
              </div>
              <button className="chat-unhide-btn" onClick={() => archiveChat(chat, false)}>
                {t('chat.list.unhide')}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div className="home-container chat-list-page">

      {/* ── Sticky header: 3 main tabs ─────────────────────────────── */}
      <div className="home-sticky-header">
        <div className="tabs-container chat-tabs-container">
          <button
            className={`tab ${activeTab === 'chats' ? 'active' : ''}`}
            onClick={() => setParams('chats', filter)}
          >
            {t('chat.list.mainTabs.chats')}
            {hasUnread && <span className="tab-dot" aria-hidden="true" />}
          </button>
          <button
            className={`tab ${activeTab === 'anfragen' ? 'active' : ''}`}
            onClick={() => setParams('anfragen')}
          >
            {t('chat.list.mainTabs.requests')}
            {deckAll.length > 0 && <span className="tab-dot" aria-hidden="true" />}
          </button>
          <button
            className={`tab ${activeTab === 'verwalten' ? 'active' : ''}`}
            onClick={() => setParams('verwalten')}
          >
            {t('chat.list.mainTabs.manage')}
          </button>
        </div>

        {/* Filter bubbles — Chats tab only */}
        {activeTab === 'chats' && (
          <div className="chat-filter-bubbles" role="tablist">
            {[
              { key: 'alle',      label: t('chat.list.filters.alle') },
              { key: 'gruppen',   label: t('chat.list.filters.gruppen'),   count: groupsUnread },
              { key: 'clubs',     label: t('chat.list.filters.clubs'),     count: clubsUnread },
              { key: 'freunde',   label: t('chat.list.filters.freunde'),   count: dmsUnread },
              { key: 'ungelesen', label: t('chat.list.filters.ungelesen'), count: unreadChats },
            ].map(b => (
              <button
                key={b.key}
                role="tab"
                aria-selected={filter === b.key}
                className={`chat-filter-bubble ${filter === b.key ? 'active' : ''}`}
                onClick={() => setParams('chats', b.key)}
              >
                {b.label}
                {b.count > 0 && <span className="chat-filter-bubble-count">{b.count > 99 ? '99+' : b.count}</span>}
              </button>
            ))}
          </div>
        )}

        {/* Anfragen segments (Ziel 4, Tina 16.11.2026) — the chat filters'
            look, the count of open cards of each kind. Shown while anything
            waits, and while a segment is picked so the way back stays. The
            tab itself keeps only its dot (Tobi 05.08.). */}
        {activeTab === 'anfragen' && !requestsLoading && (deckAll.length > 0 || requestKind !== 'alle') && (
          <div className="chat-filter-bubbles" role="tablist" aria-label={t('chat.list.requestsTab.segmentsAria')}>
            {[
              { key: 'alle',      label: t('chat.list.requestsTab.segmentAll') },
              { key: 'beitritte', label: t('chat.list.requestsTab.segmentJoins'),   count: joinCount },
              { key: 'freunde',   label: t('chat.list.requestsTab.segmentFriends'), count: friendCount },
            ].map(b => (
              <button
                key={b.key}
                role="tab"
                aria-selected={requestKind === b.key}
                className={`chat-filter-bubble ${requestKind === b.key ? 'active' : ''}`}
                onClick={() => setParams('anfragen', b.key)}
              >
                {b.label}
                {b.count > 0 && <span className="chat-filter-bubble-count">{b.count > 99 ? '99+' : b.count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ── Scrollable content ──────────────────────────────────────── */}
      <div className="home-content">

        {/* ════════ CHATS ════════ */}
        {activeTab === 'chats' && (
          <>
            {!loading && visibleChats.length > 0 && (
              <div className="chat-search-wrap">
                <input
                  type="text"
                  className="chat-search-input"
                  placeholder={t('chat.list.searchPlaceholder')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label={t('chat.list.searchPlaceholder')}
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck="false"
                />
                {search && (
                  <button className="chat-search-clear" onClick={() => setSearch('')} aria-label={t('chat.list.searchClear')}>×</button>
                )}
              </div>
            )}

            {/* renderHiddenSection sits OUTSIDE the empty/non-empty branch
                (audit 2026-09-15, finding 19). It used to live in the else,
                so hiding the last visible chat of a filter took the whole
                "Ausgeblendete Chats" section with it — and with it the only
                "Einblenden" button in the app. Archiving is a one-tap
                long-press with no confirmation, so that state was easy to
                reach and impossible to leave from this screen. */}
            {loading ? renderSkeletonRows() : (
              <>
                {visibleChats.length === 0 ? (
                  (() => {
                    const es = emptyStateForFilter();
                    return (
                      <div className="empty-state">
                        <div className="empty-icon">{es.icon}</div>
                        <p>{es.text}</p>
                        {es.cta && (
                          <button className="empty-hint" onClick={() => navigate(es.to)}>{es.cta}</button>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <>
                    {searchQuery && filteredVisible.length === 0 && (
                      <p className="chat-search-empty">{t('chat.list.noResults')}</p>
                    )}
                    <div className="chat-list">
                      {filteredVisible.map(renderChatRow)}
                    </div>
                  </>
                )}
                {renderHiddenSection()}
              </>
            )}
          </>
        )}

        {/* ════════ ANFRAGEN ════════ */}
        {activeTab === 'anfragen' && (
          <div className="requests-tab">
            {requestsLoading ? (
              <div className="requests-tab-skeleton">
                <div className="skeleton skeleton-card" />
              </div>
            ) : current ? (
              <>
                {/* Progress: session done vs. remaining — the "one more swipe"
                    loop Tina asked for. */}
                <div className="requests-progress">
                  {/* "X offen" removed (Tobi 2026-08-05) — the tab already
                      carries the orange dot; keep only the session streak. */}
                  {sessionDone > 0 && (
                    <span className="requests-progress-done">🔥 {sessionDone}</span>
                  )}
                </div>
                <div className="requests-progress-bar">
                  <div
                    className="requests-progress-fill"
                    style={{ width: `${(sessionDone / (sessionDone + deckAll.length)) * 100}%` }}
                  />
                </div>

                {/* WHICH group/event/club a request is for — or that it is a
                    friend request — now sits in the card's own band, so it
                    moves with the swipe (RequestCard, Ziel 4, 16.11.2026);
                    the line above the card stood still. */}
                <div
                  className="request-card-wrapper"
                  onPointerDown={onCardDown}
                  onPointerMove={onCardMove}
                  onPointerUp={onCardEnd}
                  onPointerCancel={resetDrag}
                  style={{
                    touchAction: 'pan-y',
                    transform: dragX ? `translateX(${dragX}px) rotate(${dragX * 0.03}deg)` : undefined,
                    transition: dragStartX.current == null ? 'transform 0.25s cubic-bezier(.25,.8,.25,1)' : 'none',
                  }}
                >
                  {/* What the swipe does, in words under the ✓ / ✕ — per type
                      (Ziel 4): „Aufnehmen“ into a group, „Befreunden“ a person. */}
                  <div className={`swipe-indicator swipe-accept${dragX > 40 ? ' visible' : ''}`}>
                    <span>✓</span>
                    <span className="swipe-indicator-label">
                      {isFriend(current) ? t('chat.list.requestsTab.swipeBefriend') : t('chat.list.requestsTab.swipeAdmit')}
                    </span>
                  </div>
                  <div className={`swipe-indicator swipe-decline${dragX < -40 ? ' visible' : ''}`}>
                    <span>✕</span>
                    <span className="swipe-indicator-label">{t('chat.list.requestsModal.decline')}</span>
                  </div>
                  <RequestCard request={current} groupFaces={current.group_id ? faces[current.group_id] : undefined} />
                  {nextReq && (
                    <div className="next-card-preview">
                      {nextReq.user_avatar
                        ? <img src={thumbUrl(nextReq.user_avatar)} alt="" loading="lazy" decoding="async" />
                        : <div className="next-card-preview-ph">{(nextReq.user_name || '?')[0].toUpperCase()}</div>}
                    </div>
                  )}
                </div>

                {/* Icon-only buttons: the name says whom and what for. */}
                <div className="requests-actions" style={{ padding: '20px 0 0' }}>
                  <button
                    className="action-btn decline"
                    onClick={deckDecline}
                    disabled={processing}
                    aria-label={isFriend(current)
                      ? t('chat.list.requestsModal.declineFriendAria', { name: current.user_name })
                      : t('chat.list.requestsModal.declineJoinAria', { name: current.user_name, group: current.group_name })}
                  >
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M18 6L6 18M6 6l12 12"/>
                    </svg>
                  </button>
                  {/* Überspringen (Tina, 07.11.2026) — only when there IS a next
                      card; deciding later must not cost the asker anything.
                      Pro only since 17.11.2026: a free account's tap opens the
                      Pro offer. In the iOS app without a purchase path there is
                      nothing to offer (Apple 3.1.1) — like the roster's Pro
                      lock there, the button is simply not shown. */}
                  {deck.length > 1 && (canSkip || proUpsellAllowed()) && (
                    <button className="action-btn skip" onClick={deckSkip} disabled={processing} aria-label={t('chat.list.requestsModal.skip')}>
                      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M5 17l5-5-5-5M13 17l5-5-5-5"/>
                      </svg>
                    </button>
                  )}
                  <button
                    className="action-btn accept"
                    onClick={deckAccept}
                    disabled={processing}
                    aria-label={isFriend(current)
                      ? t('chat.list.requestsModal.acceptFriendAria', { name: current.user_name })
                      : t('chat.list.requestsModal.acceptJoinAria', { name: current.user_name, group: current.group_name })}
                  >
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                      <polyline points="20,6 9,17 4,12"/>
                    </svg>
                  </button>
                </div>
              </>
            ) : deckAll.length > 0 ? (
              // This segment is done, the other kind still waits.
              <div className="empty-state">
                <div className="empty-icon" aria-hidden="true">{requestKind === 'freunde' ? '👋' : '🔒'}</div>
                <p>{requestKind === 'freunde'
                  ? t('chat.list.requestsTab.segmentEmptyFriends')
                  : t('chat.list.requestsTab.segmentEmptyJoins')}</p>
                <button className="empty-hint" onClick={() => setParams('anfragen')}>
                  {t('chat.list.requestsTab.segmentShowAll', { count: deckAll.length })}
                </button>
              </div>
            ) : sessionDone > 0 ? (
              // Celebration — every request of the session handled.
              <div className="empty-state requests-celebration">
                <div className="requests-celebration-burst" aria-hidden="true">
                  {['🎉', '✨', '🎊', '💪', '⭐'].map((e, i) => (
                    <span key={i} className="requests-celebration-emoji" style={{ animationDelay: `${i * 0.12}s` }}>{e}</span>
                  ))}
                </div>
                <div className="empty-icon">🏁</div>
                <p className="requests-celebration-title">{t('chat.list.requestsTab.doneTitle')}</p>
                <p className="requests-celebration-sub">{t('chat.list.requestsTab.doneText', { count: sessionDone })}</p>
              </div>
            ) : (
              <div className="empty-state">
                <div className="empty-icon">📭</div>
                <p>{t('chat.list.requestsTab.emptyTitle')}</p>
                <p className="requests-empty-sub">{t('chat.list.requestsTab.emptyText')}</p>
              </div>
            )}
          </div>
        )}

        {/* ════════ VERWALTEN ════════ */}
        {activeTab === 'verwalten' && (
          loading ? renderSkeletonRows(4) : ownedEntities.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">🛠️</div>
              <p>{t('chat.list.manage.empty')}</p>
              <button className="empty-hint" onClick={() => navigate('/create-group')}>
                {t('chat.list.manage.emptyCta')}
              </button>
            </div>
          ) : (
            <div className="chat-list">
              {ownedEntities.map(chat => (
                <div
                  key={chat.id}
                  className="chat-item chat-item--manage"
                  onClick={() => navigate(chat.type === 'club' ? `/club/${chat.id}` : `/group/${chat.id}`)}
                >
                  <div className="chat-avatar-wrapper">
                    {renderAvatar(chat)}
                  </div>
                  <div className="chat-info">
                    <div className="chat-top-row">
                      <span className="chat-name">{chat.name}</span>
                    </div>
                    <div className="chat-manage-meta">
                      <span className="chat-manage-members">
                        {t('chat.list.manage.membersFmt', { count: chat.members })}{chat.maxMembers ? ` / ${chat.maxMembers}` : ''}
                      </span>
                    </div>
                  </div>
                  <div className="chat-manage-actions">
                    {/* Anfragen-Shortcut hier entfernt (Tobi 2026-08-05):
                        dafür gibt es den eigenen Anfragen-Reiter. */}
                    {/* A button that looks like one, with a pencil — it was bare
                        text without any sign that it does something (test
                        video 30.11.2026). The row itself opens the page. */}
                    <button
                      className="chat-owner-btn chat-owner-btn--manage"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(chat.type === 'club' ? `/club/${chat.id}/edit` : `/group/${chat.id}/edit`);
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 20h9" />
                        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
                      </svg>
                      {t('chat.list.manage.edit')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

      </div>

      {/* ── Long-press action sheet (hide chat) ─────────────────────── */}
      {menuChat && (
        <div className="chat-menu-overlay" onClick={() => setMenuChat(null)}>
          <div className="chat-menu-sheet" onClick={e => e.stopPropagation()}>
            <p className="chat-menu-title">{menuChat.chat.name}</p>
            <button className="chat-menu-action" onClick={() => archiveChat(menuChat.chat, true)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 8v13H3V8M1 3h22v5H1zM10 12h4" />
              </svg>
              {t('chat.list.hide')}
            </button>
            <button className="chat-menu-cancel" onClick={() => setMenuChat(null)}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default ChatList;
