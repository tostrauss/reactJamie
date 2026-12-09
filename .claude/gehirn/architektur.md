# Architektur — wo was liegt

Monorepo ohne Workspaces: `backend/` und `frontend/` haben je ein eigenes
`package.json` und `package-lock.json`. Beide sind ES-Module (`"type": "module"`),
Node ≥ 20.

```
reactJamie/
├── backend/            Express + Socket.IO + PostgreSQL (API unter /api)
├── frontend/           React 18 + Vite (PWA, Capacitor-Hülle für iOS/Android)
├── twa/                Android Trusted Web Activity (Skripte 1–5, RUNBOOK.md)
├── store/              Store-Texte, IAP-/StoreKit-/Play-/Stripe-Anleitungen
├── loadtest/           HTTP- und Socket-Lasttests
├── website/, marketing/ Landingpage (statisch: index.html + i18n.js + img/) und Material
├── Dockerfile          Multi-Stage: baut Frontend, Express liefert es aus (Railway)
├── railway.toml        Deploy-Konfiguration, Healthcheck GET /api/health
└── .github/workflows/  ci.yml, ios-build.yml (Mac in der Cloud), backup.yml (täglich)
```

## Backend (`backend/src/`)

| Ort | Inhalt |
|---|---|
| `server.js` | Einstieg: Express, Helmet/CSP, Rate-Limits, Raw-Body-Webhooks **vor** `express.json`, Routen, Cron-Jobs, Startup-Migrationen (erst `listen`, dann `migrate`). |
| `socket.js` | Socket.IO mit Redis-Adapter: Räume, Präsenz, Tippen. **Nachrichten werden über HTTP zugestellt**, nicht über `send_message`/`send_dm`. |
| `routes/*Routes.js` | Je ein Router pro Prefix (`/api/groups`, `/api/clubs`, `/api/dm`, …). Nur Verdrahtung + Middleware. |
| `controllers/*Controller.js` | Geschäftslogik. Große Brocken: `groupController`, `clubController`, `messageController`, `adminController`. |
| `middleware/` | `auth.js` (`authenticate`, `optionalAuth`, `requireAdmin`, `requireCompleteProfile`, Session-Cache), `errors.js` (`AppError`, `asyncHandler`, `finalErrorHandler`), `rateLimiter.js`, `sanitize.js`, `geofence.js`, `requirePayments.js`. |
| `config/database.js` | `pg`-Pool. Alles läuft über `db.query(sql, params)` — **immer parametrisiert**. |
| `config/migrations.js` | Quelle der Wahrheit fürs Schema. `runStartupMigrations()` mit vielen `migrate(name, fn)`-Blöcken, am Ende Schema-Probes (`CRITICAL_SCHEMA_PROBES`) für `/api/health`. Die `*_migration.sql`/`schema.sql` sind nur Schnappschüsse. |
| `config/features.js` | Server-seitige Schalter (Zahlungen, Boost-Einzelkäufe, Stripe-Abos, Empfehlungs-Credits, iOS/Play-Kauf). |
| `config/moderation.js` | `checkTextSafety` (Blocklist + OpenAI Moderation, fail-open) und Bild-Moderation (Sightengine). |
| `config/storage.js`, `imageProcessor.js`, `imageVariants.js` | Uploads nach Cloudflare R2/S3, `sharp`-Varianten (Vorschaubilder unter `uploads/thumbs-c/`, `?size=thumb&v=2`). |
| `jobs/` | Cron-Arbeit: Analytics-Rollup/-Purge, Erinnerungen, Nudges, Club-Nachrichten, Backups, Partner-Leads-Purge. |
| `services/entityLifecycle.js` | Gemeinsamer Lebenszyklus der polymorphen `groups`-Tabelle (Treffen, Clubs, Club-Events): Anlegen samt Owner atomar, Absagen in Häppchen. Fixes für Gruppen **und** Clubs gehören hierher, nicht doppelt in beide Controller. |
| `utils/` | `geocode.js` (Nominatim), Hall-of-Fame-SQL, Push-Budget u. a. |

### Cron-Plan (`server.js`, Zeiten in UTC bzw. Server-Zeit)

| Wann | Job |
|---|---|
| `*/14 * * * *` | Self-Ping (nur Prod) |
| `30 2 * * *` | Analytics-Tagesrollup (`analytics_daily`) |
| `0 3 * * *` | Analytics-Purge > 90 Tage (in Häppchen, mit Advisory-Lock) |
| `10 3 * * *` | Partner-Leads-Purge (12 Monate) |
| `15 3 * * *` | DB-Backup in den WORM-Tresor (nur mit `BACKUP_*`-Env) |
| `0 18 * * *` | Kategorie-Push-Digest (Monatsbudget) |
| `*/15 * * * *` | Engagement-Nudges |
| `5,20,35,50 * * * *` | Event-Erinnerungen |
| `10,25,40,55 * * * *` | Automatische Club-Nachrichten |
| `0 4 * * *` | Freundschaftsanfragen ablaufen lassen |
| `30 4 * * 0` | Medien-Backup (wöchentlich) |

