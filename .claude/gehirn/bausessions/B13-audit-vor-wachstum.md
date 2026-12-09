# B13 · Folge-Audit vor der Wachstumsphase

**Priorität** P2 · **Aufwand** L · Übersicht: [offen.md](../offen.md)

Seit dem letzten Audit sind Communities, Umfragen, Hall of Fame, Partner und Club-Nachrichten dazugekommen.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`, `AUDIT-2026-09-15.md` und `.claude/gehirn/architektur.md`. Antworte auf Deutsch.

Aufgabe: Einen Audit im Stil von `AUDIT-2026-09-15.md` durchführen, fokussiert auf das, was bei 10.000 Nutzern bricht oder Vertrauen kostet.

Umfang:
1. Die 30 nie verifizierten Befunde vom 15.09. sind nicht im Repo — beginne mit frischen Linsen, nicht mit Raten.
2. Linsen: DB-Skalierung (Feed, Hall of Fame, Freunde-Hub, Benachrichtigungen bei 10× Daten), Realtime/Socket, Push-Fanout und Budgets, Jobs bei 2+ Replikas, Sicherheit/Autorisierung neuer Endpunkte (Communities, Umfragen, Partner, Deals an Events), Moderation/Melden, Datenschutz (Ort, öffentliche Daten), Frontend-Performance (Bundle, große Seiten `Home.jsx`, `GroupDetail.jsx`, `ChatPage.jsx`).
3. Jede Linse höchstens 8 Befunde; jeden Befund mit Fundstelle und Reproduktionsweg belegen oder verwerfen. Nichts behaupten, was nicht im Code steht.
4. Ergebnis `AUDIT-<Datum>.md` (Gliederung wie der letzte: HOCH/MITTEL/NIEDRIG, „geprüft und entkräftet“, „Was offen ist“).
5. Nur HOCH-Befunde mit klarem, kleinem Fix in diesem PR beheben (je ein Commit + Test); alle anderen als neue `B..`-Zeilen in `.claude/gehirn/offen.md` mit eigener Startnachricht in `bausessions/`.

Fertig, wenn: Audit-Datei im PR, `offen.md` aktualisiert.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B13 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B13-audit-vor-wachstum.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
