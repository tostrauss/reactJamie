import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import bcrypt from '@node-rs/bcrypt';

process.env.JWT_SECRET = 'test-secret-key';
process.env.NODE_ENV = 'test';

// ── DB mock ────────────────────────────────────────────────────────────────
vi.mock('../../src/config/database.js', () => ({
  default: { query: vi.fn() }
}));

// ── Sentry mock (no-op in tests) ───────────────────────────────────────────
vi.mock('../../src/config/sentry.js', () => ({
  initSentry: vi.fn(),
  Sentry: { captureException: vi.fn(), setupExpressErrorHandler: vi.fn() }
}));

// ── Redis mock (no Redis in tests) ────────────────────────────────────────
vi.mock('../../src/config/redis.js', () => ({
  redisClient: null,
  redisSubscriber: null
}));

const { default: db } = await import('../../src/config/database.js');
const { register, login, refreshToken, updateProfile, sendEmailCode, completeOnboarding, getProfile } = await import('../../src/controllers/authController.js');

const makeRes = () => {
  const res = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  res.cookie = vi.fn(() => res);
  res.clearCookie = vi.fn(() => res);
  return res;
};

// resetAllMocks clears both call history AND the mockResolvedValueOnce queue
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.resetAllMocks());

// ── register ───────────────────────────────────────────────────────────────
describe('register', () => {
  it('rejects missing date_of_birth', async () => {
    const req = { body: { email: 'a@b.com', password: 'Test1!abc', name: 'Test' } };
    const res = makeRes();
    await register(req, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('Geburtsdatum') }));
  });

  it('rejects users under 18', async () => {
    const req = { body: { email: 'a@b.com', password: 'Test1!abc', name: 'Test', date_of_birth: '2015-01-01' } };
    const res = makeRes();
    await register(req, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('18') }));
  });

  it('rejects weak password (no uppercase)', async () => {
    const req = { body: { email: 'a@b.com', password: 'test1!abc', name: 'Test', date_of_birth: '1990-01-01' } };
    const res = makeRes();
    await register(req, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('Großbuchstabe') }));
  });

  it('rejects weak password (no special char)', async () => {
    const req = { body: { email: 'a@b.com', password: 'Test1abcd', name: 'Test', date_of_birth: '1990-01-01' } };
    const res = makeRes();
    await register(req, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('Sonderzeichen') }));
  });

  it('rejects duplicate email', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 1 }] }); // email exists
    const req = { body: { email: 'exists@b.com', password: 'Test1!abc', name: 'Test', date_of_birth: '1990-01-01' } };
    const res = makeRes();
    await register(req, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('registriert') }));
  });

  it('creates user and returns token on valid input', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })               // email not taken
      .mockResolvedValueOnce({ rows: [{ id: 42 }] })     // INSERT user
      .mockResolvedValueOnce({ rows: [] })               // INSERT boost_credits
      .mockResolvedValueOnce({ rows: [] })               // INSERT referral code
      .mockResolvedValueOnce({ rows: [{ id: 42, email: 'new@b.com', name: 'New', onboarding_completed: false }] }); // SELECT user

    const req = { body: { email: 'new@b.com', password: 'Test1!abc', name: 'New', date_of_birth: '1990-01-01' } };
    const res = makeRes();
    await register(req, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ token: expect.any(String) }));
  });

  // B06 (Tobi, 09.12.2026): Einladungen zählen auch ohne Credits; falscher Code bricht nichts.
  it('zählt eine Einladung ohne Credits zu vergeben und ignoriert unbekannte Codes', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })               // email not taken
      .mockResolvedValueOnce({ rows: [{ id: 43 }] })     // INSERT user
      .mockResolvedValueOnce({ rows: [] })               // INSERT boost_credits
      .mockResolvedValueOnce({ rows: [] })               // INSERT referral code
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })  // UPDATE used_count (Code unbekannt)
      .mockResolvedValueOnce({ rows: [{ id: 43, email: 'r@b.com', name: 'R', onboarding_completed: false }] });

    const req = { body: { email: 'r@b.com', password: 'Test1!abc', name: 'R', date_of_birth: '1990-01-01', referral_code: 'jamie-nope' } };
    const res = makeRes();
    await register(req, res, vi.fn());

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ token: expect.any(String) }));
    const counter = db.query.mock.calls.find(c => /UPDATE referral_codes SET used_count/.test(c[0]));
    expect(counter[1]).toEqual(['jamie-nope', 43]);
    expect(db.query.mock.calls.some(c => /boost_transactions|UPDATE boost_credits/.test(c[0]))).toBe(false);
  });

  // ── Regression: OTP must be bound to /register in production ───────────────
  // Without this gate, /api/auth/register can be called directly with any email
  // (the OTP flow lives only on the frontend), enabling account squatting.
  describe('OTP binding (production)', () => {
    let prevEnv;
    beforeEach(() => { prevEnv = process.env.NODE_ENV; process.env.NODE_ENV = 'production'; });
    afterEach(() => { process.env.NODE_ENV = prevEnv; });

    it('rejects when no recent verified OTP exists for the email', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [] })   // email not taken
        .mockResolvedValueOnce({ rows: [] });  // no verified OTP row

      const req = { body: { email: 'attacker@b.com', password: 'Test1!abc', name: 'Anon', date_of_birth: '1990-01-01' } };
      const res = makeRes();
      await register(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'EMAIL_NOT_VERIFIED' }));
    });

    it('returns 503 when email_verification_codes table is missing (fail-closed)', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [] }); // email not taken
      // OTP check throws 42P01 (undefined_table)
      const tableMissing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
      db.query.mockRejectedValueOnce(tableMissing);

      const req = { body: { email: 'first@b.com', password: 'Test1!abc', name: 'First', date_of_birth: '1990-01-01' } };
      const res = makeRes();
      await register(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('proceeds and consumes the OTP row when a recent verified row exists', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [] })                        // email not taken
        .mockResolvedValueOnce({ rows: [{ id: 77 }] })              // OTP row found
        .mockResolvedValueOnce({ rows: [] })                        // DELETE OTP row
        .mockResolvedValueOnce({ rows: [{ id: 42 }] })              // INSERT user
        .mockResolvedValueOnce({ rows: [] })                        // INSERT boost_credits
        .mockResolvedValueOnce({ rows: [] })                        // INSERT referral
        .mockResolvedValueOnce({ rows: [{ id: 42, email: 'ok@b.com', name: 'Ok', onboarding_completed: false }] }); // SELECT user

      const req = { body: { email: 'ok@b.com', password: 'Test1!abc', name: 'Ok', date_of_birth: '1990-01-01' } };
      const res = makeRes();
      await register(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ token: expect.any(String) }));
      // DELETE call must have happened with the OTP row id — confirms single-use.
      const deleteCall = db.query.mock.calls.find(c =>
        /DELETE FROM email_verification_codes WHERE id/.test(c[0])
      );
      expect(deleteCall).toBeDefined();
      expect(deleteCall[1]).toEqual([77]);
    });
  });
});

