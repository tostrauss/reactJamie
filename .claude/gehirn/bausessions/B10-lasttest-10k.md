# B10 · Lasttest auf Staging für 10.000 Nutzer

**Priorität** P2 · **Aufwand** M + Staging · Übersicht: [offen.md](../offen.md)

Es gibt die Skripte, aber keine dokumentierten Grenzen.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`, `loadtest/README.md` und `store/2M2M-TV-READINESS.md`. Antworte auf Deutsch.

Aufgabe: Messen, wie viel die heutige Railway-Einrichtung trägt, und festhalten, was für 10.000 registrierte (≈ 1.500–2.500 täglich aktive, Spitze ≈ 300–500 gleichzeitige) Nutzer nötig ist.

Voraussetzung: Eine Staging-Umgebung (Railway-Duplikat mit eigener DB und `REDIS_URL`). **Nie gegen Produktion.** Gibt es keine, stopp nach Schritt 1 und gib Tobi die genaue Anleitung, sie anzulegen.

Vorgehen:
1. `loadtest/README.md` und `backend/scripts/loadtest-signup.js` lesen; Profil für 10.000 definieren (Feed lesen, Gruppe öffnen, Chat schreiben, Registrierungen, Socket-Verbindungen) und in `loadtest/` als Szenario-Datei anlegen.
2. Testdaten erzeugen (Skript, nur Staging): realistische Zahl Treffen/Clubs/Nachrichten.
3. Läufe: k6 `http-load.js` gestuft (100 → 500 → 1.000 VUs), `socket-storm.js` bis 2.000 Verbindungen, Signup-Burst wie TV-Spitze.
4. Messen: p95/p99 je Endpunkt, Fehlerquote, DB-Pool (Log „pool exhausted“), CPU/RAM, langsamste Abfragen (`pg_stat_statements`, falls verfügbar).
5. Ergebnisbericht `loadtest/ERGEBNIS-<Datum>.md`: Grenzen, Engpässe, empfohlene Railway-Einstellung (Replikas, `DB_POOL_MAX`, Postgres-Plan, Redis), und konkrete Code-Fixes als neue Zeilen für `.claude/gehirn/offen.md`.
6. Nur offensichtliche, kleine Fixes (fehlender Index, Cache) direkt im selben PR — Rest als neue Bausessions.

Fertig, wenn: Bericht im PR, neue offene Punkte eingetragen.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B10 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B10-lasttest-10k.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
