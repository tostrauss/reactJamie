import { useState, useEffect, useCallback, useMemo, useContext, useRef } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { friends as friendsApi } from '../utils/api';
import { AuthContext } from '../context/AuthContext';
import { thumbUrl, markLoaded } from '../utils/images';
import { keepOrPick, cachedFriendsHub, rememberFriendsHub } from '../utils/friendsHub';
import { firstPlacePart } from '../utils/place';
import { FriendSearch, PersonRow, useFriendActions, statusSetter } from './FriendSearch';
import { FriendsGoing } from './FriendsGoing';
import { PeopleYouMayKnow } from './PeopleYouMayKnow';
import { UserName } from './UserName';
import { FriendRequests } from './FriendRequests';
import { FriendMenuSheet } from './FriendMenuSheet';
import { SocketContext } from '../context/SocketContext';
import { loadPendingFriends, usePendingFriends } from '../utils/friendRequests';
import '../styles/friends-hub.css';

// Explore → Friends. Tina's „Neue Friends Seite“ (17.11.2026), top to bottom:
//   1. heading „Friends“ with the coral button — now a person with a plus, so
//      nobody takes it for the big plus of the bottom bar — and the name
//      search, both as before;
//   2. „Anfragen“ (UI-Paket 30.11.2026, components/FriendRequests.jsx): the
//      incoming requests, answered right here, and „Gesendet“ to unfold. In
//      its place stood a bar that only counted them and led to Chat →
//      Anfragen; they stay there as well, on the same list;
//   3. „Wo gehen deine Freunde hin? 🎉“ (FriendsGoing);
//   4. „Deine Freunde“: three random friends, drawn anew every time the page
//      opens (kept while it is open, see keepOrPick), and „Alle ansehen“;
//   5. „Leute, die du kennen könntest“ (PeopleYouMayKnow).
//
// „Alle ansehen“ opens the whole friends list — the page as it was since
// 07.11.2026. It is a real history entry (?view=all), so Android's back key
// and the swipe back lead to the new page again; an arrow before the heading
// does the same. Each row has a menu there: „Nachricht senden“ and „Freund
// entfernen“ (the old /friends page was the only place for the latter).
//
// ?show=requests (the redirect of /friends?tab=pending) scrolls „Anfragen“
// into view once, then leaves the URL.
//
// The ⊕ sheet „Freunde hinzufügen“ with „Von deinen letzten Events“ stays as
// it was; its suggestions now load when it opens. „Friends“ is only the tab's
// and the page's name — sentences and actions say „Freunde“ (Tobi 30.11.2026). The memories feed of
// friends' events (GET /groups/hall-of-fame/friends) stays on the server for
// older app bundles.

/** Friends shown in „Deine Freunde“ before „Alle ansehen“. */
export const FRIENDS_SHOWN = 3;

function SuggestionList({ people, setPeople, actions }) {
  const { t } = useTranslation();
  const setStatus = statusSetter(setPeople);
  if (!people.length) return null;
  return (
    <div className="ef-friends-suggest">
      <h3 className="ef-friends-section-title">{t('explore.friends.suggestionsTitle')}</h3>
      <ul className="ef-friends-list">
        {people.map(u => (
          <PersonRow key={u.id} person={u} sub={u.event_name} action={actions.statusButton(u, setStatus)} />
        ))}
      </ul>
    </div>
  );
}

function AddFriendsSheet({ suggestions, setSuggestions, onAccepted, onRequested, onClose }) {
  const { t } = useTranslation();
  const actions = useFriendActions({ onAccepted, onRequested });
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="afs-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="afs-sheet" role="dialog" aria-modal="true" aria-label={t('explore.friends.addTitle')}>
        <div className="afs-handle" aria-hidden="true" />
        <div className="afs-head">
          <h2 className="afs-title">{t('explore.friends.addTitle')}</h2>
          <button type="button" className="afs-close" onClick={onClose} aria-label={t('explore.friends.close')}>✕</button>
        </div>
        <FriendSearch onAccepted={onAccepted} onRequested={onRequested}>
          <p className="afs-hint">{t('explore.friends.addHint')}</p>
          <div className="afs-divider" />
          {suggestions === null
            ? <div className="explore-loading"><div className="explore-spinner" /></div>
            : suggestions.length === 0
              ? <p className="afs-hint afs-hint--empty">{t('explore.friends.suggestionsEmpty')}</p>
              : <SuggestionList people={suggestions} setPeople={setSuggestions} actions={actions} />}
        </FriendSearch>
        {actions.limitModal}
      </div>
    </div>
  );
}

