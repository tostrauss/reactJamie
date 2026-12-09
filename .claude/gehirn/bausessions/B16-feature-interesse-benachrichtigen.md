# B16 · Interessenten für Pro und Boost benachrichtigen

**Priorität** P2 · **Aufwand** S · Übersicht: [offen.md](../offen.md)

Diese Nutzer haben ausdrücklich gesagt, dass sie Bescheid wollen — eine der heißesten Gruppen für Pro.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`. Antworte auf Deutsch.

Aufgabe: Nutzer, die bei einem noch nicht gestarteten Feature „Benachrichtige mich“ gedrückt haben, einmalig benachrichtigen, wenn es verfügbar ist.

Ist-Zustand (belegt): `featureInterestController.js` speichert (user, feature) in `feature_interest`; Kommentar: „The actual launch notification is a later admin/cron step“. Pro ist auf iOS (RevenueCat) und Android (Play) verkaufbar, Stripe-Web-Neukäufe sind aus, Boost-Einzelkäufe sind aus (`features.js`).

Vorgehen:
1. Klären, welche Features in `feature_interest` vorkommen und welche davon heute auf welcher Plattform kaufbar sind (`features.js`, `platform.js`, `/api/iap/config`).
2. Admin-Aktion „Interessenten benachrichtigen“ pro Feature: Push über `sendPushToUsers` in der App-Sprache des Nutzers (`pushLocale.js`), plus In-App-Benachrichtigung; nur an Nutzer auf einer Plattform, auf der das Feature kaufbar ist; jede Person höchstens einmal (Spalte `notified_at`, atomar beanspruchen).
3. Trockenlauf zeigt die Anzahl je Plattform, bevor gesendet wird. Kein automatischer Versand.
4. Texte in fünf Locales; Pro-Hinweis darf auf iOS nur erscheinen, wenn `proUpsellAllowed()` gilt.
5. Tests: einmalig, Plattformfilter, Sprache, Trockenlauf.

Produktfrage an Tobi vor dem Bauen (mit Empfehlung): Einmal-Rabatt für diese Gruppe ja/nein — Empfehlung nein, erst Wirkung messen.

Fertig, wenn: Tests grün, PR offen. Senden macht Tobi im Admin.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B16 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B16-feature-interesse-benachrichtigen.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
