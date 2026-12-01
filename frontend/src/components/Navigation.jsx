import { useContext, useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AuthContext } from '../context/AuthContext';
import { SocketContext } from '../context/SocketContext';
import StatusBarScrim from './StatusBarScrim';
import AvatarGateModal from './AvatarGateModal';
import { refreshPendingFriends, usePendingFriendCount } from '../utils/friendRequests';
import useSheetSwipeDown from '../hooks/useSheetSwipeDown';

// The bottom bar: a floating glass capsule over the page (UI-Paket
// 30.11.2026). Geometry and the clearance model live in global.css
// (--nav-safe-bottom / --nav-overlay-space). Moved out of App.jsx so it can
// be rendered on its own in a test.

// SVG icons — colour comes from the tab via currentColor (.nav-item in
// global.css), never from a stroke value in here.
const HomeIcon = () => (
  <svg width="26" height="24" viewBox="0 0 26 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="9" cy="7" r="3.5"/>
    <path d="M1 20c0-4 3.5-7 8-7s8 3 8 7"/>
    <circle cx="20" cy="8" r="2.5"/>
    <path d="M15 20c0-2.8 2-5 5-5s5 2.2 5 5"/>
  </svg>
);

// Camera since 07.11.2026 (Tina): the tab is Memories/Friends now, the old
// compass meant „Entdecken" and no longer matched what's behind it.
const ExploreIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
    {/* The lens fills in the active tab (.nav-item.active .nav-icon-fill). */}
    <circle className="nav-icon-fill" cx="12" cy="13" r="4"/>
  </svg>
);

const PlusIcon = () => (
  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <path d="M12 5v14M5 12h14"/>
  </svg>
);

const ChatIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
  </svg>
);

const ProfileIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
    <circle cx="12" cy="7" r="4"/>
  </svg>
);

const CreateModal = ({ isOpen, onClose }) => {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { user } = useContext(AuthContext);
  const [showAvatarGate, setShowAvatarGate] = useState(false);
  // The grab handle works: swipe the sheet down to close it (Tobi 01.12.2026).
  const sheetRef = useSheetSwipeDown(onClose, isOpen);

  const handleOption = (path) => {
    // Creating a group/club requires a profile photo (Tina 2026-08-03) — the
    // backend enforces this too; here we prompt before the user fills a whole
    // form only to be rejected. "Freunde finden" stays open.
    // startsWith, not ===: the club paths now carry ?type=community|official.
    const needsAvatar = path.startsWith('/create-group') || path.startsWith('/create-club');
    if (needsAvatar && !user?.avatar_url) {
      onClose();
      setShowAvatarGate(true);
      return;
    }
    onClose();
    navigate(path);
  };

  return (
    <>
      {isOpen && (
        <div className="modal-overlay" onClick={onClose}>
          <div className="modal-content" ref={sheetRef} onClick={e => e.stopPropagation()}>
            <div className="modal-handle" />
            <h2 className="modal-title">{t('app.createModal.title')}</h2>

            <div className="modal-options">
              <button className="modal-option" onClick={() => handleOption('/create-group')}>
                <div className="modal-option-icon">👥</div>
                <div className="modal-option-text">
                  <h3>{t('app.createModal.groupTitle')}</h3>
                  <p>{t('app.createModal.groupDesc')}</p>
                </div>
                <div className="modal-option-arrow">→</div>
              </button>

              {/* Two entries into the same wizard since 22.10.2026 (Tina): a
                  COMMUNITY is user-founded and goes live at once, a CLUB is a
                  club/company/promoter and waits for our approval. The type
                  travels as ?type= and is what the server reads to decide
                  that — see createClub. Texts are Tina's, verbatim. */}
              <button className="modal-option" onClick={() => handleOption('/create-club?type=community')}>
                <div className="modal-option-icon">🏘️</div>
                <div className="modal-option-text">
                  <h3>{t('app.createModal.communityTitle')}</h3>
                  <p>{t('app.createModal.communityDesc')}</p>
                </div>
                <div className="modal-option-arrow">→</div>
              </button>

              <button className="modal-option" onClick={() => handleOption('/create-club?type=official')}>
                <div className="modal-option-icon">🏆</div>
                <div className="modal-option-text">
                  <h3>{t('app.createModal.clubTitle')}</h3>
                  <p>{t('app.createModal.clubDesc')}</p>
                </div>
                <div className="modal-option-arrow">→</div>
              </button>

              {/* „Freunde finden" left this sheet 07.11.2026 (Tina: „Beim +
                  nur 3 Spalten"): finding people lives in Explore → Friends
                  now; /friends stays routed as a redirect there. */}
            </div>

            <button className="modal-close-btn" onClick={onClose}>
              {t('app.createModal.cancel')}
            </button>
          </div>
        </div>
      )}
      <AvatarGateModal isOpen={showAvatarGate} onClose={() => setShowAvatarGate(false)} />
    </>
  );
};

