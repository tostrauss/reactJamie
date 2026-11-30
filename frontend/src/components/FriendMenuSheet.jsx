import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { friends as friendsApi } from '../utils/api';
import { useToast } from '../context/ToastContext';

// The menu of a row in the whole friends list (UI-Paket 30.11.2026):
// „Nachricht senden“ and „Freund entfernen“. Removing asks first, in the
// sheet itself — on the old /friends page the × sat right beside the message
// button and people unfriended by accident (Tina 27.07.2026).
export function FriendMenuSheet({ friend, onClose, onRemoved }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const remove = async () => {
    setBusy(true);
    try {
      await friendsApi.remove(friend.friend_id);
    } catch (err) {
      // 404: the friendship is already gone (removed on another device, or by
      // the other person) — the row leaves the list all the same.
      if (err?.response?.status !== 404) {
        toast.error(t('explore.friends.removeError'));
        setBusy(false);
        return;
      }
    }
    toast.success(t('explore.friends.removed'));
    onRemoved(friend.friend_id);
    onClose();
  };

  return (
    <div className="afs-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="afs-sheet fh-menu" role="dialog" aria-modal="true" aria-label={friend.name}>
        <div className="afs-handle" aria-hidden="true" />
        <div className="afs-head">
          <h2 className="afs-title fh-menu-title">{friend.name}</h2>
          <button type="button" className="afs-close" onClick={onClose} aria-label={t('explore.friends.close')}>✕</button>
        </div>
        {asking ? (
          <>
            <p className="fh-menu-ask">{t('explore.friends.removeConfirm', { name: friend.name })}</p>
            <div className="fh-menu-actions">
              <button type="button" className="fh-menu-btn" disabled={busy} onClick={() => setAsking(false)}>
                {t('common.cancel')}
              </button>
              <button type="button" className="fh-menu-btn fh-menu-btn--danger" disabled={busy} onClick={remove}>
                {t('explore.friends.removeConfirmBtn')}
              </button>
            </div>
          </>
        ) : (
          <ul className="fh-menu-list">
            <li>
              <button type="button" className="fh-menu-item" onClick={() => navigate(`/dm/${friend.friend_id}`)}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                     strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
                </svg>
                {t('explore.friends.menuMessage')}
              </button>
            </li>
            <li>
              <button type="button" className="fh-menu-item fh-menu-item--danger" onClick={() => setAsking(true)}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                     strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="9.5" cy="8" r="3.4" />
                  <path d="M3 19.2c.6-3.3 3.1-5.1 6.5-5.1 1.5 0 2.8.35 3.9 1" />
                  <path d="M15.4 16.7h6" />
                </svg>
                {t('explore.friends.menuRemove')}
              </button>
            </li>
          </ul>
        )}
      </div>
    </div>
  );
}

export default FriendMenuSheet;
