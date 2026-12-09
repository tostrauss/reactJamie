# B09 · Aktivierungs-Funnel im Admin-Dashboard

**Priorität** P1 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

10.000 Registrierungen bringen nichts, wenn die meisten nach Tag 1 weg sind.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Im Admin-Dashboard zeigen, wie viele neue Nutzer jeden Schritt schaffen: Registrierung → Onboarding fertig → Profilfoto → erstes Treffen/Club beigetreten → erste Nachricht geschrieben → an einem Treffen teilgenommen → wiedergekommen (D7).

Ist-Zustand (belegt): `jobs/analyticsRollup.js` schreibt täglich DAU/WAU/MAU, neue Nutzer und D1/D7/D30-Retention nach `analytics_daily`; `/api/admin/growth` liefert das. Frontend-Analytics sendet nur `app_open`, `screen_view`, `screen_leave`.

Vorgehen:
1. Schritte aus **vorhandenen Tabellen** ableiten statt neuer Events (Mitgliedschaften, Nachrichten, Teilnahme-/Bewertungsdaten, Profilfelder). Nur wo nötig ein serverseitiges Ereignis ergänzen.
2. Wöchentliche Kohorten (Registrierungswoche) mit Anteil je Schritt und Median-Zeit bis zum Schritt. Berechnung im Nacht-Rollup (vor dem 03:00-Purge), nicht live; Ergebnis in eigener Tabelle per `migrate()`.
3. Admin-Karte „Aktivierung“: Trichter für die letzten 8 Kohorten, größter Absprung markiert. Fünf Locales. B08 existiert (`users.signup_source`): Filter nach Quelle.
4. Tests mit gemockter DB im Stil von `tests/jobs/`, plus ein Smoke-Fall gegen echtes Postgres, falls SQL komplex ist.
5. Im PR: die drei größten Absprünge aus Testdaten erklären und vorschlagen, wie man sie produktseitig misst (ohne zu bauen).

Fertig, wenn: Tests grün, PR offen.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B09 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B09-aktivierungs-funnel.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
