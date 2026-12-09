# B02 · Sicherheitslücken in Abhängigkeiten schließen

**Priorität** P0 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

DoS-Lücken in Uploads, Kompression und WebSockets brechen genau bei Lastspitzen.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Schließe die Sicherheitslücken, wegen derer `npm audit --omit=dev --audit-level=high` im Backend die CI rot macht (Stand 02.12.2026: 21 Lücken, davon 12 high und 2 critical — u. a. body-parser, compression, multer, ws, fast-xml-parser).

Vorgehen:
1. `cd backend && npm ci && npm audit --omit=dev --json` — Tabelle: Paket, Schwere, direkt oder transitiv, welche direkte Abhängigkeit es mitbringt, Fix-Version, Breaking Change ja/nein.
2. Zuerst `npm audit fix` ohne `--force`. Danach gezielt direkte Abhängigkeiten anheben (express, compression, multer, socket.io, @aws-sdk/*, @parse/node-apn …). Für transitive Pakete ohne Upstream-Fix `overrides` in `package.json` nur, wenn die Fix-Version semver-kompatibel ist.
3. Bei Major-Sprüngen (z. B. multer 2.x, Express 5): Changelog lesen, betroffene Stellen anpassen, Uploads (`uploadRoutes.js`, `mediaRoutes.js`) und Webhooks mit Raw-Body (`server.js`, vor `express.json`) besonders prüfen.
4. `npm run lint`, `npm test`, `npm run test:smoke:local` (Docker) laufen lassen.
5. Dasselbe fürs Frontend, falls dort high/critical gemeldet werden.
6. `.github/dependabot.yml` ansehen: Gruppen für Patch/Minor einrichten, falls noch nicht da, damit das nicht wieder aufläuft.

Fertig, wenn: `npm audit --omit=dev --audit-level=high` in beiden Paketen ohne Befund, alle Tests grün, PR mit der Tabelle aus Schritt 1 (vorher/nachher) im Text.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B02 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B02-sicherheitsluecken-abhaengigkeiten.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
