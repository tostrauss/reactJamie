# Abläufe — wie Arbeit in JAMIE durchläuft

## 1. Tester-Befund → Fix (der häufigste Ablauf)

Befunde kommen als Liste, Testvideo oder TestFlight-Notiz von Tobi, Tina oder
Testern. Pro Befund:

1. **Verstehen**: Was sieht der Nutzer, was soll er sehen? Bildschirm und
   Komponente finden (`architektur.md`, `rg "UI-Text" frontend/src/i18n/locales/de.json`).
2. **Test zuerst**, der den Befund zeigt — im Stil der Nachbartests, Kopfkommentar
   mit Quelle und Datum.
3. **Kleinster Fix**, der den Test grün macht. Texte in allen fünf Locales.
4. **Lokal prüfen**: betroffene Testdatei, dann `npm run lint` und `npm test` im Paket.
5. **Commit** im Format `typ(bereich): … (Quelle, Datum)` — ein Befund pro Commit.
6. Im PR eine Tabelle „Befund → Commit → Test“, damit Tobi abhaken kann.

Slash-Befehl: `/befund <Beschreibung>`.

## 2. Pull Request und Review

- Branch von `main`, PR gegen `main`. CI (`.github/workflows/ci.yml`) muss grün sein:
  Frontend lint · test · build · audit, Backend lint · test · Smoke gegen Postgres · audit.
- `npm audit --omit=dev --audit-level=high` bricht bei neuen Produktions-Lücken ab:
  Abhängigkeiten bewusst wählen.
- Vor dem Übergeben selbst prüfen mit `/code-lead-review` (oder Agent `code-lead`).
- **Merge macht Tobi.**

## 3. Deploy (Web + API)

- Railway baut aus dem Root-`Dockerfile`, Healthcheck `GET /api/health`
  (Details: `DEPLOYMENT.md`).
- Migrationen laufen automatisch beim Boot; nichts per Hand ausführen.
- Nach dem Deploy: Smoke-Test aus `DEPLOYMENT.md` §10.
- Geht etwas schief: `store/ROLLBACK-RUNBOOK.md` (Railway-Rollback ≈ 1 Klick;
  Migrationen sind additiv, alter Code läuft auf neuem Schema).

## 4. iOS-Release

1. Alles auf `main`.
2. GitHub Actions → **iOS-Build** → Version (höher als App Store) und Build
   (höchste TestFlight-Nummer + 1). Alternativ
   `gh workflow run ios-build.yml -f version=X.Y.Z -f build=N`.
3. 20–30 Min Build, danach 15–45 Min bis TestFlight.
4. Testen nach `store/IOS-UPDATE-TINA.md` (Schritt 5), einreichen nach Schritt 7.
5. Nach dem Ziehen von Capacitor-Plugins lokal immer `npx cap sync ios`.
6. Xcode 26, nicht 27 (UIScene-Umbau fehlt — siehe `ios/4-preflight.sh`).

Kauf-Schalter für iOS **nicht** in den Bundle-Code schreiben: Sie kommen zur
Laufzeit aus `GET /api/iap/config` (Railway-Env), damit ein Rollback ohne
App-Review geht.

## 5. Android-Release

`twa/RUNBOOK.md` mit den Skripten `1-…` bis `5-…`. Keystore niemals verlieren
(siehe `RELEASE-CHECKLIST.md`). Play Billing: `store/PLAY-BILLING-SETUP.md`.

## 6. Backup und Restore

- Nächtliches DB-Backup (GitHub Action `backup.yml` 03:00 UTC und Cron im Server,
  sobald `BACKUP_*` gesetzt ist) in einen WORM-Bucket eines **getrennten**
  Cloudflare-Kontos. Konzept: `BACKUP-KONZEPT.md`, Einrichtung: `BACKUP-SETUP-ANLEITUNG.md`.
- **Quartals-Restore-Drill ist Pflicht** und wird in `BACKUP-SETUP-ANLEITUNG.md`
  protokolliert (Drill #1 04.09.2026, #2 30.11.2026 — beide bestanden).
  Nächster Drill fällig bis Ende Februar 2027.

## 7. Audit

Größere Durchgänge werden als `AUDIT-JJJJ-MM-TT.md` festgehalten: Befunde nach
HOCH/MITTEL/NIEDRIG, je mit ✅ sobald umgesetzt, plus „Geprüft und entkräftet“
und „Gegenprüfung des Batches“ (eigene Regressionen suchen!). Im Code wird darauf
verwiesen als `(audit 2026-09-15, finding 7)`.

## 8. Neue Entscheidung festhalten

Entscheidet Tobi (oder Tobi + Tina) etwas Dauerhaftes:

1. Im Code dort kommentieren, wo es wirkt (Quelle, Datum, wie rückgängig).
2. In `.claude/gehirn/entscheidungen.md` eine Zeile ergänzen.
3. Betroffene Doku (README, Checklisten, Store-Texte) im selben PR mitziehen.

Slash-Befehl: `/gehirn-update <was entschieden wurde>`.
