# B08 · Messen, woher Nutzer kommen

**Priorität** P1 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Flyer, TV, Instagram und Einladungen ohne Zuordnung heißt Marketing raten.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Für jede Registrierung festhalten, über welchen Kanal sie kam, und das im Admin-Dashboard zeigen.

Ist-Zustand (belegt): Kein `utm` im Code. Das Dashboard zeigt Land (`users.country`) und Wachstum (`analytics_daily`, `jobs/analyticsRollup.js`). Flyer haben QR-Codes (`marketing/`), Empfehlungscodes existieren.

Vorgehen:
1. Erstkontakt merken: Beim ersten App-Aufruf `utm_source`, `utm_medium`, `utm_campaign`, `ref` (Einladungscode), Referrer-Domain und Einstiegspfad in `safeStorage` (erste Berührung gewinnt, 30 Tage). Keine IP, keine Geräte-ID.
2. Bei der Registrierung mitsenden; Migration: `users.signup_source`, `signup_medium`, `signup_campaign`, `signup_referrer` (nullable, kurze Längen, im `migrate()`-Stil mit kurzem `lock_timeout`).
3. Native Installationen: Wert `app_store` / `play_store` bzw. `in_app`, wenn kein UTM vorhanden.
4. QR-Codes: `marketing/make_flyer_qr.py` so anpassen, dass Flyer `?utm_source=flyer&utm_campaign=<name>` tragen; Anleitung in `marketing/README.md`.
5. Admin: Abschnitt „Woher kommen Nutzer“ — Registrierungen pro Quelle/Kampagne für 7/30/90 Tage, plus Aktivierungsquote je Quelle, sobald B09 existiert. Texte in fünf Locales. CSV-Export, falls der Admin das schon für andere Daten kann (`utils/csv.js`).
6. Datenschutz: Zweck in `PrivacyPolicy.jsx` ergänzen (Vorschlag), Consent-Banner (`ConsentBanner.jsx`) beachten — wenn Analytics nur mit Zustimmung läuft, gilt das hier auch.
7. Tests: erste Berührung gewinnt, Ablauf, Speichern bei Registrierung, Admin-Aggregation.

Fertig, wenn: Tests grün, PR offen mit Beispiel-Links für Tina (Instagram, Flyer, TV).

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B08 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B08-herkunft-messen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