// ── login ──────────────────────────────────────────────────────────────────
describe('login', () => {
  it('returns 400 when email or password missing', async () => {
    const res = makeRes();
    await login({ body: { email: 'a@b.com' } }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('returns 401 for unknown email', async () => {
    db.query.mockResolvedValueOnce({ rows: [] }); // user not found
    const res = makeRes();
    await login({ body: { email: 'x@x.com', password: 'Test1!abc' } }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns 401 for wrong password', async () => {
    const hash = await bcrypt.hash('correct', 10);
    db.query.mockResolvedValueOnce({ rows: [{ id: 1, password: hash, login_attempts: 0, locked_until: null, is_active: true }] });
    const res = makeRes();
    await login({ body: { email: 'a@b.com', password: 'wrong' } }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns token on valid credentials', async () => {
    const hash = await bcrypt.hash('Test1!abc', 10);
    db.query
      .mockResolvedValueOnce({ rows: [{ id: 5, password: hash, login_attempts: 0, locked_until: null, is_active: true }] })
      .mockResolvedValueOnce({ rows: [] })  // reset login_attempts
      .mockResolvedValueOnce({ rows: [{ id: 5, email: 'a@b.com', name: 'A', onboarding_completed: true }] }); // SELECT full user
    const res = makeRes();
    await login({ body: { email: 'a@b.com', password: 'Test1!abc' } }, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ token: expect.any(String) }));
  });

  // Regression — email lookup must be case-insensitive so "User@x.com"
  // and "user@x.com" hit the same account.
  it('normalizes email to lowercase before lookup', async () => {
    const hash = await bcrypt.hash('Test1!abc', 10);
    db.query
      .mockResolvedValueOnce({ rows: [{ id: 5, password: hash, login_attempts: 0, locked_until: null, is_active: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 5, email: 'mixed@x.com', name: 'A', onboarding_completed: true }] });
    const res = makeRes();
    await login({ body: { email: 'MiXeD@X.COM', password: 'Test1!abc' } }, res, vi.fn());
    // First query param must be the lowercased form
    expect(db.query.mock.calls[0][1]).toEqual(['mixed@x.com']);
    expect(db.query.mock.calls[0][0]).toContain('LOWER(email)');
  });

  // Regression — unknown emails must run a dummy bcrypt compare so the
  // response time matches a real password-mismatch path. Without this an
  // attacker can sweep email lists by timing.
  it('runs a dummy bcrypt compare on missing user (timing constant)', async () => {
    db.query.mockResolvedValueOnce({ rows: [] }); // user not found
    const t0 = Date.now();
    const res = makeRes();
    await login({ body: { email: 'unknown@x.com', password: 'Test1!abc' } }, res, vi.fn());
    const elapsed = Date.now() - t0;
    expect(res.status).toHaveBeenCalledWith(401);
    // Dummy bcrypt at cost 12 takes 50ms+ even on fast CI hardware.
    // If this drops to a few ms, the timing-attack mitigation was reverted.
    expect(elapsed).toBeGreaterThan(20);
  });

  it('caps password length to block bcrypt DoS', async () => {
    const res = makeRes();
    await login({ body: { email: 'a@x.com', password: 'A'.repeat(10000) } }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

// ── updateProfile: birthday editable exactly once after onboarding ───────────
describe('updateProfile birthday lock', () => {
  const findUpdateCall = () =>
    db.query.mock.calls.find(c => /date_of_birth_changed = CASE/.test(c[0]));

  it('rejects a second birthday change once the flag is set', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ dob: '1990-01-01', date_of_birth_changed: true }] });
    const res = makeRes();
    await updateProfile({ userId: 1, body: { date_of_birth: '1985-05-05' } }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('einmal') }));
    // Must bail before the UPDATE — nothing gets written.
    expect(findUpdateCall()).toBeUndefined();
  });

  it('allows the first birthday change and locks the field', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ dob: '1990-01-01', date_of_birth_changed: false }] }) // current
      .mockResolvedValueOnce({ rows: [] })                                                     // UPDATE
      .mockResolvedValueOnce({ rows: [{ id: 1, date_of_birth: '1990-06-15', date_of_birth_changed: true }] }); // SELECT
    const res = makeRes();
    await updateProfile({ userId: 1, body: { date_of_birth: '1990-06-15' } }, res, vi.fn());
    const update = findUpdateCall();
    expect(update).toBeDefined();
    expect(update[1][9]).toBe('1990-06-15'); // incoming DOB written
    expect(update[1][11]).toBe(true);        // lockDob → sets the flag
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
  });

  it('rejects an under-18 birthday change', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ dob: '1990-01-01', date_of_birth_changed: false }] });
    const res = makeRes();
    await updateProfile({ userId: 1, body: { date_of_birth: '2015-01-01' } }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('18') }));
    expect(findUpdateCall()).toBeUndefined();
  });

  it('lets a locked user save when the birthday is unchanged', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ dob: '1990-01-01', date_of_birth_changed: true }] }) // current (locked)
      .mockResolvedValueOnce({ rows: [] })                                                    // UPDATE
      .mockResolvedValueOnce({ rows: [{ id: 1 }] });                                          // SELECT
    const res = makeRes();
    await updateProfile({ userId: 1, body: { date_of_birth: '1990-01-01' } }, res, vi.fn());
    expect(res.status).not.toHaveBeenCalledWith(403);
    const update = findUpdateCall();
    expect(update[1][11]).toBe(false); // no new lock — nothing actually changed
  });

  it('does not lock when setting a NULL birthday for the first time (onboarding baseline)', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ dob: null, date_of_birth_changed: false }] }) // never set
      .mockResolvedValueOnce({ rows: [] })                                            // UPDATE
      .mockResolvedValueOnce({ rows: [{ id: 1 }] });                                  // SELECT
    const res = makeRes();
    await updateProfile({ userId: 1, body: { date_of_birth: '1990-01-01' } }, res, vi.fn());
    const update = findUpdateCall();
    expect(update).toBeDefined();
    expect(update[1][11]).toBe(false); // first-ever set is not the one change
  });
});

