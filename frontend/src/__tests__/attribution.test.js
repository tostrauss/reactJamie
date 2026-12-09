import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildTouch, captureFirstTouch, persistFirstTouch, readAttribution,
  ATTRIBUTION_KEY, ATTRIBUTION_TTL_MS, __resetAttributionForTests,
} from '../utils/attribution';

// B08 (Tobi, 09.12.2026): erste Berührung gewinnt, 30 Tage, nur mit Zustimmung.
const loc = (search = '', pathname = '/', hostname = 'app.jamie-app.com') => ({ search, pathname, hostname });
const consent = (v) => window.localStorage.setItem('jamie_analytics_consent', v);
const NOW = 1_800_000_000_000;

beforeEach(() => {
  window.localStorage.clear();
  __resetAttributionForTests();
});

describe('buildTouch', () => {
  it('liest UTM, normalisiert und verwirft Unsinn', () => {
    const t = buildTouch({ search: '?utm_source=Flyer&utm_medium=print&utm_campaign=liberi-beerpong' }, NOW);
    expect(t).toMatchObject({ source: 'flyer', medium: 'print', campaign: 'liberi-beerpong' });
    expect(buildTouch({ search: '?utm_source=<script>' }, NOW)).toBeNull();
  });
  it('/r/<code> wird „invite“ — der Code selbst nicht gespeichert', () => {
    const t = buildTouch({ pathname: '/r/JAMIE-AB12CD34' }, NOW);
    expect(t.source).toBe('invite');
    expect(JSON.stringify(t)).not.toMatch(/ab12cd34/i);
  });
  it('externer Referrer nur als Domain, eigene Domain zählt nicht', () => {
    expect(buildTouch({ referrer: 'https://www.instagram.com/p/xyz?a=1', host: 'app.jamie-app.com' }, NOW))
      .toMatchObject({ source: 'referral', referrer: 'instagram.com' });
    expect(buildTouch({ referrer: 'https://app.jamie-app.com/home', host: 'app.jamie-app.com' }, NOW)).toBeNull();
  });
  it('UTM schlägt Referrer', () => {
    const t = buildTouch({ search: '?utm_source=instagram', referrer: 'https://l.instagram.com/' , host: 'x'}, NOW);
    expect(t.source).toBe('instagram');
  });
});

describe('Zustimmung', () => {
  it('ohne Zustimmung: nichts gespeichert, nichts gesendet', () => {
    captureFirstTouch(loc('?utm_source=flyer'), '', NOW);
    expect(window.localStorage.getItem(ATTRIBUTION_KEY)).toBeNull();
    expect(readAttribution(NOW)).toBeNull();
  });
  it('Zustimmung später: die Berührung vom Start wird dann gespeichert', () => {
    captureFirstTouch(loc('?utm_source=flyer&utm_campaign=a'), '', NOW);
    consent('true');
    persistFirstTouch(NOW);
    expect(JSON.parse(window.localStorage.getItem(ATTRIBUTION_KEY))).toMatchObject({ source: 'flyer', campaign: 'a' });
  });
  it('„Nein“ speichert nichts', () => {
    consent('false');
    captureFirstTouch(loc('?utm_source=flyer'), '', NOW);
    expect(window.localStorage.getItem(ATTRIBUTION_KEY)).toBeNull();
    expect(readAttribution(NOW)).toBeNull();
  });
});

describe('erste Berührung gewinnt, 30 Tage', () => {
  beforeEach(() => consent('true'));
  it('eine zweite Berührung überschreibt nicht', () => {
    captureFirstTouch(loc('?utm_source=flyer'), '', NOW);
    __resetAttributionForTests();
    captureFirstTouch(loc('?utm_source=instagram'), '', NOW + 1000);
    expect(readAttribution(NOW + 2000).source).toBe('flyer');
  });
  it('nach 30 Tagen verfällt sie, eine neue gilt', () => {
    captureFirstTouch(loc('?utm_source=flyer'), '', NOW);
    const later = NOW + ATTRIBUTION_TTL_MS + 1;
    expect(readAttribution(later).source).toBe('direct');
    captureFirstTouch(loc('?utm_source=tv'), '', later);
    expect(readAttribution(later + 1).source).toBe('tv');
  });
  it('ohne Hinweis: direct (Web); eine spätere informative Berührung zählt noch', () => {
    captureFirstTouch(loc(), '', NOW);
    expect(readAttribution(NOW)).toEqual({ source: 'direct' });
    captureFirstTouch(loc('?utm_source=tv'), '', NOW + 1);
    expect(readAttribution(NOW + 2).source).toBe('tv');
  });
  it('kaputter Speicher wird verworfen', () => {
    window.localStorage.setItem(ATTRIBUTION_KEY, '{kaputt');
    expect(readAttribution(NOW)).toEqual({ source: 'direct' });
    expect(window.localStorage.getItem(ATTRIBUTION_KEY)).toBeNull();
  });
});
