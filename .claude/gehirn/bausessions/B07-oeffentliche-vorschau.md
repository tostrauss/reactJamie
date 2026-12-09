# B07 · Öffentliche Vorschauseite ohne Login

**Priorität** P1 · **Aufwand** L, nach B04 und B05 · Übersicht: [offen.md](../offen.md)

Nicht-Nutzer müssen sehen, was sie erwartet, bevor sie ein Konto anlegen.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md` und `.claude/gehirn/produkt.md`. Antworte auf Deutsch.

Aufgabe: Ein geteilter Link auf ein Treffen oder einen Club zeigt Nicht-Nutzern eine schlanke öffentliche Vorschau mit einem großen Knopf „Mitmachen“ → Registrierung → zurück zum Treffen (nutzt B04).

Voraussetzung: B04 (Rücksprung) und B05 (Link-Vorschau) sind gemergt. Prüfe das zuerst in `.claude/gehirn/offen.md`; wenn nicht, stopp und sag es Tobi.

Vorgehen:
1. **Produktfrage zuerst** an Tobi, mit Empfehlung: Welche Felder sind öffentlich? Empfehlung: Titel, Kategorie, Datum/Uhrzeit, Bezirk/Stadt, Titelbild, Anzahl Teilnehmer und freie Plätze, Club-Name. **Nicht**: Adresse, Namen/Fotos von Teilnehmern, Chat, Beschreibung nur gekürzt. Private Treffen und nicht freigegebene Clubs: nur „Dieses Treffen ist privat“.
2. Backend: `GET /api/public/groups/:id` und `/api/public/clubs/:id` mit `optionalAuth`, eigenes Rate-Limit, nur die freigegebenen Felder, Antwort-Cache.
3. Frontend: Route außerhalb von `ProtectedRoute`; eingeloggte Nutzer sehen weiter die volle Seite. Skeleton statt Kreisel, Marke wie die App, Datenschutz-/Impressum-Links.
4. SEO: `noindex` für private/abgesagte, sonst indexierbar; `robots.txt` und einfache `sitemap.xml` für öffentliche Clubs prüfen (Tobi fragen).
5. Tests für Feldfilter (keine Adresse, keine Namen), privat, abgesagt, eingeloggt vs. nicht.
6. Datenschutzerklärung (`PrivacyPolicy.jsx`) und `store/DATA-SAFETY.md`: prüfen, ob öffentliche Sichtbarkeit erwähnt werden muss — Vorschlag im PR.

Fertig, wenn: Tests grün, PR offen, Datenschutz-Hinweis an Tobi.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B07 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B07-oeffentliche-vorschau.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