// ── updateProfile: image URL validation must accept our own relative URLs ────
// Regression: production serves uploads through the same-origin "/media" proxy,
// so avatar/photo/pinnwand URLs are ROOT-RELATIVE ("/media/uploads/x.webp").
// A stricter absolute-http(s)-only check rejected them on save → users who
// added a profile picture could not save their profile at all (real reports,
// Naemi/Lorenz, 2026-08). Same-origin relative URLs must pass; external hosts
// and protocol-relative "//host" must still be rejected.
describe('updateProfile image URL validation', () => {
  const isUpdate = (c) => /UPDATE users/.test(c[0]);
  const ranUpdate = () => db.query.mock.calls.some(isUpdate);

  // Save with an avatar and no birthday. A same-origin avatar now triggers a
  // pre-UPDATE "SELECT avatar_url" (change-detection for the quality backstop);
  // we return the SAME url so it reads as unchanged and the stored-image check
  // is skipped — this suite only exercises URL validation, not image content.
  const saveAvatar = async (avatar_url) => {
    db.query.mockImplementation(async (sql) => {
      if (/SELECT avatar_url FROM users/.test(sql)) return { rows: [{ avatar_url }] };
      if (/UPDATE users/.test(sql)) return { rows: [] };
      return { rows: [{ id: 1 }] }; // return SELECT
    });
    const res = makeRes();
    await updateProfile({ userId: 1, body: { avatar_url } }, res, vi.fn());
    return res;
  };

  it('accepts a same-origin /media proxy URL', async () => {
    const res = await saveAvatar('/media/uploads/abc123.webp');
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(ranUpdate()).toBe(true);
  });

  it('accepts a legacy /uploads relative URL', async () => {
    const res = await saveAvatar('/uploads/image-99.webp');
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(ranUpdate()).toBe(true);
  });

  it('still accepts an absolute https URL', async () => {
    const res = await saveAvatar('https://app.jamie-app.com/media/uploads/abc.webp');
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(ranUpdate()).toBe(true);
  });

  it('rejects a protocol-relative //external host', async () => {
    const res = await saveAvatar('//evil.example/x.jpg');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(ranUpdate()).toBe(false);
  });

  it('rejects a javascript: payload', async () => {
    const res = await saveAvatar('javascript:alert(1)//.jpg');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(ranUpdate()).toBe(false);
  });

  it('rejects a relative path outside /media and /uploads', async () => {
    const res = await saveAvatar('/etc/passwd');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(ranUpdate()).toBe(false);
  });
});

