---
description: Den aktuellen Diff so prüfen, wie Tobi als Code Lead ihn prüfen würde
argument-hint: "[Basis-Branch oder Commit, Standard: origin/main]"
---

Prüfe die Änderungen gegenüber `$ARGUMENTS` (wenn leer: `origin/main`)
mit `git diff` und `git log`. Lies vorher `CLAUDE.md` und
`.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md`,
`.claude/gehirn/fallen.md`.

Prüfe jeden Punkt und gib pro Punkt ✅, ⚠️ oder ❌ mit Fundstelle `pfad:zeile`:

1. **Korrektheit**: echte Bugs, Randfälle, Fehlerpfade, Rennen zwischen zwei
   Railway-Instanzen, Boot-Fenster vor den Migrationen.
2. **Tests**: Hat jede Verhaltensänderung einen Test? Zeigt er den Befund?
3. **i18n**: Neue Schlüssel in allen fünf Locales? Keine hartkodierten UI-Texte?
   Neue Server-Fehler mit `code` und `errors.CODE`?
4. **Schema**: Nur über `migrations.js`, idempotent, kurzer `lock_timeout`,
   Backfill in Häppchen, kritische Spalten in den Schema-Probes?
5. **Schalter und Entscheidungen**: Wird `features.js`/`platform.js` respektiert?
   Widerspricht etwas `entscheidungen.md`?
6. **Sicherheit/Datenschutz**: parametrisiertes SQL, Auth-Middleware, keine
   Adressen statt Bezirk, keine personenbezogenen Daten in Logs, keine Secrets
   (Repo ist öffentlich).
7. **Rückwärtskompatibilität**: Funktionieren ältere iOS-Bundles weiter?
8. **Stil**: Kommentare mit Warum + Quelle + Datum, CSS in der Bereichsdatei,
   API über `utils/api.js`, Commit-Format.
9. **Doku**: Muss README, eine Checkliste oder das Gehirn nachgezogen werden?

Zum Schluss: ein Satz Urteil („bereit zum Merge“ / „nach Fixes bereit“ / „nicht
bereit“) und die Liste der ❌ in Reihenfolge der Dringlichkeit. Nichts ändern,
nur berichten — außer Tobi sagt ausdrücklich „fix es“.
