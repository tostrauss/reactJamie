---
description: Eine neue Entscheidung, Regel oder Erkenntnis ins Projekt-Gehirn eintragen
argument-hint: <was entschieden oder gelernt wurde, mit Wer und Datum>
---

Trage ins Gehirn ein: $ARGUMENTS

1. Ordne zu, wohin es gehört:
   - Produkt-/Technik-Entscheidung → `.claude/gehirn/entscheidungen.md` (neue Zeile **oben** in der Tabelle: Datum · Wer · Entscheidung · Wo im Code)
   - Regel fürs Code-Schreiben → `.claude/gehirn/konventionen.md`
   - Ablauf (Release, Backup, Review …) → `.claude/gehirn/ablaeufe.md`
   - Stolperstein oder veraltete Doku → `.claude/gehirn/fallen.md`
   - Begriff, Rolle, Grundsatz → `.claude/gehirn/produkt.md`
   - Datei/Modul/Datenfluss → `.claude/gehirn/architektur.md`
   - Nur wenn es eine der „zehn Regeln“ ändert → `CLAUDE.md`
2. Prüfe im Code, ob es stimmt (`rg`), und nenne die Fundstelle.
3. Ersetze Veraltetes, statt Widersprüche stehen zu lassen. Kurz bleiben.
4. Nichts Privates und keine Secrets — das Repo ist öffentlich.
5. Commit: `docs(gehirn): <was> (<Wer>, <Datum>)`.
