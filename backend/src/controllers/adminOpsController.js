// backend/src/controllers/adminOpsController.js
//
// GET /api/admin/ops-status — „ist die Produktion für 10.000 Nutzer bereit?"
// ohne Railway-Zugang (Tobi 09.12.2026, B03). Nur Ja/Nein und Zahlen: NIEMALS
// Werte von Secrets, Schlüsseln oder URLs. Die Sollwerte und was bei „falsch"
// passiert stehen in .claude/gehirn/betrieb.md.
import db from '../config/database.js';
import { redisClient, REDIS_REQUIRED } from '../config/redis.js';
import { isModerationEnabled, isTextModerationEnabled } from '../config/moderation.js';
import { isBackupConfigured, missingBackupEnv } from '../jobs/backup.js';
import { isApnsReady } from './pushController.js';
import {
  paymentsEnabled, iosIapEnabled, playBillingEnabled,
  STRIPE_SUBSCRIPTION_PURCHASES_ENABLED, BOOST_SINGLE_PURCHASES_ENABLED,
} from '../config/features.js';

const set = (name) => Boolean((process.env[name] || '').trim());

// Reserve für Admin-Zugriffe, Migrationen und Railway selbst (betrieb.md).
const DB_RESERVE = 10;

/** Pure: turns the collected facts into warning codes (frontend: admin.ops.checks.CODE). */
export const evaluateChecks = (s) => {
  const checks = [];
  if (!s.redis.configured) checks.push('REDIS_MISSING');
  else if (!s.redis.connected) checks.push('REDIS_DOWN');
  if (!s.redis.configured && !s.redis.required) checks.push('REDIS_NOT_REQUIRED');
  if (s.pool.dbMaxConnections && s.pool.max > s.pool.dbMaxConnections - DB_RESERVE) checks.push('POOL_EXCEEDS_DB');
  if (s.pool.waiting > 0) checks.push('POOL_WAITING');
  if (!s.push.apnsReady) checks.push('APNS_OFF');
  if (!s.push.vapid) checks.push('VAPID_OFF');
  if (!s.moderation.image) checks.push('IMAGE_MODERATION_OFF');
  if (!s.moderation.text) checks.push('TEXT_MODERATION_OFF');
  if (!s.sentry) checks.push('SENTRY_OFF');
  if (!s.email.resendKey) checks.push('RESEND_OFF');
  if (!s.email.frontendUrl) checks.push('FRONTEND_URL_MISSING');
  if (!s.backup.configured) checks.push('BACKUP_OFF');
  return checks;
};

export const getOpsStatus = async (_req, res) => {
  const pool = {
    max: db.options?.max ?? null,
    total: db.totalCount ?? 0,
    idle: db.idleCount ?? 0,
    waiting: db.waitingCount ?? 0,
    dbMaxConnections: null,
  };
  try {
    const { rows } = await db.query('SHOW max_connections');
    const n = parseInt(rows?.[0]?.max_connections, 10);
    if (Number.isFinite(n)) pool.dbMaxConnections = n;
  } catch {
    // Managed DBs may refuse SHOW — the card then says „unbekannt", not an error.
  }

  let apnsReady = false;
  try { apnsReady = await isApnsReady(); } catch { /* stays false */ }

  const status = {
    redis: {
      configured: Boolean(redisClient),
      connected: redisClient ? redisClient.status === 'ready' : false,
      required: REDIS_REQUIRED,
    },
    pool,
    push: { apnsReady, vapid: set('VAPID_PUBLIC_KEY') && set('VAPID_PRIVATE_KEY') },
    moderation: { image: isModerationEnabled(), text: isTextModerationEnabled() },
    sentry: set('SENTRY_DSN'),
    email: { resendKey: set('RESEND_API_KEY'), frontendUrl: set('FRONTEND_URL') },
    backup: { configured: isBackupConfigured(), missingCount: missingBackupEnv().length },
    payments: {
      master: paymentsEnabled(),
      ios: iosIapEnabled(),
      play: playBillingEnabled(),
      stripeSubscriptions: STRIPE_SUBSCRIPTION_PURCHASES_ENABLED,
      boostSingle: BOOST_SINGLE_PURCHASES_ENABLED,
    },
    geo: { allowedCountriesSet: set('ALLOWED_COUNTRIES') },
    // Railway kennt keine Replika-Anzahl in der Umgebung — betrieb.md: im
    // Dashboard unter Settings → Deploy nachsehen.
    instance: { replicaIdSet: set('RAILWAY_REPLICA_ID') },
  };
  status.checks = evaluateChecks(status);
  status.ok = status.checks.length === 0;
  status.checkedAt = new Date().toISOString();
  res.json(status);
};