const Chevron = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 18l6-6-6-6" />
  </svg>
);

// `withText` false drops the second line („Ihr wart schon gemeinsam unterwegs.
// Zeit, euch zu vernetzen!“): on the new page it would stand right above
// „Nimm bei deinem ersten Treffen oder Event teil …“ for somebody who has not
// been out with anybody yet — two sentences that contradict each other.
function EmptyFriends({ withText = true }) {
  const { t } = useTranslation();
  return (
    <div className="ef-friends-empty">
      <div className="ef-friends-empty-icon" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="9" cy="8" r="3.2" /><path d="M2.8 19c.7-3 3.2-4.6 6.2-4.6s5.5 1.6 6.2 4.6" />
          <circle cx="17" cy="9" r="2.4" /><path d="M15.4 14.6c2.6.1 4.8 1.5 5.6 4.1" />
        </svg>
      </div>
      <p className="ef-friends-empty-title">{t('explore.friends.emptyTitle')}</p>
      {withText && <p className="ef-friends-empty-text">{t('explore.friends.emptyText')}</p>}
    </div>
  );
}

export function FriendsTab({ reloadKey = 0 }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const showAll = searchParams.get('view') === 'all';

  const { socket } = useContext(SocketContext) || {};
  const { user } = useContext(AuthContext) || {};
  const uid = user?.id ?? null;
  // The page of the last visit of this account (utils/friendsHub.js), shown
  // at once while the lists load again underneath — read once per mount.
  const [cached] = useState(() => cachedFriendsHub(uid));
  const [friendList, setFriendList] = useState(() => cached?.friendList ?? null);
  // Incoming requests: the app-wide list (utils/friendRequests.js) — the
  // footer bar's dot and the chats' deck read the same one. null = unknown.
  const pending = usePendingFriends();
  const [sent, setSent] = useState(() => cached?.sent ?? []);
  const [menuFriend, setMenuFriend] = useState(null);
  const [going, setGoing] = useState(() => cached?.going ?? null);
  const [people, setPeople] = useState(() => cached?.people ?? null); // { people, has_shared }
  const [suggestions, setSuggestions] = useState(null); // the ⊕ sheet's own list
  const [sheetOpen, setSheetOpen] = useState(false);

  const loadFriends = useCallback(async () => {
    const res = await friendsApi.getAll().catch(() => ({ data: [] }));
    setFriendList(Array.isArray(res.data) ? res.data : []);
  }, []);
  // A failed load keeps what was known — never a block that lies.
  const loadPending = useCallback(() => loadPendingFriends().catch(() => {}), []);
  // The own open requests, for „Gesendet“.
  const loadSent = useCallback(async () => {
    try {
      const res = await friendsApi.getSent();
      setSent(Array.isArray(res?.data) ? res.data : []);
    } catch { /* keeps what it has */ }
  }, []);
  const loadGoing = useCallback(async () => {
    const res = await friendsApi.getGoing().catch(() => ({ data: [] }));
    setGoing(Array.isArray(res.data) ? res.data : []);
  }, []);
  // A failed load leaves has_shared unknown (null): the section then shows
  // nothing — never the sentence for „no shared meetup“, which may be wrong.
  const loadPeople = useCallback(async () => {
    const res = await friendsApi.getPeople().catch(() => ({ data: null }));
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    setPeople({
      people: Array.isArray(data.people) ? data.people : [],
      has_shared: typeof data.has_shared === 'boolean' ? data.has_shared : null,
    });
  }, []);
  const loadSuggestions = useCallback(async () => {
    const res = await friendsApi.getSuggestions().catch(() => ({ data: [] }));
    setSuggestions(Array.isArray(res.data) ? res.data : []);
  }, []);

  useEffect(() => {
    loadFriends();
    loadPending();
    loadSent();
    loadGoing();
    loadPeople();
  }, [loadFriends, loadPending, loadSent, loadGoing, loadPeople, reloadKey]);

  // Live, like the chats' deck (a 404 on answering reacts like there, too): the server pings once a request to us is
  // stored and after one of ours was answered (here or on another device).
  // The payload names no one — the lists are the truth.
  useEffect(() => {
    if (!socket) return undefined;
    const onUpdate = () => { loadPending(); loadFriends(); };
    socket.on('friend_request_update', onUpdate);
    return () => socket.off('friend_request_update', onUpdate);
  }, [socket, loadPending, loadFriends]);

  // The sheet's suggestions are its own; nobody pays for them before it opens.
  useEffect(() => {
    if (sheetOpen) loadSuggestions();
  }, [sheetOpen, loadSuggestions]);

  // Accepting someone (search or suggestion) makes a new friend — the list
  // must show them, the request is answered, and that person is no stranger
  // to suggest any more.
  const onAccepted = useCallback(() => {
    loadFriends();
    loadPending();
    loadPeople();
    if (sheetOpen) loadSuggestions();
  }, [loadFriends, loadPending, loadPeople, loadSuggestions, sheetOpen]);
  const actions = useFriendActions({ onAccepted, onRequested: loadSent });
  const openSheet = useCallback(() => setSheetOpen(true), []);
  const closeSheet = useCallback(() => setSheetOpen(false), []);

  // Whatever the lists hold now is what the next visit shows first. Written on
  // every change — loads, „Mitkommen“, a removed friend — so it never lags.
  useEffect(() => {
    if (friendList === null) return;
    rememberFriendsHub(uid, { friendList, sent, going, people });
  }, [uid, friendList, sent, going, people]);

  // „bei jedem Öffnen neu gemischt“: drawn when the page opens, kept while it
  // is in view — also across the refresh underneath (keepOrPick).
  const drawnRef = useRef(null);
  const preview = useMemo(() => {
    drawnRef.current = keepOrPick(drawnRef.current, friendList || [], FRIENDS_SHOWN);
    return drawnRef.current;
  }, [friendList]);

  // A real history entry: back (Android's key, the swipe, the arrow) returns
  // to the page with the sections.
  const openAll = () => {
    const sp = new URLSearchParams(searchParams);
    sp.set('view', 'all');
    navigate({ pathname: location.pathname, search: `?${sp.toString()}` }, { state: { fromFriendsHub: true } });
  };
  // Opened by a link or a reload there is no entry of ours to go back to —
  // then the view is simply dropped from the URL.
  const closeAll = () => {
    if (location.state?.fromFriendsHub) { navigate(-1); return; }
    setSearchParams((prev) => {
      const sp = new URLSearchParams(prev);
      sp.delete('view');
      return sp;
    }, { replace: true });
  };

  // „Freund entfernen“: the row leaves, and that person may be suggested again.
  const onRemoved = useCallback((friendId) => {
    setFriendList((prev) => (prev || []).filter((f) => f.friend_id !== friendId));
    loadPeople();
  }, [loadPeople]);
  const closeMenu = useCallback(() => setMenuFriend(null), []);

  // /friends?tab=pending lands here with ?show=requests: bring „Anfragen“
  // into view once the page stands, then drop the parameter.
  const focusRequests = searchParams.get('show') === 'requests';
  const ready = friendList !== null && pending !== null;
  useEffect(() => {
    if (!focusRequests || !ready) return;
    document.getElementById('fh-requests')?.scrollIntoView?.({ block: 'start' });
    setSearchParams((prev) => {
      const sp = new URLSearchParams(prev);
      sp.delete('show');
      return sp;
    }, { replace: true });
  }, [focusRequests, ready, setSearchParams]);

  let body;
  // Wait for the „Wo gehen deine Freunde hin?“ strip too: it used to pop in
  // above the list a moment later and push everything down (test video
  // 02.12.2026). loadGoing always settles — a failure is an empty list.
  if (friendList === null || going === null) {
    body =<div className="explore-loading"><div className="explore-spinner" /></div>;
  } else if (showAll) {
    // The whole list — the page as it was before 17.11.2026.
    body = friendList.length === 0 ? <EmptyFriends /> : (
      <ul className="ef-friends-list">
        {friendList.map(f => (
          <PersonRow
            key={f.friend_id}
            person={{ id: f.friend_id, name: f.name, age: f.age, avatar_url: f.avatar_url }}
            // The city only — „Wien“, not now „Wien“ and now „Wien,
            // Österreich“ — and every row has the line, empty or not, so the
            // rows are built alike (test video 30.11.2026).
            sub={firstPlacePart(f.location) || ' '}
            action={(
              <button
                type="button"
                className="fh-row-menu"
                onClick={() => setMenuFriend(f)}
                aria-haspopup="dialog"
                aria-label={t('explore.friends.rowMenu', { name: f.name })}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="5" cy="12" r="1.9" /><circle cx="12" cy="12" r="1.9" /><circle cx="19" cy="12" r="1.9" />
                </svg>
              </button>
            )}
          />
        ))}
      </ul>
    );
  } else {
    body = (
      <div className="fh">
        <FriendRequests pending={pending || []} sent={sent} onAccepted={onAccepted} />

        <FriendsGoing cards={going} setCards={setGoing} />

        <section className="fh-section" aria-labelledby="fh-friends-title">
          <div className="fh-head">
            <h3 className="fh-title" id="fh-friends-title">{t('explore.friends.yourFriends')}</h3>
            {friendList.length > 0 && (
              <button type="button" className="fh-see-all" onClick={openAll}>{t('explore.friends.seeAll')}</button>
            )}
          </div>
          {friendList.length === 0 ? <EmptyFriends withText={people?.has_shared !== false} /> : (
            <ul className="fh-friends">
              {preview.map(f => (
                <li key={f.friend_id}>
                  <button type="button" className="fh-friend" onClick={() => navigate(`/user/${f.friend_id}`)}>
                    <span className="fh-friend-av">
                      {f.avatar_url
                        ? <img src={thumbUrl(f.avatar_url)} alt="" loading="lazy" decoding="async"
                            className="img-shimmer" onLoad={markLoaded} onError={markLoaded} />
                        : <span>{(f.name || '?')[0].toUpperCase()}</span>}
                    </span>
                    <span className="fh-friend-main">
                      <UserName className="fh-friend-name" name={f.name} age={f.age} />
                      <span className="fh-friend-chevron"><Chevron /></span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <PeopleYouMayKnow data={people} setData={setPeople} actions={actions} />
      </div>
    );
  }

  return (
    <div className="ef-friends">
      <div className="ef-friends-head">
        <div className="fh-heading">
          {showAll && (
            <button type="button" className="fh-back" onClick={closeAll} aria-label={t('common.back')}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </button>
          )}
          <h2 className="ef-friends-title">{t('explore.friends.title')}</h2>
        </div>
        {/* A person with a plus (Tina 17.11.2026): „damit man ihn nicht mit dem
            großen Plus unten verwechselt“. Opens the same sheet as before. */}
        <button type="button" className="ef-friends-add" onClick={openSheet} aria-label={t('explore.friends.addTitle')}>
          <svg className="fh-add-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="9.5" cy="8" r="3.4" />
            <path d="M3 19.2c.6-3.3 3.1-5.1 6.5-5.1 1.5 0 2.8.35 3.9 1" />
            <path d="M18.2 13.6v6.2M15.1 16.7h6.2" />
          </svg>
        </button>
      </div>
      <FriendSearch onAccepted={onAccepted} onRequested={loadSent}>{body}</FriendSearch>
      {actions.limitModal}
      {menuFriend && <FriendMenuSheet friend={menuFriend} onClose={closeMenu} onRemoved={onRemoved} />}
      {sheetOpen && (
        <AddFriendsSheet
          suggestions={suggestions}
          setSuggestions={setSuggestions}
          onAccepted={onAccepted}
          onRequested={loadSent}
          onClose={closeSheet}
        />
      )}
    </div>
  );
}

export default FriendsTab;
