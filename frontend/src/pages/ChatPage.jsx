import { useState, useEffect, useContext, useRef, useCallback, Fragment } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { groups, messages, upload } from '../utils/api';
import { AuthContext } from '../context/AuthContext';
import { SocketContext } from '../context/SocketContext';
import { useToast } from '../context/ToastContext';
import { dayKey, daySeparatorLabel } from '../utils/chatDate';
import { ReportModal } from '../components/ReportModal';
import { ChatComposer } from '../components/ChatComposer';
import { VoiceMessage } from '../components/VoiceMessage';
import { ImageMessage } from '../components/ImageMessage';
import { PhotoLightbox } from '../components/PhotoLightbox';
import { MessageQuote } from '../components/MessageQuote';
import { MessageReactions } from '../components/MessageReactions';
import { ReactionPicker } from '../components/ReactionPicker';
import { myReaction, applyReactionLocally } from '../utils/reactions';
import { mediaUrl, repinIfNearBottom, tailIdOf } from '../utils/chatMedia';
import { bindRoomToVisibility, isPageHidden } from '../utils/roomPresence';
import { MessageTicks, tickState } from '../components/MessageTicks';
import { serverErrorMessage } from '../utils/apiError';
import { downscaleImageFile, thumbUrl } from '../utils/images';
import { useChatViewport } from '../hooks/useChatViewport';
import useSwipeBack from '../hooks/useSwipeBack';
import { dropVanished, quoteIdOf } from '../utils/chatMerge';
import { PollMessage } from '../components/PollMessage';
import { PollComposerSheet } from '../components/PollComposerSheet';
import { PollVotersSheet } from '../components/PollVotersSheet';
import { usePollVotes } from '../hooks/usePollVotes';
import { isRenderablePoll, mergePoll } from '../utils/polls';
import { linkifyText } from '../utils/linkify';
import { copyText } from '../utils/clipboard';
import ReconnectBanner from '../components/ReconnectBanner';
import { ChatAvatar } from '../components/ChatAvatar';
import { needsGroupFaces, useGroupFaces } from '../utils/groupPreviews';
import '../styles/chat.css';

// The sender's profile picture beside a received group message, like
// WhatsApp's group chats (Tina 08.10.2026); a tap opens a small profile sheet
// over the chat. It sits inside the bubble (absolutely placed to its left, see
// chat.css), so a long-press on it opens the message sheet like the bubble
// does — the click itself must not also reach the bubble.
function SenderAvatar({ msg, label, onOpen }) {
  const picture = msg.avatar_url
    ? <img src={thumbUrl(msg.avatar_url)} alt="" loading="lazy" decoding="async" />
    : <span aria-hidden="true">{(msg.user_name || '?').trim().charAt(0).toUpperCase() || '?'}</span>;
  if (!msg.user_id) return <span className="message-avatar message-avatar--static">{picture}</span>;
  return (
    <button
      type="button"
      className="message-avatar"
      aria-label={label}
      onClick={(e) => { e.stopPropagation(); onOpen(msg.user_id); }}
    >
      {picture}
    </button>
  );
}

