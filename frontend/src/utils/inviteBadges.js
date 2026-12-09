// Abzeichen für Einladungen (B18, Tobi 09.12.2026) — die Belohnung ohne Boosts.
// Einladungen bringen keine Credits (REFERRAL_CREDITS_ENABLED = false, Tina
// 24.06.2026); die Stufen werden beim Lesen aus referral_codes.used_count
// abgeleitet, nichts wird gespeichert (wie die Anwesenheits-Abzeichen).
export const INVITE_TIERS = [
  { n: 1, emoji: '🤝' },
  { n: 5, emoji: '🎉' },
  { n: 10, emoji: '🌟' },
];

/** Alle Stufen mit `earned`, plus die nächste noch offene (oder null). */
export function inviteBadges(count) {
  const used = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const tiers = INVITE_TIERS.map((tier) => ({ ...tier, earned: used >= tier.n }));
  const next = tiers.find((tier) => !tier.earned) || null;
  return { tiers, next, used };
}
