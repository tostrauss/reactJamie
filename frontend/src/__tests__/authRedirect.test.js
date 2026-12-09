import { describe, it, expect, beforeEach } from 'vitest';
import { postAuthPath, isSafeTarget, savePendingTarget, peekPendingTarget, takePendingTarget, PENDING_TARGET_KEY } from '../utils/authRedirect';

// The landing target shared by AuthRoute, Register and GoogleCallback. The
// 10.10.2026 race (AuthRoute's /home beat Register's /onboarding) is gone
// only because they all agree — these pin what they agree on.
describe('postAuthPath', () => {
  const fresh = { id: 7, onboarding_completed: false };
  const done = { id: 7, onboarding_completed: true };

  it('sign-up entry points send an unfinished account into onboarding', () => {
    expect(postAuthPath(fresh, { newUserAware: true })).toBe('/onboarding');
  });

  it('a finished account lands on Home, sign-up entry point or not', () => {
    expect(postAuthPath(done, { newUserAware: true })).toBe('/home');
    expect(postAuthPath(done)).toBe('/home');
  });

  it('/login (not newUserAware) keeps /home even for an unfinished profile', () => {
    expect(postAuthPath(fresh)).toBe('/home');
    expect(postAuthPath(fresh, {})).toBe('/home');
    expect(postAuthPath(fresh, { newUserAware: false })).toBe('/home');
  });

  it('only an explicit false counts: guests, old cached users and older servers keep /home', () => {
    expect(postAuthPath({ id: 0, isGuest: true }, { newUserAware: true })).toBe('/home');
    expect(postAuthPath({ id: 7 }, { newUserAware: true })).toBe('/home');
    expect(postAuthPath({ id: 7, onboarding_completed: null }, { newUserAware: true })).toBe('/home');
    expect(postAuthPath(null, { newUserAware: true })).toBe('/home');
    expect(postAuthPath(undefined)).toBe('/home');
  });
});

// Tobi 09.12.2026 (B04): geteilter Link überlebt Login/Registrierung.
describe('gemerktes Ziel (geteilter Link)', () => {
  beforeEach(() => window.localStorage.clear());
  const fresh = { id: 7, onboarding_completed: false };
  const done = { id: 7, onboarding_completed: true };

  it('Login: Bekannte landen direkt auf dem Ziel', () => {
    savePendingTarget('/group/42');
    expect(postAuthPath(done)).toBe('/group/42');
  });

  it('Registrierung/Google: Neue gehen erst ins Onboarding, das Ziel bleibt erhalten', () => {
    savePendingTarget('/group/42?x=1');
    expect(postAuthPath(fresh, { newUserAware: true })).toBe('/onboarding');
    expect(takePendingTarget()).toBe('/group/42?x=1');
    expect(peekPendingTarget()).toBeNull();
    expect(postAuthPath(done)).toBe('/home');
  });

  it('weist offene Redirects ab', () => {
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '/javascript:x', 'group/1', '/login', '/home', '/onboarding', '/auth/google/callback', '/a\nb']) {
      expect(isSafeTarget(bad)).toBe(false);
      expect(savePendingTarget(bad)).toBe(false);
    }
    expect(postAuthPath(done)).toBe('/home');
    expect(isSafeTarget('/club/3')).toBe(true);
    expect(isSafeTarget('/deal/9')).toBe(true);
  });

  it('läuft nach 1 Stunde ab', () => {
    savePendingTarget('/group/42', 1000);
    expect(peekPendingTarget(1000 + 59 * 60 * 1000)).toBe('/group/42');
    expect(peekPendingTarget(1000 + 61 * 60 * 1000)).toBeNull();
    expect(window.localStorage.getItem(PENDING_TARGET_KEY)).toBeNull();
  });

  it('verwirft manipulierte Speicherwerte', () => {
    window.localStorage.setItem(PENDING_TARGET_KEY, JSON.stringify({ path: '//evil.com', at: Date.now() }));
    expect(peekPendingTarget()).toBeNull();
    window.localStorage.setItem(PENDING_TARGET_KEY, 'kaputt{');
    expect(peekPendingTarget()).toBeNull();
  });
});
