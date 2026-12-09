# B01 · CI wieder grün

**Priorität** P0 · **Aufwand** S · Übersicht: [offen.md](../offen.md)

`main` ist rot. Solange CI rot ist, sieht niemand neue echte Fehler.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Bring die CI (`.github/workflows/ci.yml`) auf `main` wieder auf Grün.

Bekannter Stand (09.12.2026):
1. Frontend-Job scheitert bei `npm run lint`: `frontend/shot/run.cjs` ist ein Node-Skript (Puppeteer, Paywall-Screenshots für App Store Connect) und wird mit Browser-Globals gelintet → 19 × `no-undef` (`console`, `process`, `__dirname`, `require` …).
2. Backend-Job scheitert bei `npm audit --omit=dev --audit-level=high` — das ist Bausession B02, hier NICHT anfassen.

Vorgehen:
1. `cd frontend && npm ci && npm run lint` lokal reproduzieren.
2. In `frontend/eslint.config.js` einen eigenen Block für Node-Werkzeuge ergänzen (`files: ['shot/**/*.cjs']`, `sourceType: 'commonjs'`, `globals.node`) — nicht pauschal ignorieren, damit echte Fehler in dem Skript sichtbar bleiben. `shot/main.jsx` bleibt Browser-Code.
3. Danach `npm run lint`, `npm test`, `npm run build` und `npm audit --omit=dev --audit-level=high` im Frontend laufen lassen. Scheitert das Frontend-Audit, die Lücken auflisten und nur sichere Patch-/Minor-Updates machen.
4. Prüfen, ob die Warnungen (`unused-imports/no-unused-vars` bei `catch (err)`) mit `_err` bereinigt werden können, ohne Verhalten zu ändern — nur wenn klein.

Fertig, wenn: Frontend-Job lokal grün, PR offen, CI-Frontend-Job im PR grün.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B01 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B01-ci-gruen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