// ── updateProfile: location/country SQL (regression: Postgres 42P08) ─────────
// The country-reset clause reused the bare untyped $2 placeholder in two SQL
// contexts (the `location = $2` SET and `location IS DISTINCT FROM $2`), so
// Postgres deduced conflicting types (varchar vs text) and aborted EVERY save
// that carried a location key with 42P08 → generic 500. The edit page always
// sends location, so every profile save from it failed. Both usages must carry
// an explicit ::varchar cast. (Unit tests mock the DB and can't see the type
// error itself — this pins the query shape so the cast can't be dropped again.)
describe('updateProfile location/country param typing', () => {
  it('casts $2 in both the SET and the country CASE (no bare $2 reuse)', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })           // UPDATE
      .mockResolvedValueOnce({ rows: [{ id: 1 }] }); // return SELECT
    const res = makeRes();
    await updateProfile({ userId: 1, body: { location: 'Wien' } }, res, vi.fn());
    const update = db.query.mock.calls.find(c => /UPDATE users/.test(c[0]));
    expect(update).toBeDefined();
    const sql = update[0];
    expect(sql).toMatch(/location = \$2::varchar/);
    expect(sql).toMatch(/location IS DISTINCT FROM \$2::varchar/);
    // The bare, type-ambiguous form must be gone.
    expect(sql).not.toMatch(/DISTINCT FROM \$2 THEN/);
    expect(res.status).not.toHaveBeenCalledWith(500);
  });
});

// ── updateProfile: photo order is the client's (Wunsch 10.10.2026) ───────────
// Reordering profile photos / Pinnwand is a ProfileEdit-only feature: the
// server must store both arrays exactly in the order sent — no sorting, no
// dedupe — and accept any of the photos as the new avatar_url. Pins that, so
// the feature never silently grows a backend dependency.
describe('updateProfile photo order', () => {
  const u = (n) => `/media/uploads/${n}.webp`;
  it('writes photos, avatar_url and pinnwand verbatim, in the order sent', async () => {
    db.query.mockImplementation(async (sql) => {
      // Unchanged avatar → the stored-image quality backstop is skipped.
      if (/SELECT avatar_url FROM users/.test(sql)) return { rows: [{ avatar_url: u('p3') }] };
      if (/UPDATE users/.test(sql)) return { rows: [] };
      return { rows: [{ id: 1 }] };
    });
    const res = makeRes();
    await updateProfile({ userId: 1, body: {
      avatar_url: u('p3'),
      photos: [u('p2'), u('p1')],
      pinnwand: [u('w3'), u('w1'), u('w2')],
    } }, res, vi.fn());
    expect(res.status).not.toHaveBeenCalled();
    const update = db.query.mock.calls.find((c) => /UPDATE users/.test(c[0]));
    expect(update[1][5]).toBe(JSON.stringify([u('p2'), u('p1')]));              // $6 photos
    expect(update[1][6]).toBe(u('p3'));                                         // $7 avatar_url
    expect(update[1][10]).toBe(JSON.stringify([u('w3'), u('w1'), u('w2')]));    // $11 pinnwand
  });
});

