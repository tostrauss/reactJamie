import { useCallback, useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { inviteHintApi } from '../utils/api';
import { shareLink } from '../utils/share';
import { buildInviteUrl } from '../utils/referral';
import { useToast } from '../context/ToastContext';
import '../styles/post-event.css';

// „Freunde einladen“ nach dem ersten besuchten Treffen (B18, Tobi 09.12.2026).
// Einmalig: jeder Ausgang (Teilen, „Nicht mehr zeigen“, Esc) schreibt das
// Schließen auf den Server (POST …/invite-hint/dismiss, nie abgewartet) — nicht
// nur in safeStorage, damit der Hinweis auch auf einem neuen Gerät wegbleibt.
// Als Belohnung gibt es ein Abzeichen, keine Boosts (Tina 24.06.2026).
export default function InviteHintSheet({ hint, onClose }) {
  const { t } = useTranslation();
  const toast = useToast();
  const titleId = useId();
  const cardRef = useRef(null);
  const code = hint?.referral_code;

  const dismiss = useCallback(() => {
    // Fire and forget: closing must never wait for, or fail on, the network.
    Promise.resolve().then(() => inviteHintApi.dismiss()).catch(() => {});
    onClose?.();
  }, [onClose]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dismiss]);

  useEffect(() => { cardRef.current?.focus(); }, []);

  if (!code) return null;

  const share = async () => {
    const result = await shareLink({
      title: t('invite.shareTitle'),
      text: t('invite.shareText'),
      url: buildInviteUrl(code),
    });
    if (result === 'copied') toast.success(t('invite.copied'));
    else if (result === 'failed') { toast.error(t('invite.failed')); return; }
    dismiss();
  };

  return (
    <div className="pe-nudge-backdrop" role="presentation">
      <div ref={cardRef} className="pe-nudge-card pe-invite" role="dialog" aria-modal="true"
           aria-labelledby={titleId} tabIndex={-1} data-testid="invite-hint">
        <h2 id={titleId} className="pe-nudge-title">{t('inviteHint.title')}</h2>
        <p className="pe-nudge-body">{t('inviteHint.body')}</p>
        <button type="button" className="pe-nudge-cta" onClick={share}>{t('invite.share')}</button>
        <button type="button" className="pe-invite-never" onClick={dismiss}>{t('inviteHint.never')}</button>
      </div>
    </div>
  );
}