Jobs, die mehrere Railway-Instanzen sehen könnten, **beanspruchen Zeilen atomar**
(`UPDATE … RETURNING`) oder nehmen ein Advisory-Lock — neue Jobs genauso bauen.

## Frontend (`frontend/src/`)

| Ort | Inhalt |
|---|---|
| `App.jsx` | Router (React Router v6), `ProtectedRoute`/`AuthRoute`, Lazy-Loading. |
| `pages/` | Eine Datei pro Bildschirm. Große: `Home`, `GroupDetail`, `ChatPage`, `ChatList`, `ClubDetail`, `SettingsPage`. |
| `components/` | Wiederverwendbare Teile: Karten, Sheets, Modals, Admin-Abschnitte. |
| `context/` | `AuthContext` (Nutzer, Token, Entwürfe), `SocketContext`, `NetworkContext`, `ToastContext`. |
| `hooks/` | Gesten und Verhalten: `useSheetSwipeDown`, `useSwipeBack`, `useSwipeDismiss`, `useChatViewport`, `usePollVotes`, `useVoiceRecorder` … |
| `utils/api.js` | Axios-Instanz mit Token **nur im Speicher** (nie `localStorage`), Single-Flight-Refresh, Circuit-Breaker und Retry nur für sichere Fälle. Endpunkte als Namensräume (`auth`, `users`, `groups`, `clubs`, `messages`, `directMessages`, `friends`, …) — ein neuer Endpunkt bekommt dort eine Methode, Seiten rufen nie `axios` direkt. Auf iOS/Android ist der Origin `NATIVE_API_ORIGIN` (`platform.js`). |
| `utils/apiError.js` | `serverErrorMessage(err, t)` — `code` → `errors.CODE`, sonst deutscher Server-Satz. |
| `utils/platform.js` | Plattform-Erkennung (`isNativeIOS`, `isTWA` …) und Kauf-Schalter (`purchasesEnabled`, `isIosIapActive`, `proUpsellAllowed`). |
| `utils/place.js` | Ortsdarstellung: Bezirk/Stadt statt Adresse. |
| `utils/images.js` | Bild-URLs und Varianten. |
| `i18n/` | i18next; `de.json` gebündelt, andere Sprachen lazy. |
| `styles/` | Eine CSS-Datei pro Bereich (`home.css`, `chat.css`, …) plus `global.css`. Kein CSS-in-JS, kein Tailwind. |
| `sw.js` | Service Worker (PWA, Web-Push). |
| `__tests__/` | Vitest + React Testing Library (jsdom), flach in einem Ordner. |

### Native Hülle

- **iOS**: Capacitor 8, Projekt in `frontend/ios/App`. Bundle enthält den Web-Build —
  was im Bundle steckt, ist bis zum nächsten App-Store-Release eingefroren. Darum
  kommen Kauf-Schalter **zur Laufzeit** vom Server (`GET /api/iap/config`).
- **Android**: TWA lädt die Live-Web-App; `assetlinks.json` in `frontend/public/.well-known/`.

## Zahlungswege (Stand im Code prüfen: `features.js`, `platform.js`)

- iOS: Apple-Abos über **RevenueCat** (`revenueCatController.js`, Webhook + Sync).
- Android: Google Play Billing (`googleIapController.js`, `utils/playBilling.js`).
- Web: Stripe — Neukauf **aus**, nur Bestandskunden (Portal, Kündigung, Widerruf, Webhooks).
- Abo-Zeilen tragen das Store-Präfix in `stripe_customer_id` (`apple:`, `google:`),
  damit Stripe-only-Endpunkte sie nicht anfassen.

## Datenflüsse, die man kennen muss

- **Chatnachricht**: Client → `POST` (HTTP) → `messageController` / `deliverGroupMessage`
  → DB → Socket-Emit in den Raum → Push an stumme/abwesende Mitglieder.
- **Upload**: `uploadRoutes` → Moderation → `sharp`-Varianten → R2 → URL mit Versionsparameter.
- **Boot**: `listen` → `/api/health` grün → Migrationen laufen → Schema-Probes; nur ein
  bewiesener Schemafehler (`42P01`/`42703`) setzt Health auf „degraded“.
