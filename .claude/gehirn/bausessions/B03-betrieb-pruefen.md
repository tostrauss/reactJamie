# B03 · Produktionsbetrieb für Wachstum prüfen

**Priorität** P0 · **Aufwand** S + Tobi in Railway · Übersicht: [offen.md](../offen.md)

Ohne Redis darf nur eine Replika laufen; Pool, Mail-Limit und Push entscheiden, ob eine Spitze hält.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`, `store/2M2M-TV-READINESS.md` und `loadtest/README.md`. Antworte auf Deutsch.

Aufgabe: Erstelle eine Prüfliste, mit der Tobi in 15 Minuten in Railway feststellen kann, ob die Produktion für 10.000 Nutzer bereit ist, und baue einen Admin-Endpunkt, der den Stand ohne Railway-Zugang zeigt.

Teil A — Code lesen und Liste bauen (`.claude/gehirn/betrieb.md`):
- Redis: `server.js` warnt „REDIS_URL not set — … do NOT scale replicas“. Socket.IO-Adapter und Rate-Limit-Store hängen daran.
- DB-Pool: `config/database.js` `DB_POOL_MAX` (Prod-Default 50). Regel: `DB_POOL_MAX × Replikas < max_connections − Reserve`.
- Push: `APNS_*` (Log „[APNs] Provider initialized“), VAPID.
- Moderation: `SIGHTENGINE_*`, `OPENAI_API_KEY` — `store/DATA-SAFETY.md` darf nur behaupten, was aktiv ist.
- E-Mail: Resend-Plan, Sekundenlimit (siehe `store/2M2M-TV-READINESS.md`).
- Backups: Managed Backups + `BACKUP_*`, `/api/admin/backup-status`.
- Sentry, `FRONTEND_URL`, `PAYMENTS_ENABLED`/`IOS_IAP_ENABLED`/`PLAY_BILLING_ENABLED`, `ALLOWED_COUNTRIES`.
Für jeden Punkt: Variable, wie man es im Log oder per Endpunkt sieht, Sollwert, was passiert wenn falsch.

Teil B — `GET /api/admin/ops-status` (nur `requireAdmin`): liefert nur Ja/Nein und Zahlen, **niemals Werte von Secrets**: redis verbunden, Pool max/aktiv/wartend, APNs bereit, VAPID gesetzt, Sightengine/OpenAI aktiv, Sentry aktiv, Backup bereit, Zahlungsschalter, Anzahl Instanzen falls ermittelbar. Mit Test. Im Admin-Dashboard eine kleine Karte „Betrieb“ (alle fünf Locales).

Fertig, wenn: `betrieb.md` existiert und in `CLAUDE.md`-Tabelle verlinkt ist, Endpunkt + Karte getestet, PR offen. In der PR-Beschreibung die Liste der Dinge, die Tobi in Railway selbst ansehen muss.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B03 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B03-betrieb-pruefen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
