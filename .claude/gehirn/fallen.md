# Fallen — was dich in JAMIE hereinlegt

## Doku, die dem Code widerspricht (Stand 09.12.2026)

Der Code gewinnt immer. Gefundene Abweichungen beim Anfassen gleich mit korrigieren.

| Wo | Was veraltet ist | Was stimmt |
|---|---|---|
| `README.md` „Frontend“ | Locales `de`, `en` | Fünf Locales: `de`, `en`, `es`, `fr`, `it` |
| `README.md` „Maps and group rules“ | Orte nur `country: ['at']` | Sechs Startmärkte (`regions.js`) |
| `RELEASE-CHECKLIST.md` „Outstanding blockers“, `store/APP-STORE-PLAN-TINA.md` | Stand vor dem iOS-Launch (Team-ID, „Zahlungen aus“) | App ist in beiden Stores; Pro läuft über Apple/RevenueCat. Vor dem Abhaken echten Stand prüfen |
| `README.md` „Scheduled jobs“ | Vier Cron-Jobs | Elf Jobs, siehe `architektur.md` bzw. `server.js` ab Zeile ~675 |
| `README.md` iOS | „Apple Team ID ist Platzhalter“ | AASA enthält die echte Team-ID und Bundle-ID `com.jamie-app.app` |
| `README.md` „Native shell“ | Paket-ID `jamie.app` für beide | iOS `com.jamie-app.app`, Android (TWA) `jamie.app` |
| `README.md` Android | `versionName 1` / `versionCode 4` | `twa/twa-manifest.json` ist maßgeblich |
| `README.md` Zahlungen | Stripe für Web und Android | Stripe-Neukäufe aus; iOS über RevenueCat, Android über Play Billing (`features.js`) |
| `store/STRIPE-MEETING-CHECKLIST.md` §5 | Boost-Preise/-Credits | Backend + `iap.js` + `STOREKIT-SETUP.md`; Einzelkäufe ohnehin aus |
| `backend/src/config/*_migration.sql`, `schema.sql` | Sehen aus wie das Schema | Nur Schnappschüsse — Wahrheit ist `migrations.js` |
| „MEMORY.md“-Verweise in alten Docs | Manuelle Migrationsliste | Startup-Migrationen |
| `.env.example` | `SESSION_SECRET`, `ADMIN_SECRET`, `SMTP_*` | Ungenutzt; dafür fehlen `APNS_*` und `SOCKET_CSP_ORIGIN` |

## Technische Stolpersteine

- **Boot-Reihenfolge**: Der Server nimmt Traffic an, **bevor** die Migrationen fertig
  sind. Neuer Code muss mit einer noch fehlenden Spalte leben (fail-open lesen,
  `COALESCE`), sonst 500er im Boot-Fenster.
- **Lange Locks**: `ALTER TABLE` auf `groups`/`messages`/`users` ohne `lock_timeout`
  blockiert jeden Feed. Immer kurz sperren, Backfills in Häppchen.
- **Statement-Timeout 30 s**: große `DELETE`/`UPDATE` in Chunks (siehe `analyticsPurge.js`).
- **Zwei Railway-Instanzen**: Cron läuft doppelt — atomar beanspruchen oder Advisory-Lock.
- **iOS-Bundle ist eingefroren**: Alles im Web-Build gilt bis zum nächsten
  App-Store-Release. Schalter, die schnell umlegbar sein müssen, gehören in Railway-Env
  und kommen per API. Ältere Bundles beim Verkaufen per `iosClientMaySell` ausschließen.
- **Rückwärtskompatible API**: Alte iOS-Bundles rufen weiter alte Formen auf
  (z. B. Club-Anlage ohne `club_type` = Bundle 1.4.1). Felder nie stillschweigend
  verpflichtend machen.
- **`npx cap sync ios`** nach jedem neuen Capacitor-Plugin, sonst fehlt es nativ.
- **Xcode 27** baut eine App, die auf iOS 27 nicht startet — bei Xcode 26 bleiben,
  bis der UIScene-Umbau gemacht ist.
- **Overlays unter der Footer-Kapsel**: `-webkit-overflow-scrolling` und Overlays
  innerhalb von `#root` landen unter der Kapsel → Portal nach `<body>`.
- **Datumslogik**: Tageslimits, Budgets und Kalendertage rechnen serverseitig in **Wiener Zeit** (`Europe/Vienna`),
  nicht UTC und nicht Gerätezeit.
- **Geocoding-Fehler** nicht lange cachen (vorübergehend ≠ „gibt’s nicht“).
- **Retries**: Der API-Client wiederholt nur, was sicher ist — keine pauschalen
  Wiederholungen einbauen (früher ein 4×-Lastmultiplikator).
- **Text-Moderation ist fail-open**: Fällt OpenAI aus, geht die Nachricht durch;
  die deterministische Blocklist läuft immer.
- **Öffentliches Repo**: Actions-Logs sieht jeder. Keine Secrets in `echo`, keine
  Build-Artefakte hochladen.

## Wenn Tests komisch sind

- Frontend-Seitentests rendern ganze Seiten in jsdom; der Timeout ist auf 15 s
  erhöht. Ein Timeout unter Last ist meist kein echter Fehler — einzeln erneut laufen lassen.