// ── sendEmailCode: per-email throttle (2M2M TV-spike readiness) ─────────────
// The per-IP registrationLimiter was raised for carrier-NAT bursts; the
// anti-abuse load moved to this in-DB per-email layer (60s cooldown + 6/h).
describe('sendEmailCode per-email throttle', () => {
  const call = async (email = 'neu@x.com') => {
    const res = makeRes();
    await sendEmailCode({ body: { email, name: 'T' } }, res, vi.fn());
    return res;
  };
  // Route responses by SQL shape, not call position: the cold-boot
  // CREATE TABLE guard is memoized to ONE call per process (audit 2026-09-02,
  // risk #12), so a positional slot for it would only line up in whichever
  // test happens to run first.
  const arm = (throttleRow) => {
    db.query.mockImplementation(async (sql) => {
      if (/SELECT id FROM users WHERE LOWER\(email\)/.test(sql)) return { rows: [] }; // not registered
      if (/CREATE TABLE IF NOT EXISTS email_verification_codes/.test(sql)) return { rows: [] };
      if (/MAX\(created_at\) AS last_sent/.test(sql)) return { rows: [throttleRow] }; // throttle history
      return { rows: [{ id: 7 }] }; // invalidate-UPDATE / cleanup / INSERT RETURNING
    });
  };

  it('429s within the 60s resend cooldown', async () => {
    arm({ last_sent: new Date(Date.now() - 10_000), hour_count: 1 });
    const res = await call();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('warte') }));
  });

  it('429s after 6 codes within an hour (mail-bombing brake)', async () => {
    arm({ last_sent: new Date(Date.now() - 5 * 60_000), hour_count: 6 });
    const res = await call();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('Zu viele Codes') }));
  });

  it('sends normally when outside cooldown and under the hourly cap', async () => {
    arm({ last_sent: new Date(Date.now() - 2 * 60_000), hour_count: 2 });
    const res = await call();
    // NODE_ENV=test → dev path returns the code without a provider call.
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ devCode: expect.any(String) }));
  });

  it('sends normally for a brand-new email (no history)', async () => {
    arm({ last_sent: null, hour_count: 0 });
    const res = await call();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ devCode: expect.any(String) }));
  });
});

// ── refreshToken ───────────────────────────────────────────────────────────
describe('refreshToken', () => {
  it('returns 401 when user not found', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = makeRes();
    await refreshToken({ userId: 999 }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns 401 when account is inactive', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 1, is_active: false }] });
    const res = makeRes();
    await refreshToken({ userId: 1 }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns a fresh token for an active user', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 1, is_active: true }] });
    const res = makeRes();
    await refreshToken({ userId: 1 }, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ token: expect.any(String) }));
  });
});

// ── Profile completeness (10.10.2026) ────────────────────────────────────────
// Only the onboarding wizard ever set onboarding_completed, so a profile filled
// in under Profil → Bearbeiten stayed blocked from every group (user report via
// Instagram). The rule (utils/profileCompleteness.js) now heals the flag on
// save and on every app start; redoing the wizard no longer wipes song and bio.
describe('profile completeness heals the onboarding flag', () => {
  const completeRow = () => ({
    id: 1, onboarding_completed: false, date_of_birth: '1990-01-01', gender: 'female',
    interests: ['Musik', 'Kunst', 'Yoga'],
  });

  it('updateProfile: completing the profile in the editor unlocks it in the same response', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })                  // UPDATE users
      .mockResolvedValueOnce({ rows: [completeRow()] })     // return SELECT
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });    // heal
    const res = makeRes();
    await updateProfile({ userId: 1, body: { gender: 'female', interests: ['Musik', 'Kunst', 'Yoga'] } }, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ onboarding_completed: true }));
    expect(db.query.mock.calls.some(c => /SET onboarding_completed = TRUE/.test(c[0]))).toBe(true);
  });

  it('updateProfile: an incomplete profile keeps the flag off', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ...completeRow(), interests: ['Musik'] }] });
    const res = makeRes();
    await updateProfile({ userId: 1, body: { interests: ['Musik'] } }, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ onboarding_completed: false }));
    expect(db.query.mock.calls.some(c => /SET onboarding_completed = TRUE/.test(c[0]))).toBe(false);
  });

  it('getProfile (every app start): an already stuck user is unlocked without a new app build', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [completeRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    const res = makeRes();
    await getProfile({ userId: 1 }, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ onboarding_completed: true }));
  });
});