// Which tab a route belongs to. Detail pages keep the tab they are reached
// from lit: an event or club opens from Home, a person from Memories/Friends,
// the settings from the profile. Slot 2 is the "+" and is never active.
// Returns the slot index (0–4) or -1 when no tab owns the route.
const TAB_ROUTES = [
  { slot: 0, exact: ['/home', '/events', '/notifications'], prefixes: ['/group/', '/club/', '/deal/'] },
  { slot: 1, exact: ['/explore', '/friends'], prefixes: ['/explore/', '/user/'] },
  { slot: 3, exact: ['/chats'], prefixes: [] },
  { slot: 4, exact: ['/profile', '/settings', '/blocked'], prefixes: ['/profile/'] },
];
export function activeTabSlot(pathname) {
  const hit = TAB_ROUTES.find(r => r.exact.includes(pathname) || r.prefixes.some(p => pathname.startsWith(p)));
  return hit ? hit.slot : -1;
}

// A person's profile opens from everywhere — an event's member grid, a group
// chat, a friends list — so it has no tab of its own. It keeps the tab it was
// opened from lit (test video 01.12.2026: from an event the light jumped to
// the camera). Only when nothing came before it (a link, a reload) does it
// fall back to its TAB_ROUTES slot, the second tab, as before.
const inheritsTab = (pathname) => pathname.startsWith('/user/');

// The tab a route lights up, given where the app was before. `origins`
// remembers the answer per history entry (location.key): going back to a
// profile restores the tab it was opened from, even after visiting pages of
// other tabs in between. Kept in memory on purpose — after a reload the
// profile counts as entered directly.
function useActiveSlot(location) {
  const lastTabRef = useRef(-1);
  const originsRef = useRef(new Map());
  const base = activeTabSlot(location.pathname);
  let slot = base;
  if (inheritsTab(location.pathname)) {
    const known = originsRef.current.get(location.key);
    if (known != null) slot = known;
    else if (lastTabRef.current >= 0) slot = lastTabRef.current;
  }
  useEffect(() => {
    if (inheritsTab(location.pathname)) {
      originsRef.current.set(location.key, slot);
    } else if (base >= 0) {
      lastTabRef.current = base;
    }
  }, [location.key, location.pathname, slot, base]);
  return slot;
}

// A text field has the focus → the keyboard is (about to be) open. Only on
// touch devices: with a mouse there is no keyboard to make room for.
const TEXTLESS_INPUTS = /^(checkbox|radio|button|submit|reset|file|range|color|image|hidden)$/i;
const isTextField = (el) => !!el && (
  el.tagName === 'TEXTAREA'
  || el.isContentEditable === true
  || (el.tagName === 'INPUT' && !TEXTLESS_INPUTS.test(el.type || ''))
);
const isTouchDevice = () => typeof window.matchMedia !== 'function'
  || window.matchMedia('(pointer: coarse)').matches;

function useTextFieldFocused() {
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    let tid = null;
    const onIn = (e) => {
      clearTimeout(tid);
      if (isTextField(e.target) && isTouchDevice()) setFocused(true);
    };
    // Deferred: moving from one field to the next blurs first, and the bar
    // must not flash in between.
    const onOut = () => {
      clearTimeout(tid);
      tid = setTimeout(() => setFocused(isTextField(document.activeElement) && isTouchDevice()), 80);
    };
    document.addEventListener('focusin', onIn);
    document.addEventListener('focusout', onOut);
    return () => {
      clearTimeout(tid);
      document.removeEventListener('focusin', onIn);
      document.removeEventListener('focusout', onOut);
    };
  }, []);
  return focused;
}

// Tapping the tab you are already on scrolls its page back to the top.
// Pages scroll in different places (.app-viewport itself or an inner
// scroller of a fixed-height page), so every scrolled element inside the
// viewport goes back up instead of keeping a list of class names here.
function scrollPageToTop() {
  const root = document.querySelector('.app-viewport');
  if (!root) return;
  const reduce = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const behavior = reduce ? 'auto' : 'smooth';
  [root, ...root.querySelectorAll('*')].forEach((el) => {
    if (el.scrollTop > 0 && !isTextField(el)) {
      if (typeof el.scrollTo === 'function') el.scrollTo({ top: 0, behavior });
      else el.scrollTop = 0;
    }
  });
}

