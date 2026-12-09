# Offen — was bis 10.000 Nutzer erledigt sein muss

Stand: 09.12.2026, erhoben aus Code, CI, Audit, Store- und Betriebsdoku.
**Ziel: 10.000 registrierte Nutzer auf JAMIE.** Alles hier ist danach sortiert,
was diesem Ziel am meisten im Weg steht.

Jede Zeile mit `B..` hat eine fertige Startnachricht in
`.claude/gehirn/bausessions/`. Eine neue Claude-Code-Sitzung im Repo öffnen,
den Block unter „Startnachricht“ hineinkopieren, fertig.

**Legende** · Aufwand: S = unter 1 Sitzung, M = 1 Sitzung, L = mehrere Sitzungen ·
✅ belegt = im Code oder in CI nachgesehen · 🔎 prüfen = steht offen in der Doku,
echter Stand nur in Railway, App Store Connect oder bei Tobi sichtbar.

## Ablauf in vier Wellen

1. **Fundament** (P0): CI grün, Sicherheitslücken zu, Betrieb geprüft. Ohne das
   ist jede Wachstumsspitze ein Risiko.
2. **Wachstumsschleife** (P1): Geteilte Links müssen neue Nutzer *hereinholen*
   statt sie zu verlieren. Das ist der größte Hebel Richtung 10.000.
3. **Messen** (P1): Woher Nutzer kommen und wo sie abspringen. Sonst ist
   Marketing Raten.
4. **Härten und aufräumen** (P2): Lasttest auf 10.000, iOS-Zukunft, Schulden.

## P0 — Fundament

