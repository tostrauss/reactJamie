# Konventionen — wie Code in JAMIE geschrieben wird

Alles hier ist aus dem bestehenden Code abgeleitet. Im Zweifel gilt: **mach es
wie die Nachbardatei**.

## Commits

Format (eine Zeile, Deutsch, kein Punkt am Ende):

```
typ(bereich): Was sich für Nutzer ändert — wie/warum im Detail (Quelle, Datum)
```

- `typ`: `feat`, `fix`, `style` (nur Optik), `docs`, `refactor`, `test`, `chore`.
- `bereich`: deutsches Kleinwort aus der App-Sprache, nicht aus dem Code:
  `profil`, `chat-bilder`, `erstellen`, `abstimmungen`, `karten`, `navigation`,
  `überlagerungen`, `abstände`, `home`, `club`, `friends`, `backup`, `admin` …
- Beschreibung aus **Nutzersicht** mit UI-Texten in „deutschen Anführungszeichen“.
- Quelle in Klammern: wer es gemeldet hat und wann, z. B.
  `(Tobi, TestFlight 1.4.7, 01.12.2026)`, `(Tina 02.12.2026)`, `(Testvideo 01.12.2026)`,
  `(Video-Befunde 30.11.2026)`.
- Ein Befund = ein Commit. Mehrere Befunde nicht in einen Commit mischen.

Beispiel aus der Historie:

```
fix(karten): Bezirk statt Adresse — Feed-Karten und „Demnächst dabei“ zeigen „Wien, 6. Bezirk“ bzw. die Stadt, nie Straße oder Lokal (Tina 02.12.2026)
```

## Kommentare

- Erklären das **Warum** und die Geschichte, nicht das Was.
- Tragen **Quelle und Datum**, wenn sie eine Entscheidung oder einen Befund
  festhalten: `// Tina 17.11.2026: …`, `(audit 2026-09-15, finding 7)`.
- Sprache: Englisch oder Deutsch, beides kommt vor. UI-Texte und Zitate bleiben
  deutsch in „…“. Nicht bestehende Kommentare umübersetzen.
- Bewusste Abschaltungen sagen, **wie man sie rückgängig macht**
  (siehe `features.js`: „Auf true setzen UND …“).

## Backend

- **Neue Routen** mit `asyncHandler` und `AppError` aus `middleware/errors.js`:
  ```js
  router.get('/thing/:id', authenticate, asyncHandler(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) throw new AppError(400, 'Ungültige ID', 'INVALID_ID');
    // …
  }));
  ```
  Bestehende `try/catch`-Handler nur migrieren, wenn du sie ohnehin anfasst.
- **Fehler**: deutscher Satz als Fallback **plus** `code`. Der Code bekommt den
  Schlüssel `errors.CODE` in allen fünf Locales. Unbekannte Fehler nie an den
  Client durchreichen (der `finalErrorHandler` maskiert sie).
- **SQL**: immer parametrisiert (`$1`, `$2`). Abfragen, die Tests gezielt
  abfangen, tragen ein Tag-Kommentar `/* bereich:aktion */` am Anfang, z. B.
  `/* poll:create */` — die Tests routen ihre Mocks darüber.
- **Schema**: nur in `config/migrations.js` als `await migrate('name (Datum)', …)`.
  Idempotent (`IF NOT EXISTS`), auf großen Tabellen mit kurzem `lock_timeout`,
  Backfills in ID-Häppchen. Neue kritische Spalten in `CRITICAL_SCHEMA_PROBES`.
  Nullable statt `NOT NULL DEFAULT`, wenn ein Default Altzeilen falsch stempeln würde;
  dann `COALESCE` beim Lesen.
- **Mehrere Instanzen**: Jobs und Pushes beanspruchen Arbeit atomar
  (`UPDATE … RETURNING`) oder per Advisory-Lock. Nie doppelt senden.
- **Pushes** laufen über `sendPushToUsers` (`pushController.js`) und respektieren
  Stummschaltungen und Budgets.
- **Moderation**: Nutzertexte durch `checkTextSafety`, Bilder durch die Bild-Moderation.
- **Gruppen und Clubs** teilen sich `groups`; gemeinsame Abläufe gehören in
  `services/entityLifecycle.js`, nicht zweimal in die Controller.

## Frontend

- Funktionskomponenten mit Hooks, `.jsx`. Keine Klassen außer Error Boundaries.
- **Texte** nur über `t('bereich.schluessel')`; neue Schlüssel in `de`, `en`, `es`, `fr`, `it`.
- **API** nur über die Namensräume in `utils/api.js`; Fehler über `serverErrorMessage(err, t)`.
- **CSS** in der Bereichsdatei unter `styles/` (`home.css`, `chat.css` …), Klassen
  mit Bereichspräfix. Overlays, die über der Footer-Kapsel liegen müssen, per
  **Portal nach `<body>`** (siehe `PhotoLightbox.jsx`), Modals `z-index` 10000,
  Lightbox 11000. Safe-Areas mit `env(safe-area-inset-*)`.
- **Laden**: Skeletons/Platzhalter in Form des echten Inhalts statt Kreisel.
- **Sheets**: unten andocken, mit `useSheetSwipeDown` wegwischbar.
- **Destruktive Aktionen** fragen nach und liegen im ⋯-Menü, nicht im Fuß.
- **Orte** nur über `utils/place.js` darstellen (Bezirk/Stadt).
- **Plattform-Unterschiede** über `utils/platform.js`, nie über eigenes User-Agent-Sniffing.

## Tests

- Runner: **Vitest**. Backend `environment: node`, Frontend jsdom + React Testing Library.
- Frontend-Tests liegen flach in `frontend/src/__tests__/`, benannt nach Komponente
  oder Verhalten (`UserProfile.test.jsx`, `overlayOverNav.test.jsx`).
- Backend-Tests spiegeln `src/` (`tests/controllers/`, `tests/routes/`, `tests/jobs/` …).
  `db.query` wird per `vi.mock('../../src/config/database.js')` gemockt und anhand
  der SQL-Tags beantwortet.
- Schreibpfade, bei denen echtes SQL zählt: in den Smoke-Test
  `tests/integration/write-endpoints.pg.test.js` (läuft in CI gegen Postgres 16).
- Der Testkopf nennt den Befund: `// Swipe down closes a bottom sheet (Tobi 01.12.2026: …)`.
- i18n-Parität und Lazy-Loading haben eigene Tests — nicht umgehen.

## Sicherheit und Datenschutz

- Repo ist öffentlich: keine Secrets, Keys, Kundendaten oder internen URLs einchecken.
- Keine personenbezogenen Daten in Logs, Sentry-Extras oder Analytics-Events.
- Ort: öffentlich nur Bezirk/Stadt. Profilbilder nur aus dem eigenen Speicher.
- Neue Datenerhebung? Datenschutzerklärung (`PrivacyPolicy.jsx`, `JAMIE_Datenschutzerklaerung.txt`)
  und `store/DATA-SAFETY.md` mitziehen und Tobi Bescheid geben.