describe('completeOnboarding — no data loss when redoing the wizard', () => {
  const body = { gender: 'female', interests: ['Musik', 'Kunst', 'Yoga'], bio: '', photos: [], location: '' };

  it('keeps the favourite song and a bio left blank instead of wiping them', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ dob: '1990-01-01' }] })   // stored DOB
      .mockResolvedValueOnce({ rows: [] })                         // UPDATE
      .mockResolvedValueOnce({ rows: [{ id: 1 }] });               // return SELECT
    const res = makeRes();
    await completeOnboarding({ userId: 1, body }, res, vi.fn());
    const update = db.query.mock.calls.find(c => /onboarding_completed = TRUE/.test(c[0]));
    expect(update).toBeDefined();
    expect(update[0]).toMatch(/bio = COALESCE\(NULLIF\(\$4, ''\), bio\)/);
    expect(update[0]).toMatch(/favorite_song = CASE WHEN \$10::boolean THEN \$7::jsonb ELSE favorite_song END/);
    expect(update[1][9]).toBe(false);          // no favorite_song in the body → keep the stored one
    expect(res.status).not.toHaveBeenCalled();
  });

  it('an explicit favourite song is still written', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ dob: '1990-01-01' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 1 }] });
    const res = makeRes();
    await completeOnboarding({ userId: 1, body: { ...body, favorite_song: { title: 'Song' } } }, res, vi.fn());
    const update = db.query.mock.calls.find(c => /onboarding_completed = TRUE/.test(c[0]));
    expect(update[1][9]).toBe(true);
    expect(update[1][6]).toBe(JSON.stringify({ title: 'Song' }));
  });

  // No hard gender/interests check here on purpose: every shipped wizard
  // enforces both itself, and refusing an older client's onboarding would be
  // far worse than a flag set by it. The rule decides at the join gate.

  const armStored = (stored) => db.query.mockImplementation(async (sql) => {
    if (/AS dob FROM users/.test(sql)) return { rows: [stored] };
    if (/^\s*UPDATE/.test(sql)) return { rowCount: 1, rows: [] };
    return { rows: [{ id: 1 }] };
  });
  const updateParams = () => db.query.mock.calls.find(c => /onboarding_completed = TRUE/.test(c[0]))[1];

  it('a stored birth date wins over a sent one (no way around the edit-once lock)', async () => {
    armStored({ dob: '1990-01-01', photos: [] });
    const res = makeRes();
    await completeOnboarding({ userId: 1, body: { ...body, date_of_birth: '2001-02-03' } }, res, vi.fn());
    expect(res.status).not.toHaveBeenCalled();
    expect(updateParams()[8]).toBe('1990-01-01');

    vi.resetAllMocks();
    armStored({ dob: null, photos: [] });           // social sign-up: the body fills the gap
    await completeOnboarding({ userId: 1, body: { ...body, date_of_birth: '2001-02-03' } }, makeRes(), vi.fn());
    expect(updateParams()[8]).toBe('2001-02-03');
  });

  it('photos from the wizard are merged in front of the stored gallery, capped at six', async () => {
    const u = (n) => `https://app.jamie-app.com/media/uploads/${n}.webp`;
    armStored({ dob: '1990-01-01', photos: [u('a'), u('b'), u('c'), u('e'), u('f')] });
    await completeOnboarding({ userId: 1, body: { ...body, photos: [u('n'), u('b')] } }, makeRes(), vi.fn());
    expect(JSON.parse(updateParams()[4])).toEqual([u('n'), u('b'), u('a'), u('c'), u('e'), u('f')]);

    vi.resetAllMocks();
    armStored({ dob: '1990-01-01', photos: JSON.stringify([u('a')]) });   // legacy text-encoded row
    await completeOnboarding({ userId: 1, body: { ...body, photos: [u('n')] } }, makeRes(), vi.fn());
    expect(JSON.parse(updateParams()[4])).toEqual([u('n'), u('a')]);

    vi.resetAllMocks();
    armStored({ dob: '1990-01-01', photos: [u('a')] });
    await completeOnboarding({ userId: 1, body }, makeRes(), vi.fn());   // photos: [] → keep (CASE)
    expect(updateParams()[4]).toBe('[]');
  });
});

// ── Onboarding-Umbau (Tina's checklist, 2026-10) ─────────────────────────────
// Gender moved to the sign-up's third page, "Was trifft zu?" became the first
// onboarding step (users.motivations). Old iOS bundles stay in the field for
// weeks, so every change here must leave their requests running the SQL they
// always ran.
const motivationWrites = () => db.query.mock.calls.filter((c) => /SET motivations = \$2::jsonb/.test(c[0]));
// Any UPDATE that names the new column — the SELECTs legitimately do (via
// to_jsonb), so only writes count.
const updatesNamingMotivations = () =>
  db.query.mock.calls.filter((c) => /^\s*UPDATE/.test(c[0]) && /motivations/.test(c[0]));
const missingColumn = () => Object.assign(new Error('column "motivations" does not exist'), { code: '42703' });

