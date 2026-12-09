# B17 · Frontend-Abhängigkeiten: high/critical schließen

**Priorität** P0 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Rest aus B02: Im Backend sind alle high/critical zu, im Frontend nicht
(`npm update` brachte nur axios, follow-redirects, react-router weg).

## Startnachricht

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md` und `fallen.md`. Antworte auf Deutsch.

Aufgabe: `cd frontend && npm audit --omit=dev --audit-level=high` ohne Befund. Offen: `@capacitor/android` und `@capacitor/ios` (8.0.0–8.3.4, critical), `ws` via `socket.io-client`/`engine.io-client` (high; `npm audit fix` will --force), glob/minimatch (moderate, Sentry-Plugin).
Vorgehen: Capacitor-Patch anheben (Changelog lesen, `npx cap sync` prüfen, iOS/Android-Build nicht kaputtmachen), ws per `overrides` auf eine semver-kompatible Fix-Version, wenn socket.io-client sie nicht bringt. Danach `npm run lint && npm test && npm run build`.
Rahmen: eigener Branch, PR gegen `main`, nicht mergen. Zeile B17 in offen.md durchstreichen, diese Datei löschen.
````