| ID | Was | Warum für 10.000 | Beleg | Aufwand |
|---|---|---|---|---|
| [B01](bausessions/B01-ci-gruen.md) | CI wieder grün: Frontend-Lint scheitert an `frontend/shot/run.cjs` (19 × `no-undef`) | Solange `main` rot ist, fällt jeder echte Fehler nicht mehr auf | ✅ CI-Lauf auf `main` vom 02.12. und PR 32 | S |
| ~~B02~~ | ~~Backend-`npm audit`: high/critical geschlossen~~ ([PR 34](https://github.com/tostrauss/reactJamie/pull/34), 09.12.2026) | | | |
| [B17](bausessions/B17-frontend-audit.md) | Frontend `npm audit`: 3 high / 2 critical (`@capacitor/android`/`ios` 8.x, `ws` via socket.io-client, axios) | Native Shells und Websocket-Client mit bekannten Lücken | ✅ `npm audit` 09.12.2026 | M |
| [B03](bausessions/B03-betrieb-pruefen.md) | Produktionsbetrieb verifizieren: Redis, `DB_POOL_MAX` × Replikas, APNs, Sightengine, OpenAI-Moderation, Resend-Plan, Managed Backups, Sentry | Audit 15.09. und 2M2M-Doku lassen das ausdrücklich offen; ohne Redis darf nur **eine** Replika laufen | 🔎 Railway | S (+ Tobi in Railway) |

## P1 — Wachstumsschleife (größter Hebel)

| ID | Was | Warum für 10.000 | Beleg | Aufwand |
|---|---|---|---|---|
| [B04](bausessions/B04-geteilte-links-nicht-verlieren.md) | Geteilter Link auf ein Treffen/einen Club führt Nicht-Nutzer auf `/login` — nach Registrierung landen sie auf `/home`, **das geteilte Treffen ist weg** | Jede Einladung per WhatsApp verliert genau den Moment, in dem jemand mitkommen will | ✅ `App.jsx` `ProtectedRoute` → `<Navigate to="/login">` ohne Rücksprung | M |
| [B05](bausessions/B05-link-vorschau.md) | Link-Vorschau kaputt: `og-image.png` fehlt im Repo, und alle geteilten Links zeigen dieselbe allgemeine Vorschau | Eine Vorschau mit Titel, Datum, Bezirk und Bild ist der Grund, warum jemand im Gruppenchat draufdrückt | ✅ `frontend/index.html` verweist auf `/og-image.png`, Datei existiert nirgends | M |
| [B06](bausessions/B06-freunde-einladen.md) | Kein „Freunde einladen“: Empfehlungscodes existieren, aber Nutzer sehen ihren Code nicht und Links füllen ihn nicht aus | Persönliche Einladungen sind für eine Social-App der billigste Kanal | ✅ Code nur als Freitextfeld in `Register.jsx`, kein `?ref=` | M |
| [B07](bausessions/B07-oeffentliche-vorschau.md) | Öffentliche Vorschauseite für Treffen/Clubs ohne Login (nur Bezirk, keine Teilnehmernamen) | Nicht-Nutzer müssen sehen, *was* sie erwartet, bevor sie ein Konto anlegen | ✅ alle Detailrouten sind `ProtectedRoute` | L, nach B04 und B05 |

## P1 — Messen

| ID | Was | Warum für 10.000 | Beleg | Aufwand |
|---|---|---|---|---|
| [B08](bausessions/B08-herkunft-messen.md) | Herkunft messen: UTM/Quelle/QR-Flyer/Einladungscode beim ersten Besuch festhalten, im Admin-Dashboard „Woher kommen Nutzer“ | Marketing (Flyer, TV, Instagram) ohne Zuordnung ist Raten | ✅ kein `utm` im Code; Dashboard zeigt nur Land | M |
| [B09](bausessions/B09-aktivierungs-funnel.md) | Aktivierungs-Funnel im Admin: Registrierung → Onboarding fertig → erstes Treffen beigetreten → erste Nachricht → wiedergekommen (D7) | 10.000 Registrierungen bringen nichts, wenn 70 % nach Tag 1 weg sind. DAU/Retention gibt es schon, den Weg dazwischen nicht | ✅ `analyticsRollup.js` hat DAU/WAU/MAU + D1/D7/D30, keine Schritte | M |

## P2 — Härten für 10.000

| ID | Was | Warum | Beleg | Aufwand |
|---|---|---|---|---|
| [B10](bausessions/B10-lasttest-10k.md) | Lasttest auf Staging mit 10.000er-Profil (k6 + Socket-Sturm), Ergebnisse dokumentieren, Grenzen festlegen | Es gibt die Skripte, aber keine dokumentierten Ergebnisse | ✅ `loadtest/README.md`, keine Messwerte im Repo | M (+ Staging) |
| [B11](bausessions/B11-ios-uiscene.md) | iOS UIScene-Umbau, damit wieder mit aktuellem Xcode gebaut werden kann | Apple-Builds hängen an Xcode 26; früher oder später verlangt Apple das neue SDK | ✅ nur `AppDelegate.swift`, kein SceneDelegate; Workflow fest auf Xcode 26 | M |
| [B12](bausessions/B12-fehler-in-allen-sprachen.md) | Fehlermeldungen in allen Sprachen: 724 Antworten ohne `code` vs. 128 mit; zuerst Registrierung, Login, Beitreten, Erstellen | FR/ES/IT-Nutzer sehen bei Fehlern deutsche Sätze — genau beim Einstieg | ✅ `rg` in `backend/src` | M pro Bereich |
| [B13](bausessions/B13-audit-vor-wachstum.md) | Folge-Audit vor der Wachstumsphase: 30 nie geprüfte Befunde vom 15.09. plus alles seit Oktober (Communities, Umfragen, Hall of Fame, Partner) | Seit dem letzten Audit sind große Features dazugekommen | ✅ `AUDIT-2026-09-15.md` „Was jetzt noch offen ist“ | L |

## P2 — Aufräumen

| ID | Was | Beleg | Aufwand |
|---|---|---|---|
| [B14](bausessions/B14-doku-aktualisieren.md) | README, RELEASE-CHECKLIST, DATA-SAFETY, BACKUP-KONZEPT auf echten Stand bringen (siehe `fallen.md`) | ✅ README widerspricht Code an 6 Stellen | S |
| [B15](bausessions/B15-dm-fehlmeldungen.md) | Falsch zugeordnete DM-Meldungen aus dem Zeitfenster vor dem Fix identifizieren und bereinigen | ✅ Audit-Nachtrag „Offen für Tobi“ | S (+ Tobi an der DB) |
| [B16](bausessions/B16-feature-interesse-benachrichtigen.md) | Nutzer benachrichtigen, die bei Pro/Boost „Benachrichtige mich“ gedrückt haben | ✅ `featureInterestController.js`: „The actual launch notification is a later admin/cron step“ | S |

## Für Tobi ohne Bausession (Betrieb, Konten)

- 🔎 Umfrage-Stimmen sichtbar schalten (`POLL_VOTERS_VISIBLE=true` in Railway, `pollController.js`), sobald der iOS-Build mit der Anzeige im Store ist.
- 🔎 Restore-Drill #3 bis Ende Februar 2027 (`BACKUP-SETUP-ANLEITUNG.md`).
- 🔎 Resend-Plan und Sekundenlimit vor jeder Marketing-Spitze (2M2M-Doku: Free-Plan = 100 Mails/Tag).
- 🔎 Termin „2 Minuten 2 Millionen“: Ausstrahlungstag-Runbook in `store/2M2M-TV-READINESS.md` ist noch nicht konkretisiert.

## Erledigt oder hinfällig (nicht neu anfangen)

- Apple Team ID in der AASA: eingetragen.
- Stripe-Live-Aktivierung, Apple-Pay-Domain, fixe `price_…`-IDs, Stripe Tax: hinfällig, Web-Neukäufe sind aus (26.10.2026).
- Boost-Preise in `STRIPE-MEETING-CHECKLIST.md`: hinfällig, Einzelkäufe sind aus.
- Play-Entwickler-Verifizierung: erledigt (04.09.2026).
- Restore-Drills #1 und #2: bestanden.

## Pflege

Wenn eine Bausession fertig ist: Zeile hier auf ~~durchgestrichen~~ mit PR-Link
**und Datum** setzen, die Bausession-Datei löschen, und neue Erkenntnisse in
`entscheidungen.md` oder `fallen.md` eintragen. Neue offene Punkte mit der
nächsten freien Nummer anlegen.

Diese Datei ist die Quelle der Karte **„To-do bis 10.000“ ganz oben in `/admin`**
(`utils/planStatus.js` liest sie von `main`). Damit die Karte stimmt:

- Zeilen nur unter Überschriften `## P0 — …`, `## P1 — …`, `## P2 — …`; erste
  Spalte die ID (`B..`), zweite „Was“ als `Kurztitel: Erklärung`.
- Erledigt sieht so aus — das Datum ist der Tag, an dem der Haken erscheint;
  ab dem nächsten Tag verschwindet die Zeile von der Karte:
  `| ~~B01~~ | ~~CI wieder grün~~ ([PR 40](https://github.com/tostrauss/reactJamie/pull/40), 10.12.2026) | … |`
- Die Karte zeigt den Stand von `main`, also erst nach dem Merge (bis zu 10 min Cache).
- Herkunft: Ein Punkt, den ein Research-Agent eingetragen hat, trägt am Ende der
  „Was“-Zelle `<!-- quelle: research-wachstum -->` oder `<!-- quelle: research-technik -->`.
  Ohne Marke zeigt die Karte „Gehirn“ (Erhebung vom 09.12.2026 oder von Hand).
- Neue Punkte finden: `/research` (beide Research-Agenten parallel). Einen Punkt
  abarbeiten: `/bausession B..` oder der Agent `bausession`.
