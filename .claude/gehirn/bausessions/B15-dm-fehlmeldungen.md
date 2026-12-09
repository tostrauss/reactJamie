# B15 · Falsch zugeordnete DM-Meldungen bereinigen

**Priorität** P2 · **Aufwand** S + Tobi an der DB · Übersicht: [offen.md](../offen.md)

Melder haben nie eine Antwort bekommen, und möglicherweise wurde eine fremde Gruppennachricht gelöscht.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md` und `AUDIT-2026-09-15.md`. Antworte auf Deutsch.

Aufgabe: Ein sicheres, nur lesendes Skript plus Anleitung, mit dem Tobi die zwischen Commit `034bc4e` und dem Fix falsch zugeordneten Meldungen findet und bearbeitet.

Hintergrund: `AUDIT-2026-09-15.md`, Nachtrag „Offen fuer Tobi: bereits eingegangene Fehlmeldungen“ — dort steht die Abfrage (Meldungen vom Typ `message`, deren Melder kein Mitglied der Gruppe der getroffenen Nachricht ist).

Vorgehen:
1. `backend/scripts/find-misrouted-reports.js`: nur `SELECT`, liest `DATABASE_URL`, gibt eine Tabelle aus (Meldungs-ID, Zeitpunkt, Grund, ob die getroffene Gruppennachricht gelöscht/versteckt wurde, ob es eine plausible DM des Melders an den Gemeldeten im selben Zeitfenster gibt). Keine Nachrichteninhalte und keine Namen ausgeben, nur IDs.
2. Optionaler zweiter Modus `--mark` (erst nach Tobis Ja): markiert Treffer als „zurückgestellt“ statt erledigt, in einer Transaktion, mit Trockenlauf als Standard.
3. Wiederherstellung einer fälschlich versteckten Gruppennachricht: prüfen, ob der Takedown den Inhalt behält; wenn ja, Vorgehen beschreiben, nicht automatisch ausführen.
4. Test mit gemockter DB; Anleitung in `BACKUP-SETUP-ANLEITUNG.md`-Stil als Abschnitt in `AUDIT-2026-09-15.md` ergänzen.

Fertig, wenn: PR offen. Ausführen gegen Produktion macht nur Tobi.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B15 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B15-dm-fehlmeldungen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
