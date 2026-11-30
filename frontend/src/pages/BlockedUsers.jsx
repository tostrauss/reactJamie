import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { friends } from '../utils/api';
import { thumbUrl } from '../utils/images';
import { eventDateLocale } from '../utils/eventDate';
import { useToast } from '../context/ToastContext';
import { useNetwork } from '../context/NetworkContext';
import { UserName } from '../components/UserName';
import '../styles/explore.css';
import '../styles/blocked-users.css';

// Einstellungen → Blockierte Nutzer, rebuilt 30.11.2026 (UI-Paket aus Tobis
// Testvideo). The head is the settings page's, each row the friends list's
// (PersonRow in FriendSearch.jsx) with „Blockiert am 30.11.“ under the name.
// The name is NOT a link: a blocked person's profile always answers 404.
//
// „Aufheben“ takes the row away at once; once the server has confirmed, a
// toast offers „Rückgängig“ for 6 s, which blocks again and puts the row
// back where it was. A failed unblock brings the row back with the server's
// own text; a 404 means it was already lifted elsewhere — done all the same.
// Several unblocks may run at once, each person's own request guarded
// against a second tap. The list reloads when the page becomes visible again
// and when the network returns; offline the buttons are locked.

const SKELETON_ROWS = 3;
const UNDO_MS = 6000;

// The server's order (GET /friends/blocked): newest block first, the newer
// row on a tie. A row that comes back is put where this order says, so it
// lands in its old place even when other rows came or went in between.
const blockedTime = (person) => {
  const ms = Date.parse(person?.blocked_at);
  return Number.isFinite(ms) ? ms : -Infinity;
};
const comesBefore = (a, b) => {
  const ta = blockedTime(a);
  const tb = blockedTime(b);
  if (ta !== tb) return ta > tb;
  return (a.friendship_id || 0) > (b.friendship_id || 0);
};
const putBack = (rows, person) => {
  if (rows.some(u => u.id === person.id)) return rows;
  const at = rows.findIndex(u => comesBefore(person, u));
  return at === -1 ? [...rows, person] : [...rows.slice(0, at), person, ...rows.slice(at)];
};
const without = (rows, person) => rows.filter(u => u.id !== person.id);

// „30.11.“ — with the year once the block is from an earlier one.
const blockedOnDate = (iso, language) => {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return null;
  const options = { day: '2-digit', month: '2-digit' };
  if (date.getFullYear() !== new Date().getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString(eventDateLocale(language), options);
};

function Avatar({ person }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className="ef-friends-av" aria-hidden="true">
      {person.avatar_url && !broken
        ? <img src={thumbUrl(person.avatar_url)} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
        : <span>{Array.from(person.name || '?')[0].toUpperCase()}</span>}
    </span>
  );
}

const StateIcon = ({ children }) => (
  <div className="ef-friends-empty-icon" aria-hidden="true">
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  </div>
);

