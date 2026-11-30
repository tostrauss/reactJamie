import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { friends as friendsApi } from '../utils/api';
import { useToast } from '../context/ToastContext';
import { removePendingFriend, refreshPendingFriends } from '../utils/friendRequests';
import { PersonRow } from './FriendSearch';

// „Anfragen“ on the Friends page, right under the search (UI-Paket
// 30.11.2026). Friend requests are answered here now — the profile's
// „Freunde & Anfragen“ row and the old /friends page are gone. They also stay
// in Chats → Anfragen; both read GET /friends/requests/pending, and what is
// answered here leaves the shared list (utils/friendRequests.js) at once, so
// the two places and the footer bar's dot never disagree.
//
//   · incoming: picture, name with the age, one line, „Annehmen“ and a
//     decline button; at most three rows, „Alle anzeigen“ opens the rest;
//   · „Gesendet“: a row to unfold at the end — the own open requests, each
//     „Ausstehend“. It is there without anything incoming, too.
//
// Nothing incoming and nothing sent: no block at all.

/** Incoming requests shown before „Alle anzeigen“. */
export const REQUESTS_SHOWN = 3;

const ClockIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
  </svg>
);

export function FriendRequests({ pending, sent, onAccepted }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [busyId, setBusyId] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [sentOpen, setSentOpen] = useState(false);

  // 404 = the request is no longer open: answered on another device, expired
  // after 30 days, or the sender is gone. The row leaves, the list is read
  // again, and the message is the one of the chats' deck — both places react
  // the same (Tobi 30.11.2026). Never the server's English text.
  const goneOr = (err, r, errorKey) => {
    if (err?.response?.status === 404) {
      removePendingFriend(r.id);
      refreshPendingFriends();
      toast.error(t('chat.list.toast.requestGone'));
      return;
    }
    toast.error(t(errorKey));
  };

  const accept = async (r) => {
    setBusyId(r.id);
    try {
      await friendsApi.respondRequest(r.id, 'accept');
      removePendingFriend(r.id);
      toast.success(t('chat.list.toast.friendAccepted', { name: r.requester_name }));
      onAccepted?.();
    } catch (err) {
      goneOr(err, r, 'chat.list.toast.requestAcceptError');
    } finally {
      setBusyId(null);
    }
  };

  const decline = async (r) => {
    setBusyId(r.id);
    try {
      await friendsApi.respondRequest(r.id, 'reject');
      removePendingFriend(r.id);
      // Undoable, as in the chats' deck and on the old page (Tobi 31.07.2026).
      toast.showUndo(
        t('chat.list.toast.friendDeclined', { name: r.requester_name }),
        async () => {
          try {
            await friendsApi.respondRequest(r.id, 'undo');
          } catch {
            toast.error(t('chat.list.toast.requestDeclineError'));
            return;
          }
          // The restored row comes back from the server (new updated_at).
          refreshPendingFriends();
          toast.success(t('common.restored'));
        },
        t('common.undo'),
      );
    } catch (err) {
      goneOr(err, r, 'chat.list.toast.requestDeclineError');
    } finally {
      setBusyId(null);
    }
  };

  if (!pending.length && !sent.length) return null;

  const shown = expanded ? pending : pending.slice(0, REQUESTS_SHOWN);

  return (
    <section className="fh-section fh-req" id="fh-requests" aria-label={t('explore.friends.requestsTitle')}>
      {pending.length > 0 && (
        <>
          <div className="fh-head fh-req-head">
            <h3 className="fh-title">{t('explore.friends.requestsTitle')}</h3>
            <span className="fh-req-count">{pending.length}</span>
          </div>
          <ul className="ef-friends-list fh-req-list">
            {shown.map((r) => (
              <PersonRow
                key={r.id}
                person={{ id: r.requester_id, name: r.requester_name, age: r.requester_age, avatar_url: r.requester_avatar }}
                sub={r.requester_bio || r.requester_location}
                action={(
                  <span className="fh-req-actions">
                    <button
                      type="button"
                      className="ef-friends-btn ef-friends-btn--primary"
                      disabled={busyId === r.id}
                      onClick={() => accept(r)}
                    >
                      {t('explore.friends.btnAccept')}
                    </button>
                    <button
                      type="button"
                      className="fh-req-decline"
                      disabled={busyId === r.id}
                      onClick={() => decline(r)}
                      aria-label={t('explore.friends.declineAria', { name: r.requester_name })}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                           strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </span>
                )}
              />
            ))}
          </ul>
          {pending.length > REQUESTS_SHOWN && (
            <button type="button" className="fh-see-all fh-req-more" onClick={() => setExpanded((v) => !v)}>
              {t(expanded ? 'explore.friends.requestsShowLess' : 'explore.friends.requestsShowAll')}
            </button>
          )}
        </>
      )}

      {sent.length > 0 && (
        <>
          <button
            type="button"
            className={`fh-sent-toggle${sentOpen ? ' is-open' : ''}`}
            aria-expanded={sentOpen}
            aria-controls="fh-sent-list"
            onClick={() => setSentOpen((v) => !v)}
          >
            <span className="fh-sent-label">{t('explore.friends.sentTitle')}</span>
            <span className="fh-sent-count">{sent.length}</span>
            <svg className="fh-sent-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
          {sentOpen && (
            <ul className="ef-friends-list fh-sent-list" id="fh-sent-list">
              {sent.map((r) => (
                <PersonRow
                  key={r.id}
                  person={{ id: r.addressee_id, name: r.addressee_name, age: r.addressee_age, avatar_url: r.addressee_avatar }}
                  action={(
                    <span className="ef-friends-btn ef-friends-btn--done">
                      <ClockIcon />
                      {t('explore.friends.sentPending')}
                    </span>
                  )}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

export default FriendRequests;
