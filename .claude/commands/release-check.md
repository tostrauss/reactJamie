---
description: Vor einem Release prüfen, ob main bereit für Railway, TestFlight oder Play ist
argument-hint: "<web | ios | android> [Version, z. B. 1.4.8]"
---

Release-Prüfung für: $ARGUMENTS

Lies `.claude/gehirn/ablaeufe.md` und `RELEASE-CHECKLIST.md`. Dann:

1. `git log` seit dem letzten Release-Tag bzw. der letzten Release-Notiz: Liste der
   Änderungen in Nutzersprache (Deutsch) — das ist der Entwurf für „Was ist neu“.
2. Lokal laufen lassen und Ergebnis zeigen:
   - `cd frontend && npm run lint && npm test && npm run build`
   - `cd backend && npm run lint && npm test`
3. Nach Ziel:
   - **web**: neue Env-Variablen nötig? Neue Migrationen dabei (und sind sie
     rückwärtskompatibel für einen Railway-Rollback)? Smoke-Test-Liste aus `DEPLOYMENT.md` §10.
   - **ios**: Version höher als im App Store, Build = höchste TestFlight-Nummer + 1;
     neue Capacitor-Plugins → `npx cap sync ios`; Kauf-Schalter kommen zur Laufzeit;
     Xcode 26. Startbefehl nennen: `gh workflow run ios-build.yml -f version=… -f build=…`.
   - **android**: `twa/twa-manifest.json` Version erhöht? `assetlinks.json` passt?
4. Datenschutz: Neue Datenerhebung? Dann `PrivacyPolicy.jsx`,
   `store/DATA-SAFETY.md` und `PrivacyInfo.xcprivacy` prüfen.

Ergebnis als Tabelle „Punkt · Status · Was zu tun ist“. **Nichts auslösen** —
kein Deploy, kein Workflow-Start, kein Tag ohne Tobis Ja.