export default function BlockedUsers() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const { isOnline } = useNetwork();

  const [list, setList] = useState(null); // null until the first answer
  const [failed, setFailed] = useState(false);
  // Ids with a request in flight (unblock, or blocking again after
  // „Rückgängig“). The ref answers a second tap before React re-renders.
  const [busy, setBusy] = useState(() => new Set());
  const busyRef = useRef(new Set());
  // Bumped when an unblock/block starts and when it ends: a list fetched
  // across such a change may predate it and is not applied.
  const changes = useRef(0);
  const startedLoad = useRef(0);
  const appliedLoad = useRef(0);
  const hasList = useRef(false);

  const setBusyFor = (id, on) => {
    const next = new Set(busyRef.current);
    if (on) next.add(id); else next.delete(id);
    busyRef.current = next;
    setBusy(next);
  };

  // silent: a refresh behind what is on screen (page visible again, back
  // online) — no skeleton, and a failure keeps the list as it is.
  const load = useCallback(async ({ silent = false } = {}) => {
    const seq = ++startedLoad.current;
    const changesAtStart = changes.current;
    if (!silent) setFailed(false);
    try {
      const res = await friends.getBlocked();
      if (seq < appliedLoad.current) return; // a newer answer is already shown
      if (changesAtStart !== changes.current || busyRef.current.size > 0) return;
      appliedLoad.current = seq;
      hasList.current = true;
      setList(Array.isArray(res.data) ? res.data : []);
      setFailed(false);
    } catch {
      // Never the empty text for a list that could not be loaded. Only the
      // newest load decides, and only while there is no list to keep.
      if (seq === startedLoad.current && !hasList.current) setFailed(true);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') load({ silent: true }); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  const wasOnline = useRef(isOnline);
  useEffect(() => {
    if (isOnline && !wasOnline.current) load({ silent: true });
    wasOnline.current = isOnline;
  }, [isOnline, load]);

  // „Rückgängig“: block again and put the row back in its old place. Still
  // works after the page was left — the toast outlives it, the request too.
  const blockAgain = async (person) => {
    if (busyRef.current.has(person.id)) return;
    changes.current += 1;
    setBusyFor(person.id, true);
    setList(prev => putBack(prev || [], person));
    try {
      await friends.block(person.id);
    } catch (err) {
      setList(prev => without(prev || [], person));
      toast.error(err?.response?.data?.error || t('blockedUsers.unblockError'));
    } finally {
      setBusyFor(person.id, false);
      changes.current += 1;
    }
  };

  const unblock = async (person) => {
    if (!isOnline || busyRef.current.has(person.id)) return;
    changes.current += 1;
    setBusyFor(person.id, true);
    setList(prev => without(prev || [], person));
    let lifted = false;
    try {
      await friends.unblock(person.id);
      lifted = true;
    } catch (err) {
      if (err?.response?.status === 404) {
        lifted = true; // already lifted (another device) — the goal is reached
      } else {
        setList(prev => putBack(prev || [], person));
        toast.error(err?.response?.data?.error || t('blockedUsers.unblockError'));
      }
    } finally {
      setBusyFor(person.id, false);
      changes.current += 1;
    }
    if (lifted) {
      toast.showUndo(t('blockedUsers.unblocked'), () => blockAgain(person), t('common.undo'), UNDO_MS);
    }
  };

  // Settings is where the page is opened from; a cold start right on
  // /blocked has no history to go back to.
  const goBack = () => (location.key !== 'default' ? navigate(-1) : navigate('/settings'));

  const language = i18n.resolvedLanguage || i18n.language;

  let content;
  if (failed) {
    content = (
      <div className="ef-friends-empty bu-state" role="alert">
        <StateIcon>
          <circle cx="12" cy="12" r="9" /><path d="M12 7.5v5" /><path d="M12 16.2h.01" />
        </StateIcon>
        <p className="ef-friends-empty-title">{t('blockedUsers.loadError')}</p>
        {!isOnline && <p className="ef-friends-empty-text">{t('app.connection.offline')}</p>}
        <button type="button" className="ef-friends-btn ef-friends-btn--primary bu-retry"
                onClick={() => load()} disabled={!isOnline}>
          {t('blockedUsers.retry')}
        </button>
      </div>
    );
  } else if (list === null) {
    content = (
      <>
        <ul className="ef-friends-list bu-list" aria-hidden="true">
          {Array.from({ length: SKELETON_ROWS }, (_, i) => (
            <li key={i} className="ef-friends-row bu-row">
              <div className="skeleton skeleton-avatar bu-skel-av" />
              <div className="ef-friends-info">
                <div className="skeleton skeleton-line bu-skel-name" />
                <div className="skeleton skeleton-line skeleton-line--sub bu-skel-sub" />
              </div>
              <div className="skeleton bu-skel-btn" />
            </li>
          ))}
        </ul>
        <p className="sr-only" role="status">{t('common.loading')}</p>
      </>
    );
  } else if (list.length === 0) {
    content = (
      <div className="ef-friends-empty bu-state">
        <StateIcon>
          <path d="M12 3l7 3v5c0 4.5-3 8.2-7 9.5-4-1.3-7-5-7-9.5V6l7-3z" /><path d="M9 12l2 2 4-4" />
        </StateIcon>
        <p className="ef-friends-empty-title">{t('blockedUsers.empty')}</p>
        <p className="ef-friends-empty-text">{t('blockedUsers.emptyText')}</p>
      </div>
    );
  } else {
    content = (
      <>
        <p className="bu-intro">{t('blockedUsers.subtitle')}</p>
        <ul className="ef-friends-list bu-list">
          {list.map(person => {
            const date = blockedOnDate(person.blocked_at, language);
            const pending = busy.has(person.id);
            return (
              <li key={person.id} className="ef-friends-row bu-row">
                <Avatar key={person.avatar_url || ''} person={person} />
                <span className="ef-friends-info">
                  <UserName className="ef-friends-name" name={person.name} age={person.age} />
                  {date && <span className="ef-friends-bio">{t('blockedUsers.blockedOn', { date })}</span>}
                </span>
                <button
                  type="button"
                  className="ef-friends-btn ef-friends-btn--friends bu-unblock"
                  onClick={() => unblock(person)}
                  disabled={!isOnline || pending}
                  aria-busy={pending || undefined}
                  aria-label={t('blockedUsers.unblockAria', { name: person.name || '?' })}
                >
                  {t('blockedUsers.unblock')}
                </button>
              </li>
            );
          })}
        </ul>
      </>
    );
  }

  return (
    <div className="settings-page">
      <div className="settings-header">
        <button type="button" className="settings-back" onClick={goBack} aria-label={t('common.back')}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <h1 className="settings-title">{t('blockedUsers.title')}</h1>
      </div>
      <div className="settings-body">
        {content}
      </div>
    </div>
  );
}
