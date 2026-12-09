// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { JSDOM } from 'jsdom';

// Website jamie-app.com (website/index.html + website/i18n.js), neu am
// 09.12.2026 nach Tobi: „schaut zu sehr nach KI aus“ → minimalistisch, mit
// Shrinking Hero und Texten in allen fünf App-Sprachen. Die Seite ist
// statisch ohne Build, darum prüft dieser Test sie direkt aus dem Repo.

const here = dirname(fileURLToPath(import.meta.url));
const siteDir = resolve(here, '../../../website');
const html = readFileSync(resolve(siteDir, 'index.html'), 'utf8');
const i18nSource = readFileSync(resolve(siteDir, 'i18n.js'), 'utf8');
const SITE_I18N = createRequire(import.meta.url)(resolve(siteDir, 'i18n.js'));

const LANGS = ['de', 'en', 'es', 'fr', 'it'];
const inlineScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

function boot({ url = 'https://jamie-app.com/', languages = ['de-AT'], reduceMotion = false, innerHeight = 800, userAgent } = {}) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window.navigator, 'languages', { value: languages, configurable: true });
  if (userAgent) Object.defineProperty(window.navigator, 'userAgent', { value: userAgent, configurable: true });
  window.matchMedia = (q) => ({ matches: reduceMotion && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} });
  window.fetch = () => Promise.resolve({ ok: true });
  Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
  // jsdom rechnet kein Layout: Hero-Höhe wie bei 175svh vorgeben.
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() { return this.classList.contains('hero') ? innerHeight * 1.75 : 0; },
  });
  window.requestAnimationFrame = (cb) => { cb(); return 1; };
  window.eval(i18nSource);
  window.eval(inlineScript);
  return window;
}

function scrollTo(window, y) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
  window.dispatchEvent(new window.Event('scroll'));
}

describe('Website: Texte in fünf Sprachen', () => {
  const deKeys = Object.keys(SITE_I18N.de);

  for (const lang of LANGS.slice(1)) {
    it(`${lang}: dieselben Schlüssel wie Deutsch, keiner leer`, () => {
      expect(Object.keys(SITE_I18N[lang])).toEqual(deKeys);
      expect(Object.entries(SITE_I18N[lang]).filter(([, v]) => !String(v).trim())).toEqual([]);
    });
  }

  it('jeder Schlüssel aus index.html existiert in de', () => {
    const used = [...html.matchAll(/data-i18n(?:-placeholder|-alt|-aria)?="([^"]+)"/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(20);
    expect(used.filter((k) => !(k in SITE_I18N.de))).toEqual([]);
  });

  it('kein Emoji in Seite oder Texten (Tobi 09.12.2026: kein KI-Look)', () => {
    const emoji = /\p{Extended_Pictographic}/u;
    expect(emoji.test(html.replace(/©/g, ''))).toBe(false); // © zählt Unicode mit
    for (const lang of LANGS) {
      expect(Object.values(SITE_I18N[lang]).filter((v) => emoji.test(v))).toEqual([]);
    }
  });
});

describe('Website: Sprachwahl', () => {
  it('nimmt die Browsersprache, wenn es sie gibt', () => {
    const w = boot({ languages: ['it-IT', 'en'] });
    expect(w.document.documentElement.lang).toBe('it');
    expect(w.document.querySelector('h1').textContent).toBe(SITE_I18N.it['hero.title']);
  });

  it('fällt bei unbekannter Sprache auf Deutsch zurück', () => {
    const w = boot({ languages: ['pl-PL'] });
    expect(w.document.documentElement.lang).toBe('de');
    expect(w.document.title).toBe(SITE_I18N.de['meta.title']);
  });

  it('?lang= schlägt die Browsersprache, Umschalter wechselt live', () => {
    const w = boot({ url: 'https://jamie-app.com/?lang=en', languages: ['de'] });
    expect(w.document.querySelector('h1').textContent).toBe(SITE_I18N.en['hero.title']);
    expect(w.document.querySelector('[data-i18n="get.title"]').textContent).toBe(SITE_I18N.en['get.title']);

    w.document.querySelector('#langs button[data-lang="fr"]').click();
    expect(w.document.documentElement.lang).toBe('fr');
    expect(w.document.querySelector('[data-i18n="contact.button"]').textContent).toBe(SITE_I18N.fr['contact.button']);
    expect(w.document.querySelector('#langs button[data-lang="fr"]').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Website: Shrinking Hero', () => {
  const p = (w) => Number(w.document.querySelector('.hero').style.getPropertyValue('--p'));

  it('startet als Vollbild und schrumpft beim Scrollen bis 1', () => {
    const w = boot({ innerHeight: 800 }); // Strecke = 1400 − 800 = 600 px
    expect(p(w)).toBe(0);
    scrollTo(w, 300);
    expect(p(w)).toBeCloseTo(0.5, 3);
    scrollTo(w, 5000);
    expect(p(w)).toBe(1);
  });

  it('bleibt bei „Bewegung reduzieren“ ein ruhiges Vollbild', () => {
    const w = boot({ reduceMotion: true });
    scrollTo(w, 400);
    expect(p(w)).toBe(0);
  });
});

// Tobi 09.12.2026: JAMIE ist live im App Store und bei Google Play → keine
// Waitlist mehr, „App laden“ führt je nach Gerät direkt in den passenden Store.
describe('Website: Store-Links statt Waitlist', () => {
  const APP_STORE = 'https://apps.apple.com/at/app/id6784212397';
  const PLAY = 'https://play.google.com/store/apps/details?id=jamie.app';

  it('zeigt beide Stores und keine Waitlist mehr', () => {
    const w = boot();
    expect(w.document.getElementById('get-ios').href).toBe(APP_STORE);
    expect(w.document.getElementById('get-android').href).toBe(PLAY);
    expect(w.document.getElementById('waitlist-form')).toBeNull();
    expect(html).not.toMatch(/\/waitlist|Bald im App Store/);
  });

  it('iPhone: „App laden“ geht in den App Store', () => {
    const w = boot({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' });
    expect(w.document.getElementById('hero-get').href).toBe(APP_STORE);
  });

  it('Android: „App laden“ geht zu Google Play', () => {
    const w = boot({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36' });
    expect(w.document.getElementById('hero-get').href).toBe(PLAY);
  });

  it('Computer: „App laden“ springt zu den Store-Links', () => {
    const w = boot();
    expect(w.document.getElementById('hero-get').getAttribute('href')).toBe('#laden');
  });
});
