# Betrieb: ist die Produktion für 10.000 Nutzer bereit?

Stand 09.12.2026 (B03). Schnellster Weg: **/admin → Karte „Betrieb“** (liest
`GET /api/admin/ops-status`: nur Ja/Nein und Zahlen, nie Secrets). Was die Karte
nicht sehen kann, steht unten unter „Nur in Railway“. Gesamtzeit: ca. 15 Minuten.

## Was die Karte zeigt (und wann sie warnt)

| Punkt | Variable / Quelle | Sollwert | Wenn falsch |
|---|---|---|---|
| Redis | `REDIS_URL`, `REQUIRE_REDIS=true` | verbunden; Pflicht ab 2 Replikas | Rate-Limits und Chat-Fan-out pro Replika getrennt, `/api/health` bleibt 200. Boot-Log: „REDIS_URL not set … do NOT scale replicas“ |
| DB-Pool | `DB_POOL_MAX` (Prod-Default 50) | `DB_POOL_MAX × Replikas < max_connections − 10`; „wartend“ = 0 | Anfragen hängen, 10-s-Timeout, Log „[db-pool] At max capacity“ |
| iOS-Push | `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY`, `APNS_BUNDLE_ID` | Ja; Log „[APNs] Provider initialized“ | iOS-Nutzer bekommen keine Pushes, still |
| Web-Push | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Ja | Kein Web-/Android-Push |
| Bild-/Textmoderation | `SIGHTENGINE_API_USER`/`_SECRET`, `OPENAI_API_KEY` | Ja/Ja | Fail-open: unmoderierte Inhalte gehen durch. `store/DATA-SAFETY.md` darf nur behaupten, was aktiv ist |
| Sentry | `SENTRY_DSN` | Ja | Fehler unsichtbar |
| E-Mail | `RESEND_API_KEY`, `FRONTEND_URL` | Ja/Ja | Keine Bestätigungs-/Reset-Mails, kaputte Links |
| Backup | `BACKUP_R2_*`, `BACKUP_ENCRYPTION_KEY` | Ja; zusätzlich `/api/admin/backup-status` zeigt einen jungen Erfolg | Kein Offsite-Backup (Versicherungspflicht) |
| Zahlungen | `PAYMENTS_ENABLED`, `IOS_IAP_ENABLED`, `PLAY_BILLING_ENABLED` | bewusst „aus“ (`entscheidungen.md`) | Karte warnt hier nie: Schalter, kein Defekt |

## Nur in Railway ansehen (Tobi, 15 Minuten)

1. **Replikas** (Backend-Service → Settings → Deploy): Anzahl notieren. Ohne Redis genau 1. Die Anzahl ist von der App aus nicht ermittelbar.
2. **Redis-Service** vorhanden und `REDIS_URL` am Backend gesetzt; vor dem Hochskalieren `REQUIRE_REDIS=true`.
3. **Postgres → Variables/Settings**: `max_connections` des Plans; Rechnung `DB_POOL_MAX × Replikas` (2 Replikas → 40, 3 → 30). Die Karte zeigt `max_connections`, falls die DB `SHOW` erlaubt.
4. **Postgres → Backups**: Managed Backups aktiv (war Free-gesperrt); Boot-Log „[backup] ARMED“.
5. **Resend** (resend.com → Usage): Plan und Sekundenlimit. Ein Burst von Registrierungen läuft sonst in 429 (1 Retry ist eingebaut, mehr nicht).
6. **Sightengine/OpenAI**: Guthaben bzw. Kontingent der Pläne, nicht nur der Schlüssel.
7. **Sentry**: Projekt-Quota und Alarmregeln, nicht nur der DSN.
8. **Backend → Deploy-Logs**: kein „FATAL“, kein „At max capacity“, kein „[Redis:pub]“-Fehler.
9. **`ALLOWED_COUNTRIES`**: falls gesetzt, muss es FR, ES und IT enthalten (überschreibt den Standard in `middleware/geofence.js`).
10. **Speicher/CDN** (`STORAGE_*`): Bucket erreichbar, Medien nicht auf lokaler Platte (zwei Replikas teilen keine).

## Grenzen der Karte

- „Pool“ zeigt nur die Replika, die gerade antwortet.
- APNs „Ja“ heißt: Schlüssel vollständig und Provider gestartet, nicht: Apple hat die Zustellung bestätigt. Echtzeit-Test: Admin → Test-Push.
- Karte und Endpunkt zeigen nur, ob etwas gesetzt ist, nicht, ob der Schlüssel noch gültig oder das Konto bezahlt ist (Punkte 5–7).
