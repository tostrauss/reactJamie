import { describe, it, expect, vi, beforeEach } from 'vitest';

// GET /api/admin/ops-status (B03, Tobi 09.12.2026): the „Betrieb" card. Only
// yes/no and numbers — a secret VALUE in the answer would be a leak.
process.env.NODE_ENV = 'test';

const pool = { query: vi.fn(), options: { max: 50 }, totalCount: 7, idleCount: 5, waitingCount: 0 };
vi.mock('../../src/config/database.js', () => ({ default: pool }));
vi.mock('../../src/config/redis.js', () => ({ redisClient: null, redisSubscriber: null, REDIS_REQUIRED: false }));
vi.mock('../../src/jobs/backup.js', () => ({
  isBackupConfigured: () => false, missingBackupEnv: () => ['A', 'B'], listBackupObjects: vi.fn(), DB_BACKUP_PREFIX: 'db/',
}));
vi.mock('../../src/controllers/pushController.js', () => ({ isApnsReady: vi.fn(async () => false) }));

const { getOpsStatus, evaluateChecks } = await import('../../src/controllers/adminOpsController.js');

const run = async () => {
  const res = { body: null, json(o) { res.body = o; return res; } };
  await getOpsStatus({}, res);
  return res.body;
};

const SECRETS = {
  SENTRY_DSN: 'https://secret-dsn@sentry.example/1', RESEND_API_KEY: 're_secret_key',
  VAPID_PUBLIC_KEY: 'vapid-pub-secret', VAPID_PRIVATE_KEY: 'vapid-priv-secret',
  OPENAI_API_KEY: 'sk-secret', SIGHTENGINE_API_USER: 'se-user-secret', SIGHTENGINE_API_SECRET: 'se-secret',
  FRONTEND_URL: 'https://app.secret-host.example',
};

beforeEach(() => {
  for (const k of [...Object.keys(SECRETS), 'ALLOWED_COUNTRIES', 'PAYMENTS_ENABLED']) delete process.env[k];
  pool.query.mockReset().mockResolvedValue({ rows: [{ max_connections: '100' }] });
});

describe('getOpsStatus', () => {
  it('reports numbers and flags, and flags what is missing', async () => {
    const s = await run();
    expect(s.pool).toEqual({ max: 50, total: 7, idle: 5, waiting: 0, dbMaxConnections: 100 });
    expect(s.redis).toEqual({ configured: false, connected: false, required: false });
    expect(s.checks).toEqual(expect.arrayContaining([
      'REDIS_MISSING', 'REDIS_NOT_REQUIRED', 'APNS_OFF', 'VAPID_OFF', 'SENTRY_OFF', 'RESEND_OFF', 'BACKUP_OFF',
    ]));
    expect(s.ok).toBe(false);
    expect(s.payments.master).toBe(false);
  });

  it('never leaks a secret value', async () => {
    Object.assign(process.env, SECRETS);
    const s = await run();
    const json = JSON.stringify(s);
    for (const v of Object.values(SECRETS)) expect(json).not.toContain(v);
    expect(s.sentry).toBe(true);
    expect(s.push.vapid).toBe(true);
    expect(s.moderation).toEqual({ image: true, text: true });
  });

  it('still answers when SHOW max_connections is refused', async () => {
    pool.query.mockRejectedValue(new Error('permission denied'));
    const s = await run();
    expect(s.pool.dbMaxConnections).toBeNull();
    expect(s.checks).not.toContain('POOL_EXCEEDS_DB');
  });
});

describe('evaluateChecks', () => {
  const base = {
    redis: { configured: true, connected: true, required: true },
    pool: { max: 50, waiting: 0, dbMaxConnections: 100 },
    push: { apnsReady: true, vapid: true }, moderation: { image: true, text: true },
    sentry: true, email: { resendKey: true, frontendUrl: true }, backup: { configured: true },
  };
  it('is empty when everything is fine', () => expect(evaluateChecks(base)).toEqual([]));
  it('warns when the pool leaves no reserve in the database', () => {
    expect(evaluateChecks({ ...base, pool: { max: 95, waiting: 0, dbMaxConnections: 100 } })).toContain('POOL_EXCEEDS_DB');
  });
  it('warns when queries wait for a connection and when Redis is down', () => {
    const c = evaluateChecks({ ...base, pool: { max: 50, waiting: 3, dbMaxConnections: 100 }, redis: { configured: true, connected: false, required: true } });
    expect(c).toEqual(expect.arrayContaining(['POOL_WAITING', 'REDIS_DOWN']));
  });
});
