# B12 · Fehlermeldungen in allen Sprachen (Einstiegs-Flows zuerst)

**Priorität** P2 · **Aufwand** M pro Bereich · Übersicht: [offen.md](../offen.md)

FR-, ES- und IT-Nutzer sehen bei Fehlern deutsche Sätze — genau beim Einstieg.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Server-Fehler in den Einstiegs-Flows bekommen einen `code` und Übersetzungen, damit `serverErrorMessage` (`frontend/src/utils/apiError.js`) sie in der Sprache des Nutzers zeigt.

Ist-Zustand (belegt, 09.12.2026): etwa 724 `res.status(..).json({ error: '…' })` ohne `code`, 128 mit. Muster: Audit 15.09., Befund 23; `AppError(status, 'Deutscher Satz', 'CODE')`.

Reihenfolge (pro Sitzung ein Block, nicht alles auf einmal):
1. Registrierung, E-Mail-Code, Login, Passwort vergessen (`authController.js`).
2. Treffen beitreten/verlassen, Anfragen (`groupController.js`, `clubController.js`).
3. Erstellen von Treffen/Clubs, Uploads (`uploadRoutes.js`).
4. Chat und DMs.

Pro Block:
1. Liste der Antworten im Bereich mit vorgeschlagenem Code (GROSS_MIT_UNTERSTRICH, sprechend) — Codes eindeutig im ganzen Backend.
2. Code ergänzen, deutschen Satz als Fallback behalten. Handler nur auf `asyncHandler` umbauen, wenn du ihn ohnehin anfasst.
3. `errors.CODE` in `de`, `en`, `es`, `fr`, `it` — natürlich formuliert, „du“, kurz. `i18n-parity.test.js` muss grün sein.
4. Frontend-Stellen in diesem Flow, die `data.error` direkt anzeigen, auf `serverErrorMessage(err, t)` umstellen.
5. Tests: je Code mindestens ein Backend-Test, der `code` prüft, und ein Frontend-Test für eine übersetzte Anzeige.

Fertig, wenn: Block 1 komplett, PR offen; Zahl „ohne code“ vorher/nachher im PR. Diese Bausession bleibt offen, bis alle vier Blöcke erledigt sind — passe die Zahlen in `offen.md` an.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B12 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B12-fehler-in-allen-sprachen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
