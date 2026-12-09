# B18 · Einladen-Hinweis nach dem ersten Treffen und Abzeichen

**Priorität** P1 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Tobi hat am 09.12.2026 beides bestätigt: den einmaligen Hinweis und eine Belohnung ohne Boosts (Abzeichen).

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md`, `.claude/gehirn/fallen.md` und `.claude/gehirn/produkt.md`. Antworte auf Deutsch.

Aufgabe: Baue auf B06 (PR 40, Einladungslink `/r/<code>`, `InviteFriends.jsx`, `used_count` zählt ohne Credits) auf.

1. Hinweis „Freunde einladen“ nach dem ersten besuchten Treffen, einmalig und abbestellbar. Die Warteschlange in `PostEventPrompts.jsx` wird vom Server befüllt (`PROMPT_ORDER`, `RENDERERS`); ein neuer Teil `invite` kommt zuletzt und zeigt `InviteFriends`-Inhalt (Teilen-Knopf) in einem Sheet. „Nicht mehr zeigen“ wird serverseitig gemerkt, nicht nur in `safeStorage`.
2. Abzeichen ohne Boosts, z. B. ab 1 / 5 Eingeladenen. Vorhandene Abzeichen-/Hall-of-Fame-Logik prüfen (`hallOfFameController.js`) und wiederverwenden, bevor etwas Neues entsteht. Keine Credits (`REFERRAL_CREDITS_ENABLED = false`, Tina 24.06.2026 bleibt).

Fertig, wenn: Tests grün (Nachbartests `PostEventPrompts.test.jsx`), alle fünf Locales, PR offen. Nicht mergen.
Am Ende: B18 in `offen.md` durchstreichen mit PR-Link und Datum, diese Datei löschen.
````
