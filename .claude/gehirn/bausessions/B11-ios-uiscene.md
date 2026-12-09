# B11 · iOS auf UIScene umstellen

**Priorität** P2 · **Aufwand** M · Übersicht: [offen.md](../offen.md)

Die iOS-Builds hängen an Xcode 26; Apple wird das neue SDK verlangen, und dann muss der Umbau schon stehen.

## Startnachricht

In eine neue Claude-Code-Sitzung im Repo `reactJamie` kopieren:

````text
Du arbeitest im Repo reactJamie (JAMIE) für Tobi, den Code Lead. Lies zuerst `CLAUDE.md`, dann `.claude/gehirn/konventionen.md`, `.claude/gehirn/entscheidungen.md` und `.claude/gehirn/fallen.md`, `store/IOS-BUILD-GITHUB.md` und `store/IOS-UPDATE-TINA.md`. Antworte auf Deutsch.

Aufgabe: Die iOS-App (Capacitor 8, `frontend/ios/App`) auf das UIScene-Lebenszyklusmodell umstellen, damit sie mit Xcode 27 gebaut auf iOS 27 startet.

Ist-Zustand (belegt): Nur `AppDelegate.swift`, kein SceneDelegate, kein `UIApplicationSceneManifest` in `Info.plist`. `.github/workflows/ios-build.yml` wählt fest Xcode 26; `ios/4-preflight.sh` bricht bei Xcode 27 ab. Hintergrund: `store/IOS-UPDATE-TINA.md` (1.4.3 startete auf iOS 27 nicht).

Vorgehen:
1. Aktuelle Capacitor-Doku/Release-Notes zu UIScene recherchieren (Web-Suche — Stand ändert sich) und das offizielle Vorgehen für Capacitor 8 übernehmen.
2. `SceneDelegate.swift` + Scene-Manifest; alles, was heute im AppDelegate an Fenster/URL hängt, auf Scene-Methoden umziehen: Deep Links/Universal Links (`/group/*`, `/club/*`, `/user/*`, Passwort-Reset, E-Mail-Bestätigung), Push-Registrierung (APNs bleibt im AppDelegate), Google-/Apple-Login-Rückkehr, RevenueCat.
3. Plugins prüfen: Keyboard, Share, Filesystem, Push, IAP — Kompatibilität notieren.
4. Workflow und Preflight: Xcode-Wahl auf „26 oder 27“ öffnen, sobald die Umstellung fertig ist (eigener Commit, damit er einzeln zurückgedreht werden kann).
5. Da diese Umgebung keinen Mac hat: im PR eine genaue Testliste für Tina/Tobi (TestFlight auf iOS 26 und 27: Start, Push, Deep Link aus WhatsApp, Login mit Google/Apple, Kauf wiederherstellen, Tastatur im Chat).

Fertig, wenn: PR offen mit Testliste; nicht als fertig melden, bevor ein TestFlight-Build auf iOS 27 bestätigt ist.

Rahmen:
- Eigener Branch von `main`, kleine Commits im JAMIE-Format `typ(bereich): … (Tobi, <Datum>)`.
- Jede Verhaltensänderung mit Test; neue Texte in allen fünf Locales.
- Am Ende: Lint + Tests der betroffenen Pakete laufen lassen, Ergebnis ehrlich zeigen, PR gegen `main` öffnen. Nicht mergen, nicht deployen.
- Zum Schluss in `.claude/gehirn/offen.md` die Zeile B11 durchstreichen und mit dem PR verlinken, diese Datei `.claude/gehirn/bausessions/B11-ios-uiscene.md` löschen und Neues in `entscheidungen.md`/`fallen.md` eintragen.
- Wenn etwas eine Produktentscheidung braucht, die nicht im Gehirn steht: anhalten und Tobi eine konkrete Frage mit Empfehlung stellen.
````
