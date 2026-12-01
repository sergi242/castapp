# CastApp — partage d'écran Android / iPhone → Windows, canal chiffré

Trois applications :

| App | Dossier | Rôle |
|---|---|---|
| **CastApp Windows** (Electron) | `hub/` | Reçoit et affiche **plusieurs** écrans en grille |
| **CastApp Android** (Kotlin) | `android/` | Partage l'écran (MediaProjection → H.264) |
| **CastApp iOS** (Swift) | `ios/` | Partage l'écran (ReplayKit Broadcast Extension → H.264) |

![dashboard](docs/dashboard.png)

## Sécurité du canal

- **TLS (WSS)** entre téléphone et PC. Le PC génère une fois un certificat auto-signé (conservé dans son dossier de données ; l'empreinte reste stable).
- **Épinglage du certificat** : le QR code contient l'empreinte SHA-256 ; les téléphones refusent tout autre certificat (donc pas d'attaque « homme du milieu » sur le Wi-Fi), et l'empreinte est vérifiée **avant** l'envoi du PIN.
- **PIN à 6 chiffres** + **verrouillage anti brute-force** (5 échecs → blocage 1 min par IP, blocage global si trop d'échecs).
- **Confirmation sur le PC** : chaque nouvel appareil doit être autorisé dans une fenêtre avant d'apparaître.
- Le dashboard n'écoute que sur `127.0.0.1` (vérification Host/Origin contre DNS-rebinding) ; seul le port TLS est exposé au réseau.
- Limite : le QR affiché contient le PIN, ne le montre pas à n'importe qui. Réseau local uniquement, pas de relais internet.

## Utilisation

1. **PC** : lance CastApp (Windows). Au 1er lancement, autorise le **pare-feu Windows** (réseaux privés), sinon les téléphones ne peuvent pas se connecter (port TCP 8765).
2. Clique **« Connecter un appareil »** (ou la tuile **« + Ajouter un écran »**) : un QR code s'affiche, avec 3 onglets **Wi-Fi / USB / Bluetooth**.
3. **Téléphone** (Android) : choisis la liaison **Wi-Fi**, **USB (câble)** ou **Bluetooth**, suis les étapes affichées, puis **« Scanner le QR code du PC »** dans l'app.
   - Android : « Démarrer le partage », accepte la capture.
   - iPhone : scanne le QR avec l'appareil photo, puis bouton de diffusion → « CastApp » → « Démarrer la diffusion ».
4. Sur le PC, clique « Autoriser » (la fenêtre indique la liaison). L'écran apparaît.

### Liaisons

| Liaison | Préparation | Qualité |
|---|---|---|
| **Wi-Fi** | téléphone et PC sur le même réseau | 1280 px, 4 Mbit/s, 30 i/s |
| **USB automatique** | Android : *Débogage USB* activé + câble ; sur le PC : onglet USB → « Lancer CastApp » (tunnel `adb reverse`, rien à scanner). `adb` est cherché dans le SDK Android ou via `CASTAPP_ADB`. | 1920 px, 8 Mbit/s, 60 i/s |
| **USB (partage de connexion)** | câble + *Partage via USB* sur le téléphone, puis scan du QR | idem USB |
| **Bluetooth** | téléphone associé + *Partage via Bluetooth* ; PC : Périphériques et imprimantes → clic droit sur le téléphone → *Se connecter via → Point d'accès* ; puis scan du QR | 720 px, 0,7 Mbit/s, 15 i/s |

Toutes les liaisons utilisent le même canal chiffré (TLS épinglé + PIN + confirmation). Le PC choisit le débit selon la liaison par laquelle la connexion arrive.

### Plusieurs écrans

Jusqu'à **16 téléphones** en même temps, une tuile chacun ; la tuile **« + Ajouter un écran »** ouvre l'appairage.
- **Clic** sur un écran (ou bouton *Agrandir*) : ce téléphone passe en grand, les autres en colonne à droite. **Clic** à nouveau, *Réduire* ou **Échap** : retour à la grille.
- **Double-clic** (ou *Plein écran*) : plein écran.
- *Déconnecter* : coupe ce téléphone.

![mode agrandi](docs/dashboard-focus.png)

Saisie manuelle possible dans l'app (« Le scan ne marche pas ? ») : adresse, code de sécurité et PIN sont affichés sur le PC sous le QR (« Saisie manuelle »).

## Obtenir les apps (compilées par GitHub Actions)

Onglet **Actions** du dépôt → dernier run vert → *Artifacts* :
- `castapp-windows` : installeur `.exe` + `.zip`
- `castapp-android-apk` : `app-debug.apk` (à installer en autorisant les sources inconnues ; ou `adb install`)
- iOS : la CI vérifie que ça compile (sans signature). **Pour l'installer sur un iPhone il faut un Mac + Xcode** : voir ci-dessous.

### Compiler en local

```bash
# Windows / PC (Node 18+)
cd hub && npm install && npm run app          # lancer
npm run dist                                  # fabriquer l'exe (sur Windows)

# Android : ouvrir android/ dans Android Studio, ou  cd android && ./gradlew assembleDebug

# iOS (Mac) : brew install xcodegen && cd ios && xcodegen generate && open CastApp.xcodeproj
```

**iOS — signature** : dans `ios/project.yml`, décommente `DEVELOPMENT_TEAM` avec ton Team ID, puis dans Xcode active la capability **App Groups** (`group.app.castapp`) sur les 2 cibles (CastApp et CastBroadcast). Les App Groups et l'extension de diffusion fonctionnent avec un compte Apple gratuit mais l'app expire au bout de 7 jours (compte payant = 1 an). Si l'identifiant `app.castapp.ios` est pris, change-le partout (project.yml + `preferredExtension` dans `CastAppApp.swift`).

## Tests sans téléphone

```bash
cd hub && npm test      # ffmpeg + Playwright/Chromium requis
```
Le test lance le hub, 3 faux téléphones (ffmpeg → H.264 → WSS épinglé) et un dashboard Chromium, puis vérifie : 3 tuiles distinctes décodées, late-join, déconnexion, PIN erroné refusé, **mauvaise empreinte refusée**, **ws:// non chiffré refusé**, **verrouillage après 5 échecs**, dashboard inaccessible avec un Host étranger, lancement USB refusé depuis une autre page web, liaisons classées (wifi/usb/bluetooth), tuile d'ajout, **agrandir / réduire** un écran.

## Protocole

`hub/src/protocol.js` : H.264 Annex-B sur WebSocket TLS (`/ingest`). QR : `castapp://pair?h=ip1,ip2&t=w,b&p=8765&fp=<sha256 hex>&pin=<pin>` (`t` = liaison de chaque adresse : `w` Wi-Fi/LAN, `u` USB, `b` Bluetooth). Le message `accepted` du PC contient `transport` et `profile` (`maxSize`, `bitrate`, `fps`).

## État de vérification (honnête)

Voir la section en bas, mise à jour après la CI.