describe('register — gender from the sign-up page', () => {
  const body = (extra = {}) => ({ email: 'neu@b.com', password: 'Test1!abc', name: 'Neu', date_of_birth: '1990-01-01', ...extra });
  const arm = () => db.query.mockImplementation(async (sql) => {
    if (/SELECT id FROM users WHERE LOWER\(email\)/.test(sql)) return { rows: [] };
    if (/INSERT INTO users/.test(sql)) return { rows: [{ id: 42 }] };
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: 42, email: 'neu@b.com', gender: 'female', motivations: null }] };
    return { rows: [] };
  });
  const insertCall = () => db.query.mock.calls.find((c) => /INSERT INTO users/.test(c[0]));

  it('stores the gender as INSERT param $5', async () => {
    arm();
    const res = makeRes();
    await register({ body: body({ gender: 'female' }) }, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(201);
    const ins = insertCall();
    expect(ins[0]).toMatch(/\(email, password, name, date_of_birth, gender\) VALUES \(\$1, \$2, \$3, \$4, \$5\)/);
    expect(ins[1][4]).toBe('female');
  });

  it('an older bundle (no gender) and an unpicked one (\'\') insert NULL', async () => {
    for (const extra of [{}, { gender: '' }, { gender: null }]) {
      vi.resetAllMocks();
      arm();
      const res = makeRes();
      await register({ body: body(extra) }, res, vi.fn());
      expect(res.status, JSON.stringify(extra)).toHaveBeenCalledWith(201);
      expect(insertCall()[1][4]).toBe(null);
    }
  });

  it('an unknown value is a 400 GENDER_INVALID before ANY database access (the OTP row survives)', async () => {
    for (const gender of ['robot', 'MALE', 5, { m: 1 }, ['male']]) {
      vi.resetAllMocks();
      arm();
      const res = makeRes();
      await register({ body: body({ gender }) }, res, vi.fn());
      expect(res.status, JSON.stringify(gender)).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'GENDER_INVALID' }));
      expect(db.query).not.toHaveBeenCalled();
    }
  });

  it('the response user is read with the boot-window-safe motivations column', async () => {
    arm();
    const res = makeRes();
    await register({ body: body({ gender: 'male' }) }, res, vi.fn());
    const select = db.query.mock.calls.find((c) => /FROM users WHERE id = \$1/.test(c[0]));
    expect(select[0]).toContain(`(to_jsonb(users) -> 'motivations') AS motivations`);
  });
});

describe('completeOnboarding — gender optional, interests kept, motivations', () => {
  const OLD_CLIENT = { gender: 'female', interests: ['Musik', 'Kunst', 'Yoga'], bio: '', photos: [], location: 'Wien' };
  const arm = ({ failMotivations = false } = {}) => db.query.mockImplementation(async (sql) => {
    if (/AS dob FROM users/.test(sql)) return { rows: [{ dob: '1990-01-01' }] };
    if (/SET motivations = \$2::jsonb/.test(sql)) {
      if (failMotivations) throw missingColumn();
      return { rowCount: 1, rows: [] };
    }
    if (/^\s*UPDATE/.test(sql)) return { rowCount: 1, rows: [] };
    return { rows: [{ id: 1, gender: 'female', motivations: null }] }; // response SELECT
  });
  const mainUpdate = () => db.query.mock.calls.find((c) => /onboarding_completed = TRUE/.test(c[0]));
  const run = async (body) => {
    const res = makeRes();
    await completeOnboarding({ userId: 1, body }, res, vi.fn());
    return res;
  };

  it('keeps the stored gender when the body has none (COALESCE), and writes a sent one', async () => {
    arm();
    let res = await run({ interests: ['Musik', 'Kunst', 'Yoga'] });
    expect(res.status).not.toHaveBeenCalled();
    expect(mainUpdate()[0]).toMatch(/gender = COALESCE\(\$1, gender\)/);
    expect(mainUpdate()[1][0]).toBe(null);

    vi.resetAllMocks(); arm();
    res = await run({ gender: '' });                 // '' = not picked, no longer a 400
    expect(res.status).not.toHaveBeenCalled();
    expect(mainUpdate()[1][0]).toBe(null);

    vi.resetAllMocks(); arm();
    res = await run({ gender: 'diverse' });
    expect(res.status).not.toHaveBeenCalled();
    expect(mainUpdate()[1][0]).toBe('diverse');
  });

  it('still rejects an unknown gender', async () => {
    arm();
    const res = await run({ gender: 'robot' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mainUpdate()).toBeUndefined();
  });

  it('interests are written only when the body carries a list ($11, appended so $1-$10 keep their pins)', async () => {
    arm();
    await run({ gender: 'female' });
    let upd = mainUpdate();
    expect(upd[0]).toMatch(/interests = CASE WHEN \$11::boolean THEN \$3::jsonb ELSE interests END/);
    expect(upd[1]).toHaveLength(11);
    expect(upd[1][10]).toBe(false);

    vi.resetAllMocks(); arm();
    await run(OLD_CLIENT);
    upd = mainUpdate();
    expect(upd[1][10]).toBe(true);
    expect(upd[1][2]).toBe(JSON.stringify(['Musik', 'Kunst', 'Yoga']));
    expect(upd[1][9]).toBe(false);                   // hasFavSong pin unchanged
  });

  it('an old client runs the same main UPDATE as a new one, and no motivations write', async () => {
    arm();
    await run(OLD_CLIENT);
    const old = mainUpdate();
    expect(updatesNamingMotivations()).toEqual([]);

    vi.resetAllMocks(); arm();
    await run({ ...OLD_CLIENT, motivations: ['more_active', 'new_in_town'] });
    const neu = mainUpdate();
    expect(neu[0]).toBe(old[0]);
    expect(neu[1]).toEqual(old[1]);
  });

  it('stores the answer in ONE separate statement, normalised, between the UPDATE and the response read', async () => {
    arm();
    const res = await run({ ...OLD_CLIENT, motivations: ['more_active', 'bogus', 'new_in_town', 'more_active'] });
    expect(res.status).not.toHaveBeenCalled();
    const writes = motivationWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toEqual([1, JSON.stringify(['new_in_town', 'more_active'])]);
    const order = db.query.mock.calls.map((c) => c[0]);
    const iMain = order.findIndex((s) => /onboarding_completed = TRUE/.test(s));
    const iMot = order.findIndex((s) => /SET motivations/.test(s));
    expect(iMot).toBe(iMain + 1);
    expect(order[iMot + 1]).toMatch(/to_jsonb\(users\) -> 'motivations'/); // the response SELECT
  });

  it('a missing column in the boot window costs only the answer, never the onboarding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    arm({ failMotivations: true });
    const res = await run({ ...OLD_CLIENT, motivations: ['new_friends'] });
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
    expect(mainUpdate()).toBeDefined();
    warn.mockRestore();
  });

  it('a malformed answer is a 400 MOTIVATIONS_INVALID and nothing is written', async () => {
    arm();
    const res = await run({ ...OLD_CLIENT, motivations: 'new_friends' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'MOTIVATIONS_INVALID' }));
    expect(db.query.mock.calls.some((c) => /^\s*UPDATE/.test(c[0]))).toBe(false);
  });
});

