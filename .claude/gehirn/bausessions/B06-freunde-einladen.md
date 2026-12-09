# B06 · „Freunde einladen“ mit persönlichem Link

**Priorität** P1 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Persönliche Einladungen sind für eine Social-App der billigste Wachstumskanal.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md` und `.claude/gehirn/produkt.md`. Antworte auf Deutsch.

Aufgabe: Jeder Nutzer bekommt einen persönlichen Einladungslink, sieht wie viele Freunde darüber gekommen sind, und Eingeladene müssen keinen Code abtippen.

Ist-Zustand (belegt): Bei der Registrierung wird ein Code in `referral_codes` angelegt (`authController.js`), `used_count` wird gezählt. In der App taucht der eigene Code nirgends auf; `Register.jsx` hat nur ein Freitextfeld. `REFERRAL_CREDITS_ENABLED = false` (Tina 24.06.2026: keine Gratis-Boosts) — **das bleibt so**, Einladungen bringen keine Credits.

Vorgehen:
1. Endpunkt „mein Einladungscode + Anzahl erfolgreicher Einladungen“ (vorhandene Tabelle nutzen, Migration nur falls nötig).
2. Link-Format `https://app.jamie-app.com/r/<code>` (oder `/?ref=<code>`): setzt den Code in `safeStorage`, leitet auf `/register` bzw. auf das Ziel aus B04 weiter. Registrierung füllt das Feld vor (weiter änderbar). Native: Pfad in AASA/`assetlinks.json` aufnehmen.
3. UI: Eintrag „Freunde einladen“ im Profil bzw. in den Einstellungen mit Teilen-Knopf (`utils/share.js`, nativer Share-Sheet) und vorformuliertem Text in allen fünf Locales; Zähler „X Freunde über dich dabei“.
4. Ein sanfter Hinweis nach dem ersten besuchten Treffen (`PostEventPrompts.jsx`) — nur einmal, abbestellbar.
5. Tests: Code wird übernommen, falscher Code bricht die Registrierung nicht, keine Credits vergeben, Teilen-Text.

Produktfrage an Tobi vor Schritt 4 (mit Empfehlung): Soll der Hinweis kommen, und soll es später eine Belohnung ohne Boosts geben (z. B. Abzeichen)?

Fertig, wenn: Tests grün, PR offen.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B06 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B06-freunde-einladen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
