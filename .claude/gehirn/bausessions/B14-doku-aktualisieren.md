# B14 · Projektdoku auf echten Stand bringen

**Priorität** P2 · **Aufwand** S · Übersicht: [offen.md](../offen.md)

Veraltete Doku schickt Menschen und Claude in die falsche Richtung.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: README und die Betriebs-/Store-Dokus an den Code angleichen. Die bekannten Abweichungen stehen in `.claude/gehirn/fallen.md` („Doku, die dem Code widerspricht“).

Vorgehen:
1. Jede Zeile aus `fallen.md` im Code gegenprüfen, dann in `README.md` korrigieren (Locales, Cron-Plan aus `server.js`, Startmärkte, Bundle-IDs, Zahlungswege RevenueCat/Play/Stripe-aus, Android-Version aus `twa/twa-manifest.json`).
2. `RELEASE-CHECKLIST.md` „Outstanding blockers“: Erledigtes abhaken bzw. als hinfällig markieren (Stripe-Live, Apple Team ID); offene Punkte an `offen.md` verweisen.
3. `store/DATA-SAFETY.md`, `BACKUP-KONZEPT.md` (Checkliste §-Ende: Drills sind gelaufen) und `store/STRIPE-MEETING-CHECKLIST.md` (Kopfnotiz „hinfällig seit 26.10.2026“) — nur abhaken, was belegbar ist; Unklares als Frage an Tobi sammeln.
4. `.env.example`: Ungenutztes kennzeichnen, fehlende Variablen (mindestens `APNS_*` und `SOCKET_CSP_ORIGIN`; alle `process.env.*` aus `backend/src` gegen die Datei abgleichen) mit Kommentar ergänzen — **ohne echte Werte**.
5. Danach die korrigierten Zeilen aus `fallen.md` entfernen.

Fertig, wenn: PR nur mit Doku, Liste offener Fragen an Tobi im PR-Text.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B14 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B14-doku-aktualisieren.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