describe('updateProfile — motivations ride along without touching the main UPDATE', () => {
  const PROFILE = { location: 'Wien', bio: 'hi', interests: ['Musik', 'Kunst', 'Yoga'] };
  const arm = ({ failMotivations = false } = {}) => db.query.mockImplementation(async (sql) => {
    if (/SET motivations = \$2::jsonb/.test(sql)) {
      if (failMotivations) throw missingColumn();
      return { rowCount: 1, rows: [] };
    }
    if (/^\s*UPDATE/.test(sql)) return { rowCount: 1, rows: [] };
    return { rows: [{ id: 1, onboarding_completed: true, motivations: ['new_friends'] }] };
  });
  const mainUpdate = () => db.query.mock.calls.find((c) => /date_of_birth_changed = CASE/.test(c[0]));
  const run = async (body) => {
    const res = makeRes();
    await updateProfile({ userId: 1, body }, res, vi.fn());
    return res;
  };

  it('without the field: byte-identical main UPDATE and no motivations write', async () => {
    arm();
    await run(PROFILE);
    const without = mainUpdate();
    expect(updatesNamingMotivations()).toEqual([]);

    vi.resetAllMocks(); arm();
    await run({ ...PROFILE, motivations: ['new_friends'] });
    const withIt = mainUpdate();
    expect(withIt[0]).toBe(without[0]);
    expect(withIt[1]).toEqual(without[1]);
    expect(motivationWrites()).toHaveLength(1);
  });

  it('[] clears, null keeps', async () => {
    arm();
    await run({ motivations: [] });
    expect(motivationWrites().map((c) => c[1])).toEqual([[1, '[]']]);

    vi.resetAllMocks(); arm();
    await run({ motivations: null });
    expect(motivationWrites()).toEqual([]);
  });

  it('the response carries the stored answer', async () => {
    arm();
    const res = await run({ motivations: ['new_friends'] });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ motivations: ['new_friends'] }));
  });

  it('a malformed answer is a 400 and nothing is written; a missing column is not a 500', async () => {
    arm();
    let res = await run({ ...PROFILE, motivations: { new_friends: true } });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'MOTIVATIONS_INVALID' }));
    expect(db.query.mock.calls.some((c) => /^\s*UPDATE/.test(c[0]))).toBe(false);

    vi.resetAllMocks();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    arm({ failMotivations: true });
    res = await run({ ...PROFILE, motivations: ['new_friends'] });
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
    warn.mockRestore();
  });
});

describe('getProfile — motivations are boot-window safe', () => {
  it('selects them through to_jsonb, never as a plain column', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 1, onboarding_completed: true, motivations: null }] });
    const res = makeRes();
    await getProfile({ userId: 1 }, res, vi.fn());
    const sql = db.query.mock.calls[0][0];
    const expr = `(to_jsonb(users) -> 'motivations') AS motivations`;
    expect(sql).toContain(expr);
    // ...and nowhere else: a plain `motivations` column would 500 every
    // profile load until the migration has run.
    expect(sql.replace(expr, '')).not.toContain('motivations');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ motivations: null }));
  });
});
