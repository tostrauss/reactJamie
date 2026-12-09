# Produkt — was JAMIE ist und wer entscheidet

JAMIE ist eine Social-Activity-App mit Schwerpunkt **Wien/Österreich**; offen sind sechs Startmärkte (AT, DE, CH, IT, FR, ES): Leute
finden Aktivitäten, treten bei, chatten und lernen sich im echten Leben kennen.
Ausgeliefert als PWA (`app.jamie-app.com`), als iOS-App (Capacitor, Bundle-ID
`com.jamie-app.app`) und als Android-App (Trusted Web Activity, Paket `jamie.app`).

- **UI-Sprache**: Deutsch ist Quelle und Standard. Locales: `de`, `en`, `es`, `fr`, `it`.
- **Marke**: Coral `#FD7666` (primär), dunkles Violett `#231B43` / `#242340` (Hintergrund).
- **Ton in der App**: freundlich, kurz, deutsch mit „du“. Knöpfe sagen, was passiert.

## Menschen und Rollen

| Wer | Rolle im Projekt |
|---|---|
| **Tobi** | Code Lead. Entscheidet über Architektur, Merges, Releases, Zahlungswege. Testet über TestFlight. |
| **Tina** | Produktseite. Liefert Befunde (Testvideos, Tester-Listen) und entscheidet Produktfragen gemeinsam mit Tobi. |
| Tester | Melden Befunde, die als „(Name/Quelle, Datum)“ in Commits und Kommentaren landen. |

Wenn eine Änderung Produktverhalten betrifft und keine Entscheidung im Gehirn
oder im Code-Kommentar steht: nicht raten, sondern Tobi fragen und die Antwort
danach in `entscheidungen.md` festhalten.

## Begriffe (Domäne → Code)

| In der App | Im Code / in der DB | Kurz |
|---|---|---|
| **Treffen** / Event einer Person | `groups` mit `type = 'group'` (`groupController.js`, `CreateGroup.jsx`, `GroupDetail.jsx`) | Einmalige Aktivität mit Ort, Zeit, Plätzen. Wiederholt sich **nie** wöchentlich. |
| **Community** | `groups` mit `type = 'club'`, `COALESCE(club_type, 'community') = 'community'` | Von Nutzern gegründet, sofort freigeschaltet. |
| **Club** (offiziell) | `groups` mit `type = 'club'`, `club_type = 'official'` | Braucht Admin-Freigabe (`pending` → `approved`). Kann wöchentliche Events haben (`is_recurring_weekly`). |
| **Club-Event** | `groups` mit `type = 'event'` und `parent_club_id` | Erben Freigabe und Löschung vom Club (`ON DELETE CASCADE`). |
| **Chat** | `messages` (Gruppe/Club), `dm*` (Direktnachrichten) | Echtzeit über Socket.IO; Umfragen (`message_polls`), Reaktionen, Bilder, Sprachnachrichten. |
| **Freunde** | `friendships`, `friendsHubController.js` | Anfragen laufen ab (`expires_at`, Nacht-Job). |
| **Deal** / Partner | `deals`, `deal_redemptions`, `partnerController.js` | Rabatt von Partnern, für **alle** sichtbar, **einmal pro Person** einlösbar. |
| **Pro** | `subscriptions`, `subscriptionController.js`, `revenueCatController.js` | Abo. Preise sind im Backend maßgeblich. |
| **Boost** | `boostController.js`, `BoostModal.jsx` | Hebt ein Treffen hervor. Für Pro-Nutzer gratis, **keine Einzelkäufe**. |
| **Hall of Fame** / Memories / Pinnwand | `hallOfFameController.js`, `HallOfFameGrid.jsx`, `PinnwandMasonry.jsx` | Fotos und Rückblicke vergangener Treffen. |
| **JAMIE Moment** | Cron-Push 2–24 h nach einem Event | Lädt zum Teilen/Bewerten ein (`PostEventPrompts.jsx`, `EventRatingModal.jsx`). |
| **Nudges** | `jobs/*Nudges.js`, `CommunityNudgeCard.jsx`, `ChatNudgeSheet.jsx` | Sanfte Anstöße (Profilfoto, Community, Kontakt). |
| **Melden / Blockieren** | `reportController.js`, `ReportModal.jsx`, `BlockedUsers.jsx` | Melder bekommen Rückmeldung; Moderation kann entfernen. |
| **Admin** | `AdminDashboard.jsx`, `adminController.js`, `users.is_admin` | Kein Admin-Secret: Flag in der DB setzen. |

## Grundsätze, die das Produkt prägen

- **Ort ist Privatsache**: Feed-Karten und „Demnächst dabei“ zeigen „Wien, 6. Bezirk“
  oder die Stadt — nie Straße oder Lokal (`frontend/src/utils/place.js`). Die volle
  Adresse gibt es erst im Detail.
- **Nur Startmärkte**: Registrierung und Orte sind auf AT, DE, CH, IT, FR, ES beschränkt
  (`frontend/src/utils/regions.js`, Backend `ALLOWED_COUNTRIES` in `middleware/geofence.js`). Beide Listen synchron halten.
- **Mobile zuerst**: Bottom-Sheets mit Wisch-zu (`useSheetSwipeDown`), Footer-Kapsel,
  Safe-Areas, Skeletons statt Kreisel.
- **Sicherheit**: Text-Moderation (Blocklist + OpenAI Moderation, fail-open) und
  Bild-Moderation (Sightengine). Jugendschutz-Seite `ChildSafety.jsx`.
