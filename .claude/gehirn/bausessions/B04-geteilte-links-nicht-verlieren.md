# B04 · Geteilte Links verlieren neue Nutzer nicht mehr

**Priorität** P1 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Jede Einladung per WhatsApp verliert heute den Moment, in dem jemand mitkommen will.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md` und `.claude/gehirn/architektur.md`. Antworte auf Deutsch.

Aufgabe: Wer ohne Konto einen geteilten JAMIE-Link öffnet (`/group/:id`, `/club/:id`, `/user/:id`, `/deal/:id`, `/chat/:id`), soll nach Login oder Registrierung **genau dort** landen — bei Neuen nach dem Onboarding.

Ist-Zustand (belegt): `frontend/src/App.jsx` `ProtectedRoute` macht `<Navigate to="/login" replace />` ohne Ziel. Nach dem Login entscheidet `utils/authRedirect.js` (`postAuthPath`) → `/home` bzw. `/onboarding`. Das geteilte Ziel ist verloren.

Vorgehen:
1. Test zuerst: Nicht eingeloggt `/group/42` öffnen → nach Registrierung + Onboarding landet man auf `/group/42`; nach Login direkt dort.
2. `ProtectedRoute` merkt sich das Ziel (Pfad + Query) — in `location.state` UND sicher in `safeStorage` (überlebt den Google-Redirect `GoogleCallback.jsx` und die E-Mail-Bestätigung). Nur interne Pfade erlauben (kein offener Redirect: muss mit `/` beginnen, kein `//`, kein Schema), Ablauf nach 1 Stunde.
3. `postAuthPath` bekommt das gemerkte Ziel: bekannter Nutzer → Ziel; neues Konto → Onboarding, am Ende des Onboardings (`Onboarding.jsx`, `OnboardingClubs.jsx`) zum Ziel statt `/home`. Danach Ziel löschen.
4. Login- und Register-Seite zeigen einen Hinweis „Du wurdest zu einem Treffen eingeladen“ o. ä., wenn ein Ziel gemerkt ist (Texte in fünf Locales, Ton: kurz, „du“).
5. Native: Universal Links / App Links (AASA, `assetlinks.json`) öffnen dieselben Pfade — prüfen, dass der Ablauf in der Capacitor-Hülle gleich funktioniert (`platform.js`).
6. Analytics: Ereignis „Registrierung aus geteiltem Link“ mitschicken, falls B08 schon existiert; sonst TODO im PR nennen.

Fertig, wenn: Tests für Login, Registrierung, Google-Login, offenen Redirect (abgewiesen) grün, PR offen mit kurzer Bildschirmfolge im Text.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B04 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B04-geteilte-links-nicht-verlieren.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
