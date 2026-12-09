# B05 · Link-Vorschau für geteilte Treffen und Clubs

**Priorität** P1 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Eine Vorschau mit Titel, Datum, Bezirk und Bild ist der Grund, warum jemand im Gruppenchat draufdrückt.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Geteilte Links auf Treffen, Clubs und Deals sollen in WhatsApp, iMessage, Instagram und Telegram eine eigene Vorschau zeigen.

Ist-Zustand (belegt): `frontend/index.html` und `website/index.html` verweisen auf `https://app.jamie-app.com/og-image.png` — die Datei gibt es im Repo nicht. In Produktion liefert `server.js` (`app.get('*')`, ca. Zeile 595) für jeden Pfad dasselbe `index.html` → alle Links haben dieselbe (kaputte) Vorschau.

Vorgehen:
1. Standardbild: `frontend/public/og-image.png` (1200×630, Marke Coral `#FD7666` auf `#231B43`, JAMIE-Wortmarke aus `public/jamie-wordmark.png`). Per Skript erzeugen (z. B. mit `sharp` im Backend-Werkzeugordner), Skript mit einchecken.
2. Im SPA-Catch-all von `server.js` für `/group/:id`, `/club/:id`, `/deal/:id`: Datensatz lesen (nur öffentlich sichtbare, nicht abgesagte, nicht private, freigegebene Einträge) und `og:title`, `og:description`, `og:image`, `og:url`, `twitter:*` in das `index.html` einsetzen. Sonst Standard.
   - Beschreibung: Datum/Uhrzeit (Wiener Zeit) · **nur Bezirk/Stadt** (gleiche Logik wie `frontend/src/utils/place.js`, serverseitig spiegeln) · freie Plätze. **Keine Adresse, keine Teilnehmernamen.**
   - Bild: Titelbild des Treffens/Clubs als Variante 1200×630 (`imageVariants.js`), sonst Standardbild.
   - HTML sauber escapen (XSS!), Ergebnis kurz cachen (`utils/cache.js`), DB-Ausfall → Standard-HTML, niemals 500.
3. Tests: Escape, privat/abgesagt → Standard, Bezirk statt Adresse, Cache.
4. `website/index.html` auf dasselbe Bild zeigen lassen.

Fertig, wenn: Tests grün, im PR ein Beispiel-HTML-Kopf für ein Treffen; Hinweis an Tobi, nach Deploy mit dem Facebook Sharing Debugger zu prüfen.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B05 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B05-link-vorschau.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
