# Entscheidungen — was bewusst so ist

Bevor du etwas „reparierst“, das hier steht: Es ist Absicht. Ändern nur nach
Tobis ausdrücklichem Ja, und dann diese Liste im selben PR nachziehen.
Neueste oben. Quelle im Code mit `rg "<Stichwort>"` finden.

| Datum | Wer | Entscheidung | Wo im Code |
|---|---|---|---|
| 09.12.2026 | Tobi | Die To-do-Karte wird von Agenten gefüttert: `research-wachstum` und `research-technik` tragen höchstens 3 belegte Punkte pro Lauf mit Herkunftsmarke ein, `bausession` arbeitet einen Punkt bis zum PR ab. Alle drei laufen mit Sonnet (Tokens sparen); kein Agent merged. | `.claude/agents/`, `utils/planStatus.js` |
| 09.12.2026 | Tobi | Ganz oben in `/admin` steht „To-do bis 10.000“: nur die offenen Punkte aus `offen.md`; ein heute erledigter Punkt bleibt mit Haken stehen, ab dem nächsten Tag (Wiener Zeit) ist er weg. Keine App-Kennzahlen in dieser Karte. Quelle ist `offen.md` auf `main`, live von GitHub gelesen (10 min Cache). Pro steht direkt darunter. | `AdminTodoSection.jsx`, `adminTodoController.js`, `utils/planStatus.js` |
| 02.12.2026 | Tina | Karten und „Demnächst dabei“ zeigen nur Bezirk/Stadt, nie Straße oder Lokal. | `frontend/src/utils/place.js` |
| 01.12.2026 | Tobi | Fremdes Profil: nur die Hauptaktion im Fuß, alles Destruktive im ⋯-Menü. Bottom-Sheets per Wischen schließbar. | `UserProfile.jsx`, `FriendMenuSheet.jsx`, `useSheetSwipeDown.js` |
| 30.11.2026 | Tobi | Profilbilder mittig zuschneiden, neue Vorschaubilder unter `thumbs-c/` (`?size=thumb&v=2`). | `imageVariants.js`, `utils/images.js` |
| 30.11.2026 | Tobi | „Stimmen ansehen“ bei Umfragen nur für den Ersteller; die Anzeige „… sieht, wer wie abstimmt“ hängt am Railway-Schalter `POLL_VOTERS_VISIBLE`, den Tobi erst nach dem passenden iOS-Build einschaltet. | `pollController.js`, `backend/src/utils/polls.js` |
| 18.11.2026 | Tobi | Partner-Anfragen werden nach 12 Monaten gelöscht (`PARTNER_LEADS_RETENTION_MONTHS`) und mit dem Konto entfernt. | `jobs/partnerLeadsPurge.js` |
| 17.11.2026 | Tina, Tobi entschied | Stern (pastellgelb) hat jeder Club; der Verified-Haken nur bezahlte Partner-Clubs. | `ProfileClubBubbles.jsx`, `frontend/src/utils/paidPartner.js` |
| 17.11.2026 | Tobi | Wöchentliche Club-Serien laufen weiter; das Umschalten „wöchentlich wiederholen“ wird nicht geprüft. | `clubController.js` |
| 17.11.2026 | Tina | Automatische Club-Nachrichten (Cron :10/:25/:40/:55). | `jobs/clubEventMessages.js` |
| 16.11.2026 | Tina | Ein Admin kann **einen** Deal an ein Event hängen (auch Treffen ohne Club). | `EventDealEditor.jsx`, `dealController.js` |
| 08.11.2026 | Tina | Benachrichtigungskonzept: Foto-Push am Tag nach dem Event (ab 17 Uhr) an alle Teilnehmer; Live-Push während des Events aus (`EVENT_LIVE_PUSH`). | `jobs/engagementNudges.js` |
| 07.11.2026 | Tina | Kategorie-Pushes höchstens 2× im Monat (Budget), Rest als Abend-Digest 18:00. | `backend/src/utils/categoryPushBudget.js`, `server.js` |
| 07.11.2026 | Tina | Gratis-Konten: 5 Freundschaftsanfragen pro Wiener Tag; Pro unbegrenzt. | `friendshipController.js` |
| 07.11.2026 | Tina | Melder bekommen Rückmeldung, wenn ihre Meldung **erledigt** wird (nicht bei „abgewiesen“). | `reportController.js` |
| 26.10.2026 | Tobi | **Keine Stripe-Abo-Neukäufe** mehr — Abos nur über Apple (bzw. Play). Bestandskunden behalten Portal, Kündigung, Widerruf. Rückkehr braucht die §18-FAGG-Checkbox im ProModal. | `features.js` `STRIPE_SUBSCRIPTION_PURCHASES_ENABLED` |
| 22.10.2026 | Tina | Aufteilung **Community** (sofort live) / **Club** (offiziell, Freigabe nötig), beide `groups.type='club'`, Unterscheidung `club_type`. | `migrations.js`, `clubController.js`, `CreateClub.jsx` |
| 21.09.2026 | Tina + Tobi | **Keine Boost-Einzelkäufe** auf allen Kanälen; Boosten ist Pro-Feature (0 Credits für Pro). Gekaufte Credits bleiben einlösbar. | `features.js` `BOOST_SINGLE_PURCHASES_ENABLED` |
| 21.09.2026 | — | Pro-Preise 6,99 €/Monat, 29,99 €/6 Monate, 49,99 €/Jahr; Backend ist maßgeblich, App Store Connect muss passen. | `subscriptionController.js`, `README.md` |
| 03.09.2026 | Tina + Tobi | Bezahl-Events nur als externer Ticket-Link — JAMIE fasst nie Geld an. Pro-Schalter bzw. Partner-Club. | `backend/src/utils/clubGate.js` |
| 05.08.2026 | Tobi | Zahlungen nur, wenn `PAYMENTS_ENABLED=true` in Railway (fail-closed). iOS/Play zusätzlich `IOS_IAP_ENABLED` / `PLAY_BILLING_ENABLED`; ältere iOS-Bundles dürfen nicht verkaufen (`IOS_IAP_FIRST_FIXED_CLIENT`). | `features.js`, `platform.js` |
| 04.08.2026 | Tobi/Tina | Startmärkte AT, DE, CH, IT, FR, ES (vorher AT-only, dann AT/DE/CH/IT). Ort wird beim Auswählen gegen die Liste geprüft. | `frontend/src/utils/regions.js`, `backend/src/middleware/geofence.js` |
| 24.06.2026 | Tina | Empfehlungscodes vergeben **keine** Gratis-Boosts mehr (nur Tracking). | `features.js` `REFERRAL_CREDITS_ENABLED` |
| 09.06.2026 | — | Deals sind für **alle** sichtbar (kein Pro-Gate), Sichtbarkeit über `visible_until`, eine Einlösung pro Person (`UNIQUE(deal_id, user_id)`). | `dealController.js` |
| — | — | Treffen wiederholen sich nie wöchentlich (`is_recurring_weekly: false`); nur Club-Events dürfen das. | `CreateGroup.jsx` |
| — | — | Kein Admin-Secret; Admin = `users.is_admin` in der DB. | `middleware/auth.js` |
| — | — | Einladungen (B06): Link `/r/<code>`, Zähler `used_count` zählt auch bei `REFERRAL_CREDITS_ENABLED = false`; keine Credits. Hinweis nach dem ersten Treffen (`PostEventPrompts`) und eine Belohnung ohne Boosts sind noch Produktfragen an Tobi. | `utils/referral.js`, `authController.js` |
| 09.12.2026 | Tobi | Herkunft (B08): nur mit Analytics-Zustimmung, erste Berührung 30 Tage, keine IP/Geräte-ID, Referrer nur als Domain, Einladungscode nie gespeichert. | `utils/attribution.js`, `utils/signupSource.js` |
| 09.12.2026 | Tobi | Aktivierung (B09): Trichter aus vorhandenen Tabellen, nachts berechnet (`activation_cohorts`, nur Zahlen). „Wiedergekommen“ = aktiv an Tag 7–13, zählt erst nach Tag 14; Teilnahme = `event_reviews.was_present`; Beitritt ohne eigene Gründung. | `jobs/activationRollup.js`, `AdminActivationSection.jsx` |
| — | — | Schema nur über Startup-Migrationen, nie per Hand. | `config/migrations.js` |

## Offene Punkte, die auf Tobi warten

- Stripe Customer Portal: laut README noch im Stripe-Dashboard zu aktivieren (sonst 503 in `subscriptionController.js`). Stand bei Tobi erfragen, bevor du daran arbeitest.
- Nächster Restore-Drill bis Ende Februar 2027.
