---
description: Eine Bausession aus .claude/gehirn/offen.md starten (ohne Argument die wichtigste offene)
argument-hint: "[B-Nummer, z. B. B04]"
---

Starte eine Bausession: $ARGUMENTS

1. Lies `.claude/gehirn/offen.md`.
2. Wenn eine Nummer angegeben ist, nimm `.claude/gehirn/bausessions/<Nummer>-*.md`.
   Ohne Nummer: nimm die erste nicht durchgestrichene Zeile mit der höchsten Priorität
   (P0 vor P1 vor P2, innerhalb gleicher Priorität die Reihenfolge der Tabelle),
   deren Voraussetzungen erfüllt sind. Nenne kurz, welche du nimmst und warum.
3. Prüfe, ob der beschriebene Ist-Zustand noch stimmt (der Code kann sich seitdem geändert haben).
   Wenn die Aufgabe schon erledigt ist: Zeile in `offen.md` durchstreichen, Datei löschen, nächste nehmen.
4. Führe die Startnachricht aus der Datei aus, als hätte Tobi sie dir geschickt.
   Wer das nicht in der Hauptsitzung tun will: den Agenten `bausession` mit der
   B-Nummer starten — er arbeitet bis zum PR und hakt den Punkt mit Datum ab.
