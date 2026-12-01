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
   - iPhone : scanne le QR avec l'appareil photo, puis bouton de diffusion → « CastApp » → « Démarrer la diffusion ». L'iPhone suit aussi le débit de la liaison (Wi-Fi / USB / Bluetooth).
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
- iOS : sans secrets Apple, la CI vérifie seulement que ça compile. **Avec un compte Apple Developer payant**, elle signe et envoie l'app sur **TestFlight** à chaque push (aucun Mac nécessaire) : voir ci-dessous.

### iPhone via TestFlight (compte développeur payant, sans Mac)

À faire une seule fois :
0. **Enregistre ton iPhone** (sinon la signature échoue : « no devices ») : branche-le au PC, ouvre **Appareils Apple** (ou iTunes), clique sur le numéro de série jusqu'à voir l'**UDID**, copie-le, puis developer.apple.com → *Certificates, IDs & Profiles → Devices → +*.
1. **Identifiant** : choisis un identifiant unique, ex. `com.tonnom.castapp`. Sur GitHub : *Settings → Secrets and variables → Actions → Variables* → `CASTAPP_BUNDLE_ID` = cet identifiant (sinon `app.castapp.ios`, probablement déjà pris). L'extension sera `<id>.broadcast` et l'App Group `group.<id>`.
2. **Clé API** : [App Store Connect](https://appstoreconnect.apple.com) → *Utilisateurs et accès → Intégrations → Clés API App Store Connect* → nouvelle clé, accès **Admin** (nécessaire pour la signature gérée par Apple). Télécharge le `.p8` (une seule fois possible).
3. **Secrets GitHub** (*Secrets* → *New repository secret*) :
   - `APPLE_TEAM_ID` : ton Team ID (developer.apple.com → *Membership*)
   - `ASC_KEY_ID` : Key ID de la clé
   - `ASC_ISSUER_ID` : Issuer ID (en haut de la page des clés)
   - `ASC_KEY_P8` : tout le contenu du fichier `.p8` (lignes BEGIN/END comprises)
4. **Fiche de l'app** : lance une 1re fois la CI (*Actions → build → Run workflow*). L'archive enregistre les identifiants et l'App Group chez Apple ; l'envoi échoue tant que la fiche n'existe pas. Crée-la : App Store Connect → *Apps → + → Nouvelle app*, iOS, nom `CastApp` (ou autre si pris), identifiant de lot = ton `CASTAPP_BUNDLE_ID`. Relance la CI.
5. **TestFlight** : dans la fiche → onglet *TestFlight* → ajoute-toi comme testeur interne. Sur l'iPhone, installe l'app **TestFlight**, accepte l'invitation, installe CastApp. Chaque push sur GitHub crée un nouveau build (valable 90 jours).

Sur l'iPhone ensuite : scanne le QR du PC avec l'**appareil photo** → « Ouvrir dans CastApp » → **autorise l'accès au réseau local** (sinon le PC est introuvable ; modifiable dans *Réglages → CastApp*) → bouton de diffusion → *CastApp* → *Démarrer la diffusion*.

Liaisons iPhone :
- **Wi-Fi** : même réseau.
- **USB** : câble + *Réglages → Partage de connexion* activé ; sur le PC, installe l'app **Appareils Apple** (Microsoft Store) ou iTunes pour le pilote. Puis scan du QR (pas d'équivalent à `adb reverse` sur iPhone).
- **Bluetooth** : *Partage de connexion* activé, iPhone associé au PC, puis *Se connecter via → Point d'accès* sur le PC. Qualité réduite.

### Compiler en local

```bash
# Windows / PC (Node 18+)
cd hub && npm install && npm run app          # lancer
npm run dist                                  # fabriquer l'exe (sur Windows)

# Android : ouvrir android/ dans Android Studio, ou  cd android && ./gradlew assembleDebug

# iOS (Mac) : brew install xcodegen && cd ios && xcodegen generate && open CastApp.xcodeproj
```

**iOS sur Mac (optionnel)** : dans `ios/project.yml`, renseigne `DEVELOPMENT_TEAM` et `CASTAPP_BUNDLE_ID` (un seul endroit : l'extension, l'App Group et le bouton de diffusion en dérivent), puis `xcodegen generate` et lance depuis Xcode.

## Tests sans téléphone

```bash
cd hub && npm test      # ffmpeg + Playwright/Chromium requis
```
Le test lance le hub, 3 faux téléphones (ffmpeg → H.264 → WSS épinglé) et un dashboard Chromium, puis vérifie : 3 tuiles distinctes décodées, late-join, déconnexion, PIN erroné refusé, **mauvaise empreinte refusée**, **ws:// non chiffré refusé**, **verrouillage après 5 échecs**, dashboard inaccessible avec un Host étranger, lancement USB refusé depuis une autre page web, liaisons classées (wifi/usb/bluetooth), tuile d'ajout, **agrandir / réduire** un écran.

## Protocole

`hub/src/protocol.js` : H.264 Annex-B sur WebSocket TLS (`/ingest`). QR : `castapp://pair?h=ip1,ip2&t=w,b&p=8765&fp=<sha256 hex>&pin=<pin>` (`t` = liaison de chaque adresse : `w` Wi-Fi/LAN, `u` USB, `b` Bluetooth). Le message `accepted` du PC contient `transport` et `profile` (`maxSize`, `bitrate`, `fps`).

## État de vérification (honnête)

Voir la section en bas, mise à jour après la CI.