- Backend-Mocks antworten über SQL-Tags. Ändert sich das Tag oder der SQL-Text,
  bekommt der Test still `rows: []` — erst den Mock prüfen, dann den Code.
- Tests mit festem Datum faulen: `EventDealEditor.test.jsx` nutzte `2026-12-05`
  als Event-Datum; ab dem 05.12. verbot `min=heute` am „Sichtbar bis“-Feld das
  Absenden (3 Tests rot, Tobi 09.12.2026). Immer relativ zu `Date.now()` rechnen.
- Der Smoke-Test braucht Docker (`npm run test:smoke:local`) oder ein
  `SMOKE_DATABASE_URL`.

## `npm audit fix` bricht im Backend ab (09.12.2026)

`npm audit fix` (auch `--package-lock-only`) endet im Backend mit
`Cannot read properties of null (reading 'edgesOut')`. Funktioniert hat
`npm update <betroffene Pakete>` — die Lockfile-Versionen steigen, `package.json`
bleibt. Danach `npm audit --omit=dev --audit-level=high` prüfen.

## Betriebsstatus zeigt nur „gesetzt“, nicht „gültig“ (B03, 09.12.2026)

`GET /api/admin/ops-status` (Karte „Betrieb“) prüft Variablen und Verbindungen,
nie Secret-Werte, Guthaben oder Pläne. Replika-Anzahl ist von der App aus nicht
ermittelbar. „Alles in Ordnung“ ersetzt deshalb die Liste „Nur in Railway“ in
`betrieb.md` nicht. Neue Einträge im Endpunkt dürfen nur Ja/Nein oder Zahlen
liefern, nie Werte.

## Geteilte Links brauchen ein gemerktes Ziel (B04, 09.12.2026)

`ProtectedRoute` speichert Pfad + Query eines geteilten Links in `safeStorage`
(`jamie_post_auth_target`, 1 h gültig, nur interne Pfade, siehe
`utils/authRedirect.js`). `postAuthPath` und das Ende von `OnboardingClubs`
lesen es. Nicht mit `navigate('/home')` umgehen. Das Ereignis `signup_from_shared_link` kommt mit B08 (Register.jsx, nur mit
Zustimmung). Offen: Universal Links nicht auf dem Gerät geprüft.

## Herkunft der Registrierung (B08, 09.12.2026)

`utils/attribution.js` merkt die erste Berührung (utm_*, `/r/<code>` → `invite`,
Referrer-Domain) 30 Tage in `safeStorage` — **nur nach „Ja“ im Analytics-Banner**.
Vorher liegt sie nur im Arbeitsspeicher und wird beim Zustimmen gespeichert
(`ConsentBanner` → `persistFirstTouch`). Ohne Zustimmung: nichts gespeichert,
nichts gesendet → Konto zählt im Admin als „unbekannt“. Eine Berührung ganz ohne
Hinweis wird nicht gespeichert (blockiert keine spätere mit UTM); gesendet wird
dann `direct` (Web) bzw. `in_app` (native App). `app_store`/`play_store` lassen
sich ohne Store-Referrer nicht unterscheiden. Spalten `users.signup_*` sind
bewusst nicht in `CRITICAL_SCHEMA_PROBES`: fehlen sie, fällt nur die Zuordnung
aus. Aktivierungsquote je Quelle kommt mit B09.
lesen es. Nicht mit `navigate('/home')` umgehen. Offen: Analytics-Ereignis
„Registrierung aus geteiltem Link“ erst mit B08; Universal Links nicht auf dem
Gerät geprüft.

## Link-Vorschau (B05, 09.12.2026)

Crawler (WhatsApp, iMessage, Telegram) führen kein JavaScript aus: die og:-Tags
für `/group|/club|/deal/:id` setzt der SPA-Catch-all in `server.js` über
`utils/linkPreview.js`, nicht React. Nur Titel, Zeit, Bezirk/Stadt, freie Plätze,
nie Adresse oder Namen; privat/abgesagt/unbekannt/DB-Ausfall → Standard-HTML.
Ergebnis 5 min im Cache. `og:url` nimmt das erste `FRONTEND_URL`. Standardbild:
`node backend/scripts/make-og-image.js`. Treffen ohne eigenes Bild nutzen
`image_url` direkt (kein 1200×630-Zuschnitt). Nach Deploy mit dem Facebook
Sharing Debugger prüfen.

## Öffentliche Vorschau (B07, 09.12.2026)

`/group/:id` und `/club/:id` sind nicht mehr nur `ProtectedRoute`: `PublicOrProtected`
in `App.jsx` zeigt Gästen `PublicPreview`, Eingeloggten die volle Seite. Daten
kommen aus `GET /api/public/groups|clubs/:id` (eigener Limiter 120/min/IP, 2 min
Cache); neue Felder gehören nur dann in `toPublicPreview`, wenn sie auch im
Gruppenchat öffentlich sein dürfen. `noindex` setzt nur das Frontend (Meta per JS);
`robots.txt` (statisch, `frontend/public`, Domain fest eingetragen) und `/sitemap.xml` (dynamisch, nur freigegebene öffentliche Clubs, 1 h Cache) gibt es seit Tobis Ja vom 09.12.2026. Aus dem
Vorschau-Knopf „Mitmachen“ führt `savePendingTarget` (B04) zurück zum Treffen.

