---
description: Einen Tester-Befund in einen getesteten Fix mit JAMIE-Commit umsetzen
argument-hint: <Befund, Quelle und Datum, z. B. "Plus-Fenster lässt sich nicht wegwischen (Tobi, TestFlight 1.4.7, 01.12.2026)">
---

Setze diesen Befund um: $ARGUMENTS

Lies zuerst `.claude/gehirn/konventionen.md` und `.claude/gehirn/entscheidungen.md`.
Wenn der Befund einer Entscheidung dort widerspricht, hör auf und frag Tobi.

Vorgehen:

1. **Einordnen**: Welcher Bildschirm, welche Komponente, welcher Endpoint?
   Suche über UI-Texte in `frontend/src/i18n/locales/de.json` und über
   `.claude/gehirn/architektur.md`. Nenne die Dateien, bevor du änderst.
2. **Test zuerst**: Schreib einen Test, der den Befund zeigt und jetzt fehlschlägt
   — im Stil der Nachbartests, mit Kopfkommentar `// <Was> (<Quelle> <Datum>: <Zitat>)`.
   Lass ihn laufen und zeig, dass er rot ist.
3. **Kleinster Fix**: Nur ändern, was der Befund braucht. Neue Texte in allen fünf
   Locales (`de`, `en`, `es`, `fr`, `it`). Neue Fehler mit `code`. Kommentar mit Quelle
   und Datum dort, wo das Verhalten entsteht.
4. **Prüfen**: die neue Testdatei, dann `npm run lint` und `npm test` im betroffenen
   Paket. Fehlschläge ehrlich zeigen; danach nur die fehlgeschlagenen Tests erneut.
5. **Commit** in genau einem Commit:
   `typ(bereich): <Nutzersicht mit „UI-Texten“> — <Detail> (<Quelle>, <Datum>)`
6. **Bericht** an Tobi, auf Deutsch, kurz: was war kaputt, was ist jetzt anders,
   welche Dateien, welcher Test, Commit-Hash. Keine Merges, keine Pushes auf `main`.
