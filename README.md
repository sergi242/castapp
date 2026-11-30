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
2. Clique **« Connecter un appareil »** : un QR code s'affiche.
3. **Téléphone** (même Wi-Fi) : scanne le QR avec l'**appareil photo** → l'app CastApp s'ouvre déjà appairée.
   - Android : « Démarrer le partage », accepte la capture.
   - iPhone : bouton de diffusion → « CastApp » → « Démarrer la diffusion ».
4. Sur le PC, clique « Autoriser ». L'écran apparaît. Plusieurs téléphones en même temps = plusieurs tuiles. Clic sur une tuile = plein écran.

Saisie manuelle possible dans les apps (adresses, empreinte, PIN affichés sur le PC) si le scan échoue.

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
Le test lance le hub, 3 faux téléphones (ffmpeg → H.264 → WSS épinglé) et un dashboard Chromium, puis vérifie : 3 tuiles distinctes décodées, late-join, déconnexion, PIN erroné refusé, **mauvaise empreinte refusée**, **ws:// non chiffré refusé**, **verrouillage après 5 échecs**, dashboard inaccessible avec un Host étranger.

## Protocole

`hub/src/protocol.js` : H.264 Annex-B sur WebSocket TLS (`/ingest`). QR : `castapp://pair?h=ip1,ip2&p=8765&fp=<sha256 hex>&pin=<pin>`.

## État de vérification (honnête)

Voir la section en bas, mise à jour après la CI.