export const ChatPage = () => {
  const { groupId } = useParams();
  const navigate = useNavigate();
  const routerLocation = useLocation();
  const [group, setGroup] = useState(null);
  const [messageList, setMessageList] = useState([]);
  const safeSetMessageList = (val) => setMessageList(Array.isArray(val) ? val : []);
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [canSendMessages, setCanSendMessages] = useState(true);
  const [permissionMessage, setPermissionMessage] = useState('');
  // Per-group push mute (chat-header bell). Seeded from the group payload.
  const [muted, setMuted] = useState(false);
  const [muteBusy, setMuteBusy] = useState(false);
  // Long-press (or right-click) on a message opens its action sheet. Reporting
  // a chat message was impossible in the app until 2026-09-15: ReportModal was
  // only ever opened from a profile, a group or a club, so `type="message"`
  // was unreachable product surface — even though the DB constraint, the
  // backend validation and the admin queue all supported it. Harassment
  // happens in chat, not on profiles, so this was the report that mattered
  // most and the one nobody could file.
  const [actionMsg, setActionMsg] = useState(null);
  // The sender whose picture was tapped. A sheet over the chat, not a route
  // change: leaving the chat would drop every page loaded with "Ältere laden"
  // and the scroll position.
  const [peekSender, setPeekSender] = useState(null);
  const [reportMsg, setReportMsg] = useState(null);
  const [replyTo, setReplyTo] = useState(null);
  const [lightbox, setLightbox] = useState(null);
  const longPressTimer = useRef(null);

  // Long-press opens the sheet; a real press-and-hold, not a tap. Cancelled on
  // move/end so scrolling the chat never triggers it.
  const pressHandlers = (msg) => ({
    onContextMenu: (e) => { e.preventDefault(); setActionMsg(msg); },
    onPointerDown: () => {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = setTimeout(() => setActionMsg(msg), 500);
    },
    onPointerUp:    () => clearTimeout(longPressTimer.current),
    onPointerLeave: () => clearTimeout(longPressTimer.current),
    onPointerMove:  () => clearTimeout(longPressTimer.current),
  });

  // Upload first, then send the row that points at it. Two steps rather than a
  // multipart message endpoint: the upload is the slow, retryable part, and a
  // failure there must not look like a failed message.
  const handleSendVoice = async ({ blob, mimeType, durationMs }) => {
    if (!canSendMessages) return;
    try {
      const res = await upload.voice(blob, durationMs, mimeType);
      await handleSendMessage(null, { url: res.data.url, durationMs: res.data.duration_ms ?? durationMs });
    } catch (err) {
      toast.error(serverErrorMessage(err, t, 'chat.voice.uploadFailed'));
    }
  };

  // Scroll to the quoted original and flash it. Best-effort by design: if the
  // message is older than the loaded page it simply is not in the DOM, and
  // silently doing nothing beats either jumping somewhere arbitrary or firing
  // a fetch the user never asked for.
  const jumpToMessage = (id) => {
    const el = document.getElementById(`msg-${id}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('message--flash');
    setTimeout(() => el.classList.remove('message--flash'), 1200);
  };

  // Shrink client-side first (utils/images), then upload, then send the row
  // that points at it. The upload route is where Sightengine runs, so a photo
  // is moderated BEFORE it can ever reach the chat — unlike a voice note,
  // which can only be moderated reactively.
  const handleSendPhoto = async (file) => {
    try {
      const res = await upload.image(await downscaleImageFile(file));
      await handleSendMessage(null, null, { url: res.data.url });
    } catch (err) {
      toast.error(serverErrorMessage(err, t, 'chat.photo.uploadFailed'));
    }
  };

  const openMessageInfo = async (msg) => {
    setActionMsg(null);
    setInfoMsg(msg);
    setInfo({ loading: true });
    try {
      const res = await messages.getReceipts(msg.id);
      setInfo(res.data);
    } catch (err) {
      setInfo(null);
      setInfoMsg(null);
      toast.error(serverErrorMessage(err, t, 'chat.receipts.loadError'));
    }
  };

  const handleDeleteMessage = async (msg) => {
    if (!window.confirm(t('chat.page.message.confirmDelete'))) return;
    setActionMsg(null);
    try {
      await messages.delete(msg.id);
      // The socket event removes it for everyone else; do it locally too so
      // the sender does not wait on a round trip they triggered.
      setMessageList(prev => prev.filter(m => m.id !== msg.id));
    } catch (err) {
      toast.error(err?.response?.data?.error || t('chat.page.message.deleteError'));
    }
  };

  // Set / move / clear my emoji reaction. Optimistic: the chip has to move on
  // the same tap, or on a phone with a slow connection it reads as a dead
  // button and people tap again — which, with one-reaction-per-person, would
  // toggle it right back off.
  //
  // Rollback on failure restores the exact previous array rather than
  // re-deriving it, because between the tap and the error somebody else's
  // reaction may have arrived over the socket, and recomputing would silently
  // drop it.
  const handleReact = async (msg, emoji) => {
    setActionMsg(null);
    const before = msg.reactions ?? [];
    setMessageList(prev => prev.map(m => m.id === msg.id
      ? { ...m, reactions: applyReactionLocally(m.reactions, user?.id, emoji) }
      : m));
    try {
      const res = await messages.react(msg.id, emoji);
      // The server summary is authoritative — it also carries reactions that
      // landed while this request was in flight.
      setMessageList(prev => prev.map(m => m.id === msg.id
        ? { ...m, reactions: res.data?.reactions ?? [] }
        : m));
    } catch (err) {
      setMessageList(prev => prev.map(m => m.id === msg.id ? { ...m, reactions: before } : m));
      toast.error(err?.response?.data?.error || t('chat.reactions.error'));
    }
  };

  const { user } = useContext(AuthContext);
  const { socket, isConnected } = useContext(SocketContext);
  const toast = useToast();
  const { t, i18n } = useTranslation();
  const dateLocale = (i18n.resolvedLanguage || i18n.language || 'de').startsWith('en') ? 'en-US' : (i18n.resolvedLanguage || i18n.language || 'de').startsWith('it') ? 'it-IT' : ((i18n.resolvedLanguage || i18n.language || 'de').startsWith('fr') ? 'fr-FR' : (i18n.resolvedLanguage || i18n.language || 'de').startsWith('es') ? 'es-ES' : 'de-DE');
  // Chat polls (B1): optimistic voting, merged by version — hooks/usePollVotes.
  // The returned object is stable, so it can sit in effect deps.
  const pollVotes = usePollVotes({
    setMessageList,
    onError: (err) => toast.error(serverErrorMessage(err, t, 'chat.poll.voteError')),
  });
  const [pollSheetOpen, setPollSheetOpen] = useState(false);
  // „Stimmen ansehen“ (Tobi 30.11.2026): the id of the own poll whose voters
  // sheet is open — only ever set from the creator's own bubble.
  const [votersFor, setVotersFor] = useState(null);
  // The /chat/:groupId route is not keyed — ChatPage is REUSED when an in-app
  // navigation (an iOS push banner tap) switches chats. Per-chat UI must not
  // come along: an open poll draft would otherwise be sent into the NEW group,
  // a reply quote or an action sheet would point at the old chat's message.
  useEffect(() => {
    setPollSheetOpen(false);
    setVotersFor(null);
    setReplyTo(null);
    setActionMsg(null);
  }, [groupId]);
  const messagesEndRef = useRef(null);
  const chatPageRef = useRef(null);
  // active only once the real chat surface (which carries the ref) is mounted —
  // during loading/not-found the ref is null and the hook must wait.
  useChatViewport(chatPageRef, !loading && !!group);
  // Back / swipe-right → the chat list on the RIGHT tab (WhatsApp-style). Was
  // navigate(-1), which landed on whatever was in history (usually the Gruppen
  // tab) even when leaving a club chat. Navigate explicitly by type instead.
  // Only a chat opened with { from } in the router state goes back there —
  // „Zum Chat“ in the profile's „Demnächst dabei“ (Tina 16.11.2026); push taps
  // and the chat list hand over nothing. An in-app path only: one slash, not
  // „//host“ or „/\host“, which the browser reads as another site.
  const backTo = typeof routerLocation.state?.from === 'string' && /^\/(?![/\\])/.test(routerLocation.state.from)
    ? routerLocation.state.from
    : null;
  // Back to { from } is a step BACK (review 16.11.2026): the entry before this
  // one is where it came from — a push there left profile → chat → profile
  // on the stack, and the hardware back button opened the chat again. Without
  // in-app history (a reload, a fresh tab) it replaces this entry instead —
  // the ShareMoments pattern.
  const goBackToList = () => {
    if (backTo && (window.history.state?.idx ?? 0) > 0) navigate(-1);
    else if (backTo) navigate(backTo, { replace: true });
    else navigate(group?.type === 'club' ? '/chats?filter=clubs' : '/chats');
  };
  useSwipeBack(chatPageRef, goBackToList, !loading && !!group);

  // The header's members' faces when the chat has no picture of its own or
  // of its club (UI-Paket 30.11.2026): the chat list's shared answer, or —
  // opened straight from a push — this one group's, asked once (?ids=).
  const headerNeedsFaces = !!group && needsGroupFaces({
    type: group.type, image: group.image_url, clubImage: group.parent_club_image,
  });
  const headerFaces = useGroupFaces(headerNeedsFaces ? [groupId] : [], { narrow: true })[groupId];

  // Composer auto-grow moved into components/ChatComposer.jsx along with the
  // input itself, so the group chat and DMs cannot drift apart again.
  // Banner only appears after 3s of sustained disconnection — avoids
  // scary flashes during routine network blips that socket.io recovers from.
  const [showReconnectBanner, setShowReconnectBanner] = useState(false);
  useEffect(() => {
    if (isConnected) { setShowReconnectBanner(false); return; }
    const t = setTimeout(() => setShowReconnectBanner(true), 3000);
    return () => clearTimeout(t);
  }, [isConnected]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  // Late-loading photos re-pin a reader who is at the bottom — see chatMedia.
  const messagesContainerRef = useRef(null);
  const handleMediaLoad = () => repinIfNearBottom(messagesContainerRef.current);

  // Set before a "load earlier" prepend so the [messageList] auto-scroll effect
  // skips once — otherwise loading older messages instantly yanks the user back
  // to the newest message and the history can never be read.
  const skipAutoScrollRef = useRef(false);

  useEffect(() => {
    let cancelled = false;

    const fetchGroup = async () => {
      try {
        const response = await groups.getById(groupId);
        if (cancelled) return;
        setGroup(response.data);
        setMuted(!!response.data.is_muted);
        if (response.data.type === 'club' && response.data.chat_only_owner && Number(response.data.owner_id) !== Number(user?.id)) {
          setCanSendMessages(false);
          setPermissionMessage(t('chat.page.permissionOwnerOnly'));
        }
      } catch (error) {
        if (cancelled) return;
        toast.error(t('chat.page.toast.loadGroupError'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    const fetchMessages = async () => {
      try {
        const response = await messages.get(groupId);
        if (cancelled) return;
        const data = response.data;
        const msgs = Array.isArray(data) ? data : (data?.messages ?? []);
        // Two timestamps, not a flag per bubble - see MessageTicks.tickState.
        if (data?.receipts) setReceipts(data.receipts);
        safeSetMessageList(msgs);
        setHasMore(Array.isArray(data) ? false : (data?.has_more ?? false));
      } catch (error) {
        if (cancelled) return;
        toast.error(t('chat.page.toast.loadMessagesError'));
      }
    };

    fetchGroup();
    fetchMessages();

    return () => {
      cancelled = true;
      // Stamp read on the way out: messages that arrived WHILE the chat was
      // open came after the GET's read marker and would otherwise linger as
      // phantom unreads on the nav badge / chat list. The resync event fires
      // AFTER the request settles so the nav badge refetch reads the new
      // marker (success or not — on failure the refetch is still the truth).
      messages.markRead(groupId)
        .catch(() => {})
        .finally(() => window.dispatchEvent(new Event('jamie:unread-resync')));
    };
  }, [groupId]);

  // Catch-up fetch: pull the latest page and merge anything we don't have yet.
  // Runs after a socket reconnect and when the app returns to the foreground —
  // messages sent while the phone was in the pocket otherwise never appear
  // (receive_message only delivers live events; Lea, 2026-07-30). The GET also
  // re-stamps the read marker, keeping the unread badge honest.
  const catchUpMessages = useCallback(async () => {
    try {
      const response = await messages.get(groupId);
      const data = response.data;
      const msgs = Array.isArray(data) ? data : (data?.messages ?? []);
      // Refresh the watermarks even when no NEW message arrived - a read
      // receipt is exactly the case where the list is unchanged but the ticks
      // must move.
      if (data?.receipts) setReceipts(data.receipts);
      if (!msgs.length) return;
      // A poll with a vote in flight takes the fresh summary via the hook (it
      // stashes it and applies it after the flight, if newer).
      msgs.forEach((s) => { if (s?.poll && pollVotes.isBusy(s.id)) pollVotes.receive(s.id, s.poll); });
      setMessageList(current => {
        if (!current.length) return msgs;
        // Deleted while this page was hidden (out of the room, so the live
        // message_deleted never came): drop them first — utils/chatMerge.js.
        const prev = dropVanished(current, msgs);
        const known = new Set(prev.map(m => m.id));
        const fresh = msgs.filter(m => !known.has(m.id));
        // Patch reactions onto rows we ALREADY hold before deciding there is
        // nothing to do. This merge only ever APPENDED unknown ids and
        // returned early otherwise — which is precisely why a reconnect could
        // not heal a stale `reply_to` (see handleMessageDeleted). Reactions
        // change on messages that are already on screen, by definition, so
        // without this every reaction added while the phone was in a pocket
        // stayed invisible until the page was left and reopened.
        const byId = new Map(msgs.map(m => [m.id, m]));
        const patched = prev.map(m => {
          const s = byId.get(m.id);
          if (!s) return m;
          let next = m;
          if (JSON.stringify(s.reactions ?? []) !== JSON.stringify(m.reactions ?? [])) {
            next = { ...next, reactions: s.reactions ?? [] };
          }
          // The server clears the quote of a reply whose original was deleted
          // (getMessages joins only live originals) — adopt that as well.
          if (quoteIdOf(s) !== quoteIdOf(m)) next = { ...next, reply_to: s.reply_to ?? null };
          // Poll counts that moved while we were away, merged by version. A
          // server row WITHOUT `poll` (its side query failed) never wipes the
          // one on screen; a poll with a vote in flight is the hook's business.
          if (s.poll && !pollVotes.isBusy(m.id)) {
            const merged = mergePoll(m.poll, s.poll);
            if (merged !== m.poll) next = { ...next, poll: merged };
          }
          return next;
        });
        if (!fresh.length) return patched;
        // No overlap → the gap exceeds the fetched window; the fetched page IS
        // the current tail. Replace (keeping any still-pending own bubble)
        // instead of appending across a hole in the history.
        const overlap = msgs.some(m => known.has(m.id));
        return overlap ? [...patched, ...fresh] : [...msgs, ...patched.filter(m => m._pending)];
      });
      // More than a page arrived while the chat was away: the no-overlap
      // branch above REPLACED the list with the newest page, so the rows in
      // between are only reachable via "Ältere laden" — offer it again (a
      // chat opened with ≤ 50 messages had hidden it for good). Only ever
      // switches it on; a superfluous tap loads nothing and hides it again.
      if (!Array.isArray(data) && data?.has_more) setHasMore(true);
    } catch { /* next reconnect/visibility tick retries */ }
  }, [groupId, pollVotes]);

  useEffect(() => {
    if (!socket) return;

    // Not while the app is in the background — see bindRoomToVisibility.
    if (!isPageHidden()) socket.emit('join_room', groupId);

    const handleReceiveMessage = (data) => {
      // Dedup by id: the server broadcast is authoritative, but a catch-up
      // refetch may already hold this row (and our own messages arrive via the
      // 201, never here — the server excludes the sender).
      setMessageList((prev) =>
        (data?.id != null && prev.some(m => m.id === data.id)) ? prev : [...prev, data]
      );
    };

    // Every reconnect is a NEW server-side connection whose room memberships
    // are gone — without re-joining, the chat looks connected but silently
    // receives nothing ever again (the root of Lea's "aktualisiert sich
    // nicht"). Re-join first, then back-fill what was missed while offline.
    const handleReconnect = () => {
      if (!isPageHidden()) socket.emit('join_room', groupId);
      catchUpMessages();
    };

    // Owner removed us from this group/club → server already evicted our socket
    // from the room; leave the chat UI so we don't sit on a dead screen.
    const handleRemoved = (data) => {
      if (String(data?.groupId) !== String(groupId)) return;
      toast.info(t('chat.page.removed'));
      navigate('/chats');
    };

    // A moderator (or the author) removed a message — drop it live instead of
    // leaving it on screen until the next reload.
    const handleMessageDeleted = (data) => {
      const id = data?.id;
      if (id == null) return;
      setMessageList(prev => prev
        .filter(m => m.id !== id)
        // Dropping the bubble is not enough: every reply that quoted it still
        // carries up to 160 characters of the removed text in its own
        // `reply_to`, and renders them in the quote bar. An admin takedown
        // otherwise left the harassing message on screen, inside each reply,
        // for everyone with the chat open. catchUpMessages cannot heal it
        // either — it only APPENDS rows it does not already know, never
        // rewrites one, so a reconnect or foreground return changes nothing.
        // getMessages already nulls these server-side (the reply LEFT JOIN is
        // gated on is_deleted = FALSE); this is the live path catching up.
        .map(m => (m.reply_to && String(m.reply_to.id) === String(id)
          ? { ...m, reply_to: null }
          : m)));
    };
    // Someone reacted (or took their reaction back). The payload is the FULL
    // summary for that message, not a delta — so a dropped event costs one
    // stale render until the next catch-up, never a permanently wrong count.
    const handleReaction = (data) => {
      const messageId = data?.messageId;
      if (messageId == null) return;
      setMessageList(prev => prev.map(m =>
        String(m.id) === String(messageId) ? { ...m, reactions: data.reactions ?? [] } : m));
    };
    // Someone voted, or the poll was closed (B1): the FULL summary — the room
    // copy without anyone's selection, our own devices' copy with ours —
    // merged by version, so a late event never rolls the bubble back.
    const handlePollUpdate = (data) => {
      const id = Number(data?.messageId);
      if (!Number.isInteger(id) || String(data?.groupId) !== String(groupId)) return;
      if (!data?.poll || typeof data.poll !== 'object') return;
      pollVotes.receive(id, data.poll);
    };

    socket.on('message_reaction', handleReaction);
    socket.on('poll_update', handlePollUpdate);
    socket.on('message_deleted', handleMessageDeleted);
    socket.on('receive_message', handleReceiveMessage);
    socket.on('connect', handleReconnect);
    socket.on('removed_from_group', handleRemoved);

    return () => {
      socket.emit('leave_room', groupId);
      socket.off('message_reaction', handleReaction);
      socket.off('poll_update', handlePollUpdate);
      socket.off('message_deleted', handleMessageDeleted);
    socket.off('receive_message', handleReceiveMessage);
      socket.off('connect', handleReconnect);
      socket.off('removed_from_group', handleRemoved);
    };
  }, [socket, groupId, catchUpMessages, pollVotes]);

  // Foreground return with the socket still (apparently) alive: the WebView
  // may have been frozen with events dropped before the client notices the
  // dead connection — refetch immediately instead of waiting for ping timeout.
  // And background → leave the room, so this member's push is not suppressed
  // as "reading it live" while the app is not even on screen (roomPresence).
  useEffect(() => bindRoomToVisibility({
    join: () => socket?.emit('join_room', groupId),
    leave: () => socket?.emit('leave_room', groupId),
    onReturn: catchUpMessages,
  }), [catchUpMessages, socket, groupId]);

  // The FIRST scroll of each chat jumps without animation, and only once the
  // chat surface is mounted. When GET /messages answered before GET
  // /groups/:id, this effect used to run behind the loading screen
  // (messagesEndRef still null) and never again — the chat opened at the
  // OLDEST of its 50 rows and the newest photo sat unseen below. The instant
  // jump also keeps a fast photo from loading mid-animation (more than 400 px
  // from the end), where its re-pin would skip it.
  //
  // After that, scroll only when the LAST message changed — a new one, the
  // temp → real swap of our own. Every vote, reaction or catch-up patch on a
  // message further up used to scroll too, yanking a reader who had scrolled
  // up (B1: polls change constantly); those now only re-pin someone already
  // sitting at the very bottom.
  const initialScrollDoneRef = useRef(false);
  const lastTailRef = useRef(null);
  useEffect(() => { initialScrollDoneRef.current = false; lastTailRef.current = null; }, [groupId]);

  useEffect(() => {
    if (loading) return;
    const tail = tailIdOf(messageList);
    const tailChanged = tail !== lastTailRef.current;
    lastTailRef.current = tail;
    if (skipAutoScrollRef.current) { skipAutoScrollRef.current = false; return; }
    if (!initialScrollDoneRef.current) {
      if (!messageList.length) return;
      initialScrollDoneRef.current = true;
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
      return;
    }
    if (tailChanged) scrollToBottom();
    else repinIfNearBottom(messagesContainerRef.current, 80);
  }, [messageList, loading]);

  const loadEarlier = async () => {
    if (!hasMore || loadingMore || messageList.length === 0) return;
    setLoadingMore(true);
    try {
      const oldestId = messageList[0].id;
      const response = await messages.get(groupId, { before: oldestId });
      const data = response.data;
      const older = Array.isArray(data) ? data : (data?.messages ?? []);
      skipAutoScrollRef.current = true; // prepend shouldn't trigger scroll-to-bottom
      setMessageList(prev => [...older, ...prev]);
      setHasMore(Array.isArray(data) ? false : (data?.has_more ?? false));
    } catch (error) {
      toast.error(t('chat.page.toast.loadEarlierError'));
    } finally {
      setLoadingMore(false);
    }
  };

  // Group receipt watermarks: "everything up to here has been delivered to /
  // read by EVERY other member". MIN over members, like WhatsApp's group ticks —
  // so ✓✓ blue means the last person has read it, not the first.
  const [receipts, setReceipts] = useState({ delivered_through: null, read_through: null });
  // „Nachrichteninfo" sheet: null = closed, otherwise { loading } or the
  // resolved { read, delivered, opted_out }. Loaded on demand — the watermarks
  // above answer the bubble tick, this answers "who exactly", and nobody needs
  // the second question until they ask it.
  const [infoMsg, setInfoMsg] = useState(null);
  const [info, setInfo] = useState(null);

  const isSendingRef = useRef(false);

  // One send path for text and voice. `voice` is { url, durationMs } when the
  // composer finished a recording; the row then carries the URL as its content
  // and message_type='voice', which is what the bubble switches on.
  const handleSendMessage = async (e, voice = null, photo = null) => {
    e?.preventDefault?.();
    const media = voice || photo;
    const sentContent = media ? media.url : content.trim();
    // The in-flight guard is for TEXT only: it stops a double tap from posting
    // the typed text twice. A photo or voice note arrives here once, after its
    // upload finished, with a URL of its own — guarding it too meant a photo
    // whose upload completed while another send was still in flight was
    // uploaded and then silently thrown away: no bubble, no error, nobody saw it.
    if (!sentContent || !canSendMessages || (!media && isSendingRef.current)) return;

    // Optimistic send (mirrors DirectMessagePage): render the SENDER's own
    // bubble immediately, but broadcast to the rest of the room only AFTER the
    // HTTP persist succeeds. The `send_message` socket handler re-checks
    // membership + chat_only_owner but runs NO text moderation (that lives on
    // the HTTP path — messageController.checkTextSafety), so emitting in
    // parallel broadcast banned/unmoderated content to everyone in the room
    // live even when the message was about to be rejected. Sender keeps the
    // instant bubble; other members see it ~1 DB round-trip later, moderated.
    // Only text sends own the flag — a media send finishing in the middle of a
    // text send must not clear the text's double-tap guard.
    if (!media) {
      isSendingRef.current = true;
      setContent('');
    }
    // The quote is consumed by this send; clearing it up front means a slow
    // network cannot leave it attached to the NEXT message too.
    const quoted = replyTo;
    setReplyTo(null);

    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const optimistic = {
      id: tempId,
      user_id: user.id,
      user_name: user.name,
      avatar_url: user.avatar_url,
      content: sentContent,
      // Match the server row shape: the payload lives in media_url, so the
      // bubble reads the same field before and after the 201 swaps it in.
      media_url: media ? sentContent : null,
      message_type: voice ? 'voice' : photo ? 'image' : 'text',
      duration_ms: voice ? voice.durationMs : null,
      reply_to: quoted
        ? { id: quoted.id, content: quoted.content, message_type: quoted.message_type, user_name: quoted.user_name }
        : null,
      created_at: new Date().toISOString(),
      _pending: true,
    };

    setMessageList(prev => [...prev, optimistic]);

    try {
      const response = await messages.send(groupId, sentContent, {
        replyToId: quoted?.id,
        ...(voice ? { messageType: 'voice', durationMs: voice.durationMs } : {}),
        ...(photo ? { messageType: 'image' } : {}),
      });
      const real = {
        ...response.data,
        user_name: user.name,
        avatar_url: user.avatar_url,
        user_id: user.id,
      };
      // If a concurrent catch-up fetch already delivered the persisted row,
      // drop the temp bubble instead of swapping (avoids a duplicate id).
      setMessageList(prev => prev.some(m => m.id === real.id)
        ? prev.filter(m => m.id !== tempId)
        : prev.map(m => (m.id === tempId ? real : m)));
      // Delivery to other members happens SERVER-SIDE now: the HTTP persist
      // path (messageController) broadcasts the moderated, server-authoritative
      // row to the room. The old client `send_message` emit re-broadcast
      // unmoderated, name-spoofable content and has been removed.
    } catch (error) {
      if (error.response?.data?.isOwnerOnly) {
        // Permission revoked between page-load and send — pull the bubble.
        setMessageList(prev => prev.filter(m => m.id !== tempId));
        setCanSendMessages(false);
        setPermissionMessage(t('chat.page.permissionOwnerOnly'));
        if (!media) setContent(sentContent);
      } else {
        // Persist failed (rate limit, server error, moderation 422). Keep the
        // bubble visible but mark it failed. Other members never saw it (the
        // socket broadcast now fires only after a successful persist).
        setMessageList(prev =>
          prev.map(m => (m.id === tempId ? { ...m, _pending: false, _failed: true } : m))
        );
        // The server's reason where it gave one („Du sendest zu schnell“, the
        // moderation sentence) — the generic line hid why.
        toast.error(serverErrorMessage(error, t, 'chat.page.toast.sendError'));
      }
    } finally {
      if (!media) isSendingRef.current = false;
    }
  };

  // Bell in the header: mute/unmute this group's push notifications. Optimistic
  // flip with rollback on failure.
  const handleToggleMute = async () => {
    if (muteBusy) return;
    const next = !muted;
    setMuted(next);
    setMuteBusy(true);
    try {
      await groups.setNotifications(groupId, next);
      toast.info(next ? t('chat.page.mute.muted') : t('chat.page.mute.unmuted'));
    } catch {
      setMuted(!next);
      toast.error(t('chat.page.mute.error'));
    } finally {
      setMuteBusy(false);
    }
  };

  // Chat polls (B1). Creating is not optimistic: the sheet shows "Wird
  // gesendet…" through moderation and keeps the draft on a rejection.
  const handleCreatePoll = async (draft) => {
    try {
      const res = await messages.createPoll(groupId, draft);
      const real = res.data;
      setMessageList(prev => (prev.some(m => m.id === real.id) ? prev : [...prev, real]));
      setPollSheetOpen(false);
    } catch (err) {
      // The club went "nur der Gründer schreibt" meanwhile — same as sending.
      if (err?.response?.data?.isOwnerOnly) {
        setPollSheetOpen(false);
        setCanSendMessages(false);
        setPermissionMessage(t('chat.page.permissionOwnerOnly'));
        return;
      }
      throw err; // PollComposerSheet shows why
    }
  };

  const handleClosePoll = async (msg) => {
    setActionMsg(null);
    if (!window.confirm(t('chat.poll.confirmClose'))) return;
    try {
      const res = await messages.closePoll(msg.id);
      pollVotes.receive(msg.id, res.data?.poll);
      toast.info(t('chat.poll.closedToast'));
    } catch (err) {
      toast.error(serverErrorMessage(err, t, 'chat.poll.closeError'));
    }
  };

  // The voters sheet follows its row: every merged poll_update or catch-up
  // hands it the new version (it reloads), a deleted poll closes it.
  const votersMsg = votersFor == null ? null
    : messageList.find((m) => m.id === votersFor && m.message_type === 'poll' && isRenderablePoll(m.poll)) ?? null;

  // While the chat loads the header with its back button is already there —
  // a bare „Laden...“ on an empty screen looked broken and left no way back
  // (test round 18.11.2026).
  if (loading) return (
    <div className="chat-page">
      <div className="chat-page-header">
        <button className="back-button" onClick={goBackToList} aria-label={t('common.back', { defaultValue: 'Zurück' })}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5M12 19l-7-7 7-7"/>
          </svg>
        </button>
      </div>
      <div className="loading" role="status" aria-label={t('chat.page.loading')} style={{ flex: 1 }}>
        <div className="loading-spinner" />
      </div>
    </div>
  );
  if (!group) return <div className="chat-page"><div className="loading">{t('chat.page.notFound')}</div></div>;

  return (
    <div className="chat-page" ref={chatPageRef}>
      {/* Header */}
      <div className="chat-page-header">
        <button className="back-button" onClick={goBackToList}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5M12 19l-7-7 7-7"/>
          </svg>
        </button>
        <div className="chat-page-info" onClick={() => navigate(`/group/${groupId}`)} style={{ cursor: 'pointer', flex: 1 }}>
          <div className="chat-page-name">{group.name || group.title}</div>
          <div className="chat-page-status">
            {group.member_count || group.members_count || 0} {t('chat.page.members')}
            {group.type === 'club' && t('chat.page.clubSuffix')}
          </div>
          {/* Event info (date · place) so you can tell WHICH activity's chat you're
              in when you're in several groups (Tina 2026-07-27). Clubs have no
              single date, so this only shows for events. */}
          {group.type !== 'club' && (group.date || group.location) && (
            <div style={{
              fontSize: 12, color: 'rgba(255,255,255,0.5)', marginTop: 2,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>
              {group.date && new Date(group.date).toLocaleDateString(dateLocale, { day: 'numeric', month: 'short' })}
              {group.date && group.location && ' · '}
              {group.location}
            </div>
          )}
        </div>
        {/* Per-group notification bell — mute/unmute push for this chat */}
        <button
          type="button"
          className={`chat-page-bell${muted ? ' muted' : ''}`}
          onClick={handleToggleMute}
          disabled={muteBusy}
          aria-pressed={muted}
          aria-label={muted ? t('chat.page.mute.unmuteAria') : t('chat.page.mute.muteAria')}
          title={muted ? t('chat.page.mute.unmuteAria') : t('chat.page.mute.muteAria')}
        >
          {muted ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
              <path d="M18.63 13A17.89 17.89 0 0 1 18 8"/>
              <path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/>
              <path d="M18 8a6 6 0 0 0-9.33-5"/>
              <line x1="1" y1="1" x2="23" y2="23"/>
            </svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
              <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
            </svg>
          )}
        </button>
        {/* Always a picture (UI-Paket 30.11.2026): its own, its club's, the
            members' faces or the type's symbol — the chat list's, without
            the ring. It used to show nothing without a picture. */}
        <ChatAvatar
          name={group.name || group.title}
          type={group.type}
          image={group.image_url}
          clubImage={group.parent_club_image}
          members={headerFaces}
          className="chat-page-avatar"
          priority
          onClick={() => navigate(`/group/${groupId}`)}
        />
      </div>

      {/* Reconnection Banner — only after 3s sustained disconnect. Swipes up
          or taps away, for this disconnect only (ReconnectBanner). */}
      {showReconnectBanner && <ReconnectBanner />}

      {/* Permission Banner */}
      {!canSendMessages && (
        <div className="permission-banner">
          ⚠️ {permissionMessage}
        </div>
      )}

      {/* Messages */}
      <div className="messages-container messages-container--avatars" ref={messagesContainerRef}>
        {hasMore && (
          <div style={{ textAlign: 'center', padding: '8px 0' }}>
            <button
              className="load-earlier-btn"
              onClick={loadEarlier}
              disabled={loadingMore}
            >
              {loadingMore ? t('chat.page.loadingShort') : t('chat.page.loadEarlier')}
            </button>
          </div>
        )}
        {(() => {
          const list = Array.isArray(messageList) ? messageList : [];
          return list.map((msg, index) => {
            // Insert a WhatsApp-style day separator whenever the calendar day
            // changes, so it's clear whether a message is from today, yesterday
            // or longer ago.
            const prev = list[index - 1];
            const showDay = msg.created_at && (!prev || dayKey(prev.created_at) !== dayKey(msg.created_at));
            const daySep = showDay ? (
              <div className="message-day-sep"><span>{daySeparatorLabel(msg.created_at, dateLocale, t)}</span></div>
            ) : null;

            // System messages (welcome, join announcements) render as a centered
            // pill instead of a sender bubble. Backend marks them with
            // message_type='system' and a null user_id.
            if (msg.message_type === 'system') {
              return (
                <Fragment key={msg.id || index}>
                  {daySep}
                  <div className="message-system">{msg.content}</div>
                </Fragment>
              );
            }
            // A poll renders as one when its data is here; without it (old
            // server instance, failed side query) the content line shows —
            // exactly what an old app sees.
            const showPoll = msg.message_type === 'poll' && isRenderablePoll(msg.poll);
            // WhatsApp-style runs (Tina 08.10.2026): name and profile picture
            // only on the FIRST message of a run from one sender; a new day or
            // a system line starts a new run. Deleted accounts all share
            // user_id NULL, so each of their messages stands alone.
            const mine = msg.user_id === user?.id;
            const firstOfRun = !mine && (showDay || !prev || prev.message_type === 'system'
              || prev.user_id !== msg.user_id || msg.user_id == null);
            return (
              <Fragment key={msg.id || index}>
                {daySep}
                <div
                  id={`msg-${msg.id}`}
                  className={`message ${mine ? 'sent' : 'received'}${showPoll ? ' message--poll' : ''}${msg._pending ? ' message--pending' : ''}${msg._failed ? ' message--failed' : ''}`}
                  {...(msg.id && !msg._pending ? pressHandlers(msg) : {})}
                >
                  {firstOfRun && <SenderAvatar msg={msg} label={t('chat.page.senderProfile', { name: msg.user_name || '' })} onOpen={() => setPeekSender(msg)} />}
                  {firstOfRun && (
                    <div className="message-sender">{msg.user_name}</div>
                  )}
                  {/* Follow-up bubbles show no name; a screen reader still
                      needs to hear who is speaking. */}
                  {!mine && !firstOfRun && msg.user_name && (
                    <span className="sr-only">{msg.user_name}: </span>
                  )}
                  {msg.reply_to && (
                    <MessageQuote
                      quote={msg.reply_to}
                      onJump={() => jumpToMessage(msg.reply_to.id)}
                    />
                  )}
                  {msg.message_type === 'voice' ? (
                    <VoiceMessage
                      url={mediaUrl(msg)}
                      durationMs={msg.duration_ms}
                      mine={msg.user_id === user?.id}
                    />
                  ) : msg.message_type === 'image' ? (
                    <ImageMessage
                      url={mediaUrl(msg)}
                      mine={msg.user_id === user?.id}
                      onOpen={setLightbox}
                      onLoad={handleMediaLoad}
                    />
                  ) : showPoll ? (
                    <PollMessage
                      poll={msg.poll}
                      memberCount={group?.members_count || 0}
                      locale={dateLocale}
                      onVote={(choices) => pollVotes.vote(msg, choices)}
                      authorName={msg.user_name}
                      isAuthor={mine}
                      onShowVoters={mine ? () => setVotersFor(msg.id) : undefined}
                    />
                  ) : (
                    <div className="message-content">{linkifyText(msg.content)}</div>
                  )}
                  <div className="message-time">
                    {msg._failed
                      ? t('chat.dm.notSent')
                      : new Date(msg.created_at).toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' })}
                    <MessageTicks state={tickState(msg, {
                      mine: msg.user_id === user?.id,
                      deliveredThrough: receipts.delivered_through,
                      readThrough: receipts.read_through,
                    })} />
                  </div>
                </div>
                {/* Outside the bubble on purpose: the bubble itself is the
                    long-press target, and a nested tap target inside it made
                    a slightly-off press toggle a reaction instead of opening
                    the sheet. */}
                <MessageReactions
                  reactions={msg.reactions}
                  mine={msg.user_id === user?.id}
                  myEmoji={myReaction(msg.reactions, user?.id)}
                  onToggle={(emoji) => handleReact(msg, emoji)}
                />
              </Fragment>
            );
          });
        })()}
        <div ref={messagesEndRef} />
      </div>

      {/* Message input — shared with DirectMessagePage (voice + reply quote). */}
      <ChatComposer
        value={content}
        onChange={setContent}
        onSend={handleSendMessage}
        onSendVoice={handleSendVoice}
        onSendPhoto={handleSendPhoto}
        disabled={!canSendMessages}
        placeholder={canSendMessages ? t('chat.page.input.placeholder') : t('chat.page.input.placeholderOwnerOnly')}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        onCreatePoll={canSendMessages ? () => setPollSheetOpen(true) : undefined}
      />

      {/* Direct child of .chat-page: useChatViewport keeps it above the iOS
          keyboard. Votes are never gated by canSendMessages. */}
      {pollSheetOpen && (
        <PollComposerSheet
          locale={dateLocale}
          onSubmit={handleCreatePoll}
          onClose={() => setPollSheetOpen(false)}
        />
      )}

      {/* „Stimmen ansehen“ — also a direct child of .chat-page. */}
      {votersMsg && (
        <PollVotersSheet
          key={votersMsg.id}
          groupId={groupId}
          messageId={votersMsg.id}
          poll={votersMsg.poll}
          locale={dateLocale}
          onClose={() => setVotersFor(null)}
        />
      )}

      {/* Message action sheet (long-press). Deliberately a plain sheet rather
          than an inline hover menu: the chat is used on phones, where there is
          no hover, and an always-visible icon on every bubble is noise. */}
      {actionMsg && (
        <div
          className="msg-sheet-backdrop no-swipe-back"
          onClick={() => setActionMsg(null)}
          role="presentation"
        >
          <div className="msg-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="msg-sheet-preview">
              {actionMsg.message_type === 'voice' ? t('chat.voice.label')
                : actionMsg.message_type === 'image' ? t('chat.photo.label')
                : actionMsg.content}
            </div>
            {/* A message that never persisted has a client-side `temp-…` id, so
                every server action on it is broken: replying posts
                reply_to_id="temp-…", which parseInt turns into NaN and the
                backend silently drops — the composer shows a quote bar and the
                message sends with no quote — and deleting raises Postgres
                22P02 and comes back as a 500. The only honest action on a
                failed bubble is to clear it locally. */}
            {/* Emoji row first: reacting is the most frequent thing anyone
                does with this sheet, and it is the only entry that is not a
                destructive or bookkeeping action. A message that never
                persisted has a temp id, so it gets no picker. */}
            {!actionMsg._failed && (
              <ReactionPicker
                myEmoji={myReaction(actionMsg.reactions, user?.id)}
                onPick={(emoji) => handleReact(actionMsg, emoji)}
              />
            )}
            {actionMsg._failed ? (
              <button
                className="msg-sheet-btn msg-sheet-btn--danger"
                onClick={() => {
                  setMessageList(prev => prev.filter(m => m.id !== actionMsg.id));
                  setActionMsg(null);
                }}
              >
                {t('chat.page.message.discardFailed')}
              </button>
            ) : (
              <>
                <button
                  className="msg-sheet-btn"
                  onClick={() => { setReplyTo(actionMsg); setActionMsg(null); }}
                >
                  {t('chat.reply.action')}
                </button>
                {/* Copy lives here, not in iOS text selection: the long-press
                    that would start a selection opens this sheet instead
                    (Tim via Instagram, 03.11.2026). */}
                {!!actionMsg.content && actionMsg.message_type !== 'voice' && actionMsg.message_type !== 'image' && (
                  <button
                    className="msg-sheet-btn"
                    onClick={async () => {
                      const ok = await copyText(actionMsg.content);
                      setActionMsg(null);
                      if (ok) toast.success(t('chat.copy.done'));
                      else toast.error(t('chat.copy.error'));
                    }}
                  >
                    {t('chat.copy.action')}
                  </button>
                )}
                {actionMsg.user_id !== user?.id && (
                  <button
                    className="msg-sheet-btn msg-sheet-btn--danger"
                    onClick={() => { setReportMsg(actionMsg); setActionMsg(null); }}
                  >
                    {t('chat.page.message.report')}
                  </button>
                )}
                {actionMsg.user_id === user?.id && (
                  <button
                    className="msg-sheet-btn"
                    onClick={() => openMessageInfo(actionMsg)}
                  >
                    {t('chat.receipts.info')}
                  </button>
                )}
                {/* Same people the server lets close: author, owner, a
                    co-manager of THIS group (my_role — is_manager would also
                    cover parent-club managers, who get 403), platform admin. */}
                {actionMsg.message_type === 'poll' && actionMsg.poll && !actionMsg.poll.closed
                  && (actionMsg.user_id === user?.id || group?.owner_id === user?.id
                    || group?.my_role === 'admin' || user?.is_admin) && (
                  <button className="msg-sheet-btn" onClick={() => handleClosePoll(actionMsg)}>
                    {t('chat.poll.close')}
                  </button>
                )}
                {(actionMsg.user_id === user?.id || group?.owner_id === user?.id || user?.is_admin) && (
                  <button
                    className="msg-sheet-btn msg-sheet-btn--danger"
                    onClick={() => handleDeleteMessage(actionMsg)}
                  >
                    {t('chat.page.message.delete')}
                  </button>
                )}
              </>
            )}
            <button className="msg-sheet-btn" onClick={() => setActionMsg(null)}>
              {t('chat.page.message.cancel')}
            </button>
          </div>
        </div>
      )}

      {peekSender && (
        <div className="msg-sheet-backdrop no-swipe-back" onClick={() => setPeekSender(null)} role="presentation">
          <div className="msg-sheet" role="dialog" aria-label={peekSender.user_name || ''} onClick={(e) => e.stopPropagation()}>
            <div className="sender-peek">
              {peekSender.avatar_url
                ? <img src={thumbUrl(peekSender.avatar_url)} alt="" className="sender-peek-avatar" decoding="async" />
                : <span className="sender-peek-avatar sender-peek-avatar--initial" aria-hidden="true">
                    {(peekSender.user_name || '?').trim().charAt(0).toUpperCase() || '?'}
                  </span>}
              <div className="sender-peek-name">{peekSender.user_name}</div>
            </div>
            <button
              className="msg-sheet-btn"
              onClick={() => { const id = peekSender.user_id; setPeekSender(null); navigate(`/user/${id}`); }}
            >
              {t('common.viewProfile')}
            </button>
            <button className="msg-sheet-btn" onClick={() => setPeekSender(null)}>
              {t('chat.page.message.cancel')}
            </button>
          </div>
        </div>
      )}

      {infoMsg && (
        <div className="msg-sheet-backdrop no-swipe-back" onClick={() => { setInfoMsg(null); setInfo(null); }} role="presentation">
          <div className="msg-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="msg-sheet-preview">{t('chat.receipts.infoTitle')}</div>
            {info?.loading ? (
              <div className="msg-info-empty">…</div>
            ) : (
              <>
                {/* Without this the sheet would say "Gelesen von: Noch niemand"
                    to someone who simply switched receipts off - blaming the
                    other people for a choice the reader made. */}
                {info?.self_opted_out && (
                  <div className="msg-info-empty">{t('chat.receipts.selfOptedOut')}</div>
                )}
                {!info?.self_opted_out && (
                <div className="msg-info-group">
                  <div className="msg-info-head">{t('chat.receipts.readBy')}</div>
                  {info?.read?.length
                    ? info.read.map(p => (
                        <div className="msg-info-row" key={`r-${p.id}`}>
                          <span>{p.name}</span>
                          <span className="msg-info-at">
                            {new Date(p.at).toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                      ))
                    : <div className="msg-info-empty">{t('chat.receipts.nobodyYet')}</div>}
                </div>
                )}
                <div className="msg-info-group">
                  <div className="msg-info-head">{t('chat.receipts.deliveredTo')}</div>
                  {info?.delivered?.length
                    ? info.delivered.map(p => (
                        <div className="msg-info-row" key={`d-${p.id}`}><span>{p.name}</span></div>
                      ))
                    : <div className="msg-info-empty">{t('chat.receipts.nobodyYet')}</div>}
                </div>
                {/* Named honestly rather than quietly folded into "delivered":
                    those people may well have read it, we simply are not told. */}
                {info?.opted_out > 0 && (
                  <div className="msg-info-empty">
                    {t('chat.receipts.optedOutFmt', { count: info.opted_out })}
                  </div>
                )}
              </>
            )}
            <button className="msg-sheet-btn" onClick={() => { setInfoMsg(null); setInfo(null); }}>
              {t('chat.page.message.cancel')}
            </button>
          </div>
        </div>
      )}

      {lightbox && (
        <PhotoLightbox photos={[lightbox]} index={0} onIndex={() => {}} onClose={() => setLightbox(null)} />
      )}

      {reportMsg && (
        <ReportModal
          type="message"
          id={reportMsg.id}
          name={reportMsg.user_name}
          onClose={() => setReportMsg(null)}
        />
      )}
    </div>
  );
};
export default ChatPage;
