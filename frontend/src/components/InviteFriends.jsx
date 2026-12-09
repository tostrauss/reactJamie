import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { boost as boostApi } from '../utils/api';
import { shareLink } from '../utils/share';
import { buildInviteUrl } from '../utils/referral';
import { useToast } from '../context/ToastContext';
import InviteBadges from './InviteBadges';

// B06 (Tobi, 09.12.2026): eigener Einladungslink samt Zähler in den Einstellungen.
// Nutzt /boost/credits (liefert referral_code + referral_used); Credits werden
// nicht gezeigt, Einladungen bringen keine (Tina 24.06.2026).
export default function InviteFriends() {
  const { t } = useTranslation();
  const toast = useToast();
  const [info, setInfo] = useState(null);

  useEffect(() => {
    let alive = true;
    boostApi.getCredits()
      .then((res) => { if (alive) setInfo(res.data); })
      .catch(() => { /* Karte bleibt einfach weg */ });
    return () => { alive = false; };
  }, []);

  if (!info?.referral_code) return null;

  const count = info.referral_used || 0;
  const url = buildInviteUrl(info.referral_code);

  const handleShare = async () => {
    const result = await shareLink({
      title: t('invite.shareTitle'),
      text: t('invite.shareText'),
      url,
    });
    if (result === 'copied') toast.success(t('invite.copied'));
    else if (result === 'failed') toast.error(t('invite.failed'));
  };

  return (
    <div className="settings-section" data-testid="invite-friends">
      <h3 className="settings-section-title">{t('invite.title')}</h3>
      <p className="settings-hint">{t('invite.intro')}</p>
      <p className="settings-hint">
        {t('invite.codeLabel')}: <strong>{info.referral_code}</strong>
      </p>
      <p className="settings-hint">{t('invite.count', { count })}</p>
      <button type="button" className="btn btn-primary" onClick={handleShare}>
        {t('invite.share')}
      </button>
      <InviteBadges count={count} />
    </div>
  );
}
