import { useTranslation } from 'react-i18next';
import { inviteBadges } from '../utils/inviteBadges';

// Die Abzeichen-Reihe unter dem Einladungslink (B18, Tobi 09.12.2026).
export default function InviteBadges({ count }) {
  const { t } = useTranslation();
  const { tiers, next, used } = inviteBadges(count);
  return (
    <div className="invite-badges" data-testid="invite-badges">
      <h4 className="settings-hint invite-badges-title">{t('invite.badges.title')}</h4>
      <ul className="invite-badges-row">
        {tiers.map((tier) => (
          <li
            key={tier.n}
            className={`invite-badge${tier.earned ? ' is-earned' : ''}`}
            data-testid={`invite-badge-${tier.n}`}
            aria-label={t(tier.earned ? 'invite.badges.earnedAria' : 'invite.badges.lockedAria', {
              name: t(`invite.badges.name${tier.n}`), n: tier.n,
            })}
          >
            <span className="invite-badge-emoji" aria-hidden="true">{tier.emoji}</span>
            <span className="invite-badge-name">{t(`invite.badges.name${tier.n}`)}</span>
            <span className="invite-badge-step">
              {tier.earned ? t('invite.badges.done') : t('invite.badges.stepFmt', { n: tier.n })}
            </span>
          </li>
        ))}
      </ul>
      {next && (
        <p className="settings-hint">{t('invite.badges.toNext', { count: next.n - used, emoji: next.emoji })}</p>
      )}
    </div>
  );
}