const Navigation = () => {
  const { user } = useContext(AuthContext);
  const { socket } = useContext(SocketContext);
  const location = useLocation();
  const { t } = useTranslation();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const unreadRef = useRef(0);
  const typing = useTextFieldFocused();

  // Exact matches — /onboarding/clubs is listed on its own (the wizard's
  // last page has its own Weiter footer; a tab bar would invite leaving it).
  const hideNavPaths = ['/login', '/register', '/onboarding', '/onboarding/clubs', '/welcome'];
  // Routes that own the whole screen and shouldn't render the bottom nav.
  // Includes the deal redemption proof screen — staff is supposed to glance
  // at the brand + deal card, the nav would just be visual noise.
  const hideOnChat = location.pathname.startsWith('/chat/')
    || location.pathname.startsWith('/dm/')
    || /^\/deal\/[^/]+\/redeem$/.test(location.pathname);
  // The create forms own the screen as well: one slip onto a tab left the
  // form and everything typed into it was gone (test video 30.11.2026). Their
  // own back arrow and the system back still lead out.
  const hideOnForm = location.pathname === '/create-group' || location.pathname === '/create-club';
  const shown = !!user && !hideNavPaths.includes(location.pathname) && !hideOnChat && !hideOnForm;

  // The bar lies OVER the page, so pages keep --nav-overlay-space free at the
  // end of their scroll region. The variable is only non-zero while the bar
  // is on screen (global.css :root[data-nav="on"]); layout effect, so the
  // first paint of a route already has the right clearance.
  useLayoutEffect(() => {
    if (!shown) return undefined;
    document.documentElement.setAttribute('data-nav', 'on');
    return () => document.documentElement.removeAttribute('data-nav');
  }, [shown]);

  // Server-truth total across all chat rows: DMs + group, club and club-event
  // chats (event chats have a chat-list row since 08.10.2026). The badge
  // only drops when a conversation is actually READ (opening it stamps
  // last_read_at / zeroes dm unread server-side) — NOT when the chat list is
  // merely viewed. Tester bug 2026-06-11: the old clear-on-/chats hack wiped
  // the badge before the message was opened, so unread chats got forgotten.
  const refreshUnread = useCallback(() => {
    if (!user) return;
    import('../utils/api').then(m =>
      Promise.all([
        m.directMessages.getConversations(),
        m.groups.getJoined(true), // fresh — bypass the backend's 15s cache
      ]).then(([dmRes, grpRes]) => {
        const dmTotal = (dmRes.data || [])
          .reduce((sum, c) => sum + (c.unread_count || 0), 0);
        // Club-event chats count too: the chat list shows them since
        // 08.10.2026, so the badge must not hide their unread messages.
        const grpTotal = (grpRes.data || [])
          .reduce((sum, g) => sum + (g.unread_count || 0), 0);
        unreadRef.current = dmTotal + grpTotal;
        setUnreadCount(unreadRef.current);
      }).catch(() => {
        // Network blip / 500: keep the current value. Overwriting with a
        // partial sum would silently zero a badge that has real unread.
      })
    );
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Initial fetch on mount / user change
  useEffect(() => { refreshUnread(); }, [refreshUnread]);

  // Re-sync with the server after leaving a conversation — by then the read
  // marker landed (getMessages stamp + ChatPage unmount markRead). The timer
  // lives in a ref ON PURPOSE: an effect-cleanup timer would be cancelled by
  // any second navigation within the delay (e.g. /dm/5 → /chats → /home) and
  // never rescheduled, silently dropping the resync.
  const prevPathRef = useRef(location.pathname);
  const resyncTimerRef = useRef(null);
  useEffect(() => {
    const was = prevPathRef.current;
    prevPathRef.current = location.pathname;
    if (/^\/(chat|dm)\//.test(was) && was !== location.pathname) {
      clearTimeout(resyncTimerRef.current);
      resyncTimerRef.current = setTimeout(refreshUnread, 400);
    }
  }, [location.pathname, refreshUnread]);
  useEffect(() => () => clearTimeout(resyncTimerRef.current), []);

  // Precise resync: ChatPage fires this AFTER its unmount markRead settled,
  // eliminating the race the 400ms timer can only approximate.
  useEffect(() => {
    const onResync = () => {
      clearTimeout(resyncTimerRef.current);
      refreshUnread();
    };
    window.addEventListener('jamie:unread-resync', onResync);
    return () => window.removeEventListener('jamie:unread-resync', onResync);
  }, [refreshUnread]);

  // Live increments via socket. Skip only when the user is INSIDE that very
  // conversation (they're reading it; the room handler covers the UI there).
  useEffect(() => {
    if (!socket) return;
    const bump = () => {
      unreadRef.current += 1;
      setUnreadCount(unreadRef.current);
    };
    const onNewDm = (data) => {
      if (location.pathname === `/dm/${data?.senderId}`) return;
      bump();
    };
    const onGroupMsg = (data) => {
      // Club-event chats count as well — they have a chat-list row since
      // 08.10.2026, so their messages need the badge like any group's.
      if (location.pathname === `/chat/${data?.group_id}`) return;
      bump();
    };
    socket.on('new_dm_notification', onNewDm);
    socket.on('group_message_notification', onGroupMsg);
    return () => {
      socket.off('new_dm_notification', onNewDm);
      socket.off('group_message_notification', onGroupMsg);
    };
  }, [socket, location.pathname]);

  // Open incoming friend requests → a coral dot on tab 2 (UI-Paket
  // 30.11.2026). Their own small request (utils/friendRequests.js), asked at
  // the start and on the server's ping — never per tab change, and never part
  // of refreshUnread above, so the chats' counter is as fast as before.
  // Answering a request updates the same store from the page that did it.
  const friendRequestCount = usePendingFriendCount();
  // Above the early return: it must follow every route, also the ones that
  // hide the bar (a profile opened from a group chat lights up Chats).
  const activeSlot = useActiveSlot(location);
  const canHaveFriends = !!user && !user.isGuest;
  useEffect(() => {
    if (canHaveFriends) refreshPendingFriends();
  }, [canHaveFriends, user?.id]);
  useEffect(() => {
    if (!socket || !canHaveFriends) return undefined;
    const onFriendRequests = () => refreshPendingFriends();
    socket.on('friend_request_update', onFriendRequests);
    return () => socket.off('friend_request_update', onFriendRequests);
  }, [socket, canHaveFriends]);

  if (!shown) return null;

  const hasUnread = unreadCount > 0;
  const hasFriendRequests = friendRequestCount > 0;

  // Props shared by the four tab links. On the tab's own root page a tap
  // scrolls to the top; from a detail page it navigates back to the root.
  // `to` may point deeper than the tab's root (tab 2 with open friend
  // requests → the Friends tab); then only being exactly there scrolls up.
  const tab = (slot, path, label, to = path) => {
    const active = activeSlot === slot;
    return {
      to,
      className: `nav-item${active ? ' active' : ''}`,
      'aria-label': label,
      'aria-current': active ? 'page' : undefined,
      onClick: (e) => {
        if (location.pathname !== path) return;
        if (to !== path && location.pathname + location.search !== to) return;
        e.preventDefault();
        scrollPageToTop();
      },
    };
  };

  return (
    <>
      {/* Same routes as the nav: chat, DMs, sign-up and onboarding keep
          their own pinned headers under the status bar. */}
      <StatusBarScrim />
      <nav className={`bottom-nav${typing ? ' is-hidden' : ''}`} aria-hidden={typing ? 'true' : undefined}>
        <div className="bottom-nav-items" style={{ '--nav-active': Math.max(activeSlot, 0) }}>
          {/* ONE pill for all tabs: it glides to the active slot (transform
              in global.css) instead of each tab drawing its own. */}
          <span className={`nav-pill${activeSlot < 0 ? ' is-off' : ''}`} aria-hidden="true" />

          <Link {...tab(0, '/home', t('app.nav.home'))}>
            <span className="nav-icon"><HomeIcon /></span>
          </Link>

          {/* With open friend requests the tab leads straight to where they
              are answered (Tobi 30.11.2026) — otherwise to Memories. */}
          <Link {...tab(1, '/explore', hasFriendRequests ? t('app.nav.exploreRequests') : t('app.nav.explore'),
            hasFriendRequests ? '/explore?tab=friends' : '/explore')}>
            <span className="nav-icon">
              <ExploreIcon />
              {hasFriendRequests && <span className="nav-dot" data-testid="nav-requests-dot" aria-hidden="true" />}
            </span>
          </Link>

          <button
            type="button"
            className="nav-item nav-item--create"
            aria-label={t('app.nav.create')}
            onClick={() => setShowCreateModal(true)}
          >
            <span className="nav-icon"><PlusIcon /></span>
          </button>

          <Link {...tab(3, '/chats', hasUnread ? t('app.nav.chatsUnread') : t('app.nav.chats'))}>
            <span className="nav-icon">
              <ChatIcon />
              {/* Bound to the icon, not the slot: it stays at the bubble's
                  corner whatever the slot width. */}
              {hasUnread && <span className="nav-dot" data-testid="nav-unread-dot" aria-hidden="true" />}
            </span>
          </Link>

          <Link {...tab(4, '/profile', t('app.nav.profile'))}>
            <span className="nav-icon">
              {user.avatar_url
                ? <img src={user.avatar_url} alt="" className="nav-avatar" decoding="async" fetchPriority="high" />
                : <ProfileIcon />
              }
            </span>
          </Link>
        </div>
      </nav>

      <CreateModal isOpen={showCreateModal} onClose={() => setShowCreateModal(false)} />
    </>
  );
};

export default Navigation;
