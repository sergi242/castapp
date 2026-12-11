# CastApp — partage d'écran Android / iPhone / PC → Windows, canal chiffré

Trois applications :

| App | Dossier | Rôle |
|---|---|---|
| **CastApp Windows** (Electron) | `hub/` | Reçoit et affiche **plusieurs** écrans en grille, **écran principal** ; peut aussi **envoyer son propre écran** vers un autre PC CastApp |
| **CastApp Android** (Kotlin) | `android/` | Partage l'écran (MediaProjection → H.264) |
| **CastApp iOS** (Swift) | `ios/` | Partage l'écran (ReplayKit Broadcast Extension → H.264) |

![dashboard](docs/dashboard.png)

## CastApp TV (Android TV / Google TV), sans PC

`android/tv/` : la télé reçoit directement l'écran du téléphone (image + son).

1. Compiler : `cd android && ./gradlew :tv:assembleDebug`
2. Installer : `adb connect <ip-de-la-télé>` puis `adb -s <ip-de-la-télé>:5555 install -r tv/build/outputs/apk/debug/tv-debug.apk`
3. Ouvrir **CastApp TV** sur la télé ; dans l'app du téléphone, **« Trouver le PC »**, choisir « TV … », puis **Autoriser** à la télécommande.

Un seul écran à la fois, canal TLS épinglé, pas de PIN : chaque connexion doit être autorisée sur la télé. Port 8765, ou 8768 et suivants s'il est déjà pris.

## Sécurité du canal

- **TLS (WSS)** entre téléphone et PC. Le PC génère une fois un certificat auto-signé (conservé dans son dossier de données ; l'empreinte reste stable).
- **Épinglage du certificat** : le QR code contient l'empreinte SHA-256 ; les téléphones refusent tout autre certificat (donc pas d'attaque « homme du milieu » sur le Wi-Fi), et l'empreinte est vérifiée **avant** l'envoi du PIN.
- **PIN à 6 chiffres** + **verrouillage anti brute-force** (5 échecs → blocage 1 min par IP, blocage global si trop d'échecs).
- **Confirmation sur le PC** : chaque nouvel appareil doit être autorisé dans une fenêtre avant d'apparaître.
- Le dashboard n'écoute que sur `127.0.0.1` (vérification Host/Origin contre DNS-rebinding) ; seul le port TLS est exposé au réseau.
- **Recopie AirPlay (iPhone sans app)** : code AirPlay à 4 chiffres exigé par UxPlay + même confirmation « Autoriser » sur le PC ; la vidéo passe d'UxPlay au hub uniquement par `127.0.0.1` (paquets d'une autre adresse ignorés). Voir ses limites plus bas.
- **« Trouver le PC » (sans scan)** : le téléphone interroge le réseau local, épingle l'empreinte reçue et affiche un code à comparer avec celui du PC, qui doit cliquer « Autoriser ». Le premier contact n'est pas authentifié autrement : refuse si les codes diffèrent. Désactivable avec la recherche réseau.
- Limite : le QR affiché contient le PIN, ne le montre pas à n'importe qui. Réseau local uniquement, pas de relais internet.

## Utilisation

1. **PC** : lance CastApp (Windows). Au 1er lancement, autorise le **pare-feu Windows** (réseaux privés), sinon les téléphones ne peuvent pas se connecter (port TCP 8765).
2. Clique **« Connecter un appareil »** (ou la tuile **« + Ajouter un écran »**) : un QR code s'affiche, avec 3 onglets **Wi-Fi / USB / Bluetooth**.
3. **Téléphone** (Android) : choisis la liaison **Wi-Fi**, **USB (câble)** ou **Bluetooth**, suis les étapes affichées, puis **« Scanner le QR code du PC »** dans l'app.
   - Android : « Démarrer le partage », accepte la capture.
   - iPhone : scanne le QR avec l'appareil photo, puis bouton de diffusion → « CastApp » → « Démarrer la diffusion ». L'iPhone suit aussi le débit de la liaison (Wi-Fi / USB / Bluetooth).
4. Sur le PC, clique « Autoriser » (la fenêtre indique la liaison). L'écran apparaît.

### Sans rien scanner

1. Prépare la liaison (même Wi-Fi, ou câble + partage de connexion USB, ou partage Bluetooth).
2. Dans l'app du téléphone : **« Trouver le PC »** → vérifie le code → **Connecter** (le partage démarre).
3. Sur le PC : **Autoriser** si le code est le même.

### Android par USB, avec ou sans application

Active *Débogage USB* sur le téléphone (obligatoire : Android l'exige), branche le câble, puis *Connecter un appareil* → **USB** :
- **Afficher l'écran (sans app)** : rien à installer ni à toucher sur le téléphone (outil `screenrecord` intégré à Android, relancé toutes les 3 minutes). Pas de son ; l'image n'est envoyée que lorsque l'écran change ; après une rotation, arrête puis relance.
- **Via l'app (avec le son)** : ouvre CastApp sur le téléphone, déjà appairé par le câble.

Vérifié sur un nubia NX789J (Android 16) pour le mode sans application.

### iPhone par câble

Le câble sert de **réseau** (partage de connexion, adresse 172.20.10.x) : il n'affiche pas l'écran tout seul. Sur cette liaison :
- **sans app** : *Recopie de l'écran* (AirPlay) vers CastApp-1. UxPlay s'y annonce (vérifié depuis le PC) ; la recopie depuis l'iPhone par câble n'est **pas encore confirmée**. Si les récepteurs n'apparaissent pas : UxPlay ne s'annonce que sur une liaison à la fois (coupe le Wi-Fi du PC puis relance la recopie), et certains antivirus (ex. Kaspersky) occupent aussi le port mDNS 5353.
- **avec l'app CastApp iOS** (*Trouver le PC*) : seulement si elle est installée par TestFlight, dont l'envoi échoue pour l'instant.

### Vérifier ce PC

*Connecter un appareil* → onglet **🩺 Vérifier ce PC** : CastApp détecte ce qui manque et propose de le réparer ou de le télécharger. Rien n'est modifié sans clic ; Windows demande confirmation pour les réglages système.

| Contrôle | Réparation proposée |
|---|---|
| Pare-feu pour les téléphones et AirPlay | règles limitées au **réseau local**, pour CastApp et uxplay seulement |
| Pilote iPhone remplacé (ex. libusb installé par iPhoneMirror) | retrait du pilote, après confirmation (le logiciel d'origine perd son mode USB) |
| Composants Apple manquants | télécharge et installe « Appareils Apple » (winget, après confirmation), sinon ouvre la fiche du Microsoft Store |
| adb manquant (Android) | installe Android Platform-Tools (winget) |

Avec le partage de connexion seul (sans débogage USB), le PC ne peut pas démarrer l'app du téléphone : il faut l'ouvrir et toucher « Trouver le PC ».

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

### Écran principal (projecteur / 2e écran)

Bouton **« Écran principal »** en haut : ouvre une fenêtre qui n'affiche **qu'une source**, en grand, à placer sur un projecteur, une télé ou un 2e moniteur (**double-clic** ou **F** = plein écran).
- **Basculer** : bouton **Principal** sur une tuile, touches **1 à 9** (n° de la source) ou **← / →**, depuis le dashboard ou la fenêtre principale (barre des sources en bas, masquée quand la souris ne bouge plus).
- La source affichée est entourée en **rouge** dans la grille. La 1re source connectée devient l'écran principal ; s'il se déconnecte, on passe à la suivante.
- Toutes les sources marchent : Android, iPhone (app ou AirPlay), autre PC.

### Partager l'écran d'un autre PC du réseau

Chaque PC Windows avec CastApp peut **envoyer** son écran vers le PC qui affiche (le « PC principal »). Aucun lien ni PIN : recherche automatique sur le réseau, puis autorisation sur le PC principal.
1. Les deux PC sur le **même réseau**, CastApp ouvert sur les deux (pare-feu autorisé au 1er lancement).
2. Sur le PC qui **envoie** : **« Partager cet écran »** → le PC principal apparaît dans la liste (nom + code) → choisis l'écran ou une fenêtre → **« Démarrer le partage »**.
3. Sur le PC principal : une fenêtre demande d'autoriser ce PC et affiche un **code** (ex. `A3F2 4A12`). Vérifie que c'est le même code que dans la liste de l'autre PC, puis **« Autoriser »**. L'écran arrive en tuile (1920 px, 6 Mbit/s, 30 i/s sur Wi-Fi/câble) et peut passer en écran principal.

Sécurité : le PC principal répond à la recherche (UDP 8767) avec l'empreinte de son certificat ; le PC émetteur l'épingle et n'accepte rien d'autre (canal TLS chiffré). Sans PIN, c'est **l'autorisation sur le PC principal + le code identique** qui protège : si le code diffère, refuse. Anti-spam : une demande en attente par adresse, 3 au total, 1 min de blocage après un refus. Les téléphones gardent le PIN.
Pour ne plus être visible : « Connecter un appareil » → onglet Wi-Fi → *Visible par les autres PC : off* (les PC doivent alors utiliser *Copier le lien (autre PC)* + « Coller un lien », avec PIN).

Encodage H.264 par le PC émetteur (WebCodecs, accélération matérielle si disponible). Son : case **« Partager le son de ce PC »** (désactivée par défaut), avec en option la coupure des haut-parleurs locaux. Tout ce que le PC joue est envoyé (Opus) ; n'active pas le son dans les deux sens entre deux PC, cela ferait une boucle.

## Son et mixeur

Bouton **« 🔊 Son »** en haut du dashboard :
- volume général ;
- une ligne par écran : vu-mètre, muet, **Écouter seul**, volume (jusqu'à 150 %) ;
- **Tous les écrans** ou **Un seul à la fois** ;
- option **« Le son suit l'écran agrandi (ou principal) »**.

Chaque tuile qui a du son porte aussi un bouton haut-parleur. Les réglages sont mémorisés par nom d'appareil. La fenêtre « Écran principal » reste muette pour éviter un double son.

| Source | Son |
|---|---|
| iPhone par AirPlay | oui |
| Autre PC CastApp | oui, si « Partager le son de ce PC » est coché |
| App Android | oui (Android 10+) : accepte la permission « micro », exigée par Android pour capturer le son interne ; le micro n'est pas écouté. Certaines apps interdisent la capture (silence). |
| App iOS | oui (son des apps, pas le micro), avec une nouvelle version TestFlight |

Les apps envoient le son en PCM : stéréo 48 kHz (Android) ou le format iOS, et en mono basse fréquence par Bluetooth.

## iPhone sans app (AirPlay)

Pour un iPhone/iPad **sans rien installer dessus** : la *Recopie de l'écran* native d'iOS vers le PC. Le PC fait tourner [UxPlay](https://github.com/FDH2/UxPlay) (récepteur AirPlay libre), une instance par iPhone ; chaque écran arrive comme une tuile normale de la grille (agrandir, plein écran, *Déconnecter*).

**Utilisation**
1. Dans CastApp (PC), bouton **« Recopie AirPlay : off »** en haut → il passe à *on*. Les récepteurs **CastApp-1 … CastApp-4** apparaissent (4 par défaut ; variable `CASTAPP_AIRPLAY_SLOTS=8` pour plus). Le réglage est mémorisé.
2. iPhone sur le **même Wi-Fi** : Centre de contrôle → **Recopie de l'écran** → choisis un récepteur **libre** (*Connecter un appareil* → onglet *iPhone sans app* indique lesquels sont occupés).
3. L'iPhone demande un **code AirPlay** : c'est le code à 4 chiffres affiché dans cet onglet (nouveau à chaque lancement de CastApp ; un iPhone déjà appairé peut ne plus le redemander).
4. Sur le PC, **« Autoriser »**. La tuile apparaît, marquée *AirPlay*. *Déconnecter* coupe l'iPhone (le récepteur redémarre, prêt pour un autre).

**UxPlay est inclus dans l'installeur Windows** (`resources\uxplay\` : UxPlay 1.74 + les plugins GStreamer nécessaires et leurs DLL, ~180 Mo une fois installé ; installeur complet ~170 Mo). Il n'y a rien à installer en plus : au 1er clic sur « Recopie AirPlay », Windows demande d'autoriser `uxplay.exe` dans le pare-feu ; coche **réseaux privés**. Licences et sources : `resources\uxplay\licenses\` (UxPlay est sous GPL-3, GStreamer sous LGPL).

La CI compile UxPlay (MSYS2, commit fixé) puis lance `node tools/bundle-uxplay.js`. Ce script copie `uxplay.exe`, les plugins utiles et toutes leurs dépendances (calculées avec `objdump`) dans `hub/build/uxplay`, qu'electron-builder embarque. CastApp lance ce UxPlay avec son propre environnement GStreamer, sans dépendre de MSYS2 : c'est vérifié avec un PATH réduit au système.

**Développement / ancienne installation : UxPlay via MSYS2.** Il faut **UxPlay 1.73 ou plus** (option `-vrtp`), et il n'existe pas d'exécutable Windows officiel : on le compile avec MSYS2 (procédure du README d'UxPlay, ~15 min). Automatique :
```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -AirPlay
```
Ce que fait le script (ou à la main, dans le terminal *MSYS2 UCRT64*) :
```bash
winget install MSYS2.MSYS2                      # (PowerShell) installe C:\msys64
pacman -Syu
pacman -S --needed git mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-ninja \
  mingw-w64-ucrt-x86_64-libplist mingw-w64-ucrt-x86_64-gstreamer mingw-w64-ucrt-x86_64-gst-plugins-base \
  mingw-w64-ucrt-x86_64-gst-plugins-good mingw-w64-ucrt-x86_64-gst-plugins-bad mingw-w64-ucrt-x86_64-gst-libav
git clone https://github.com/FDH2/UxPlay && cd UxPlay && mkdir build && cd build
cmake .. -G Ninja && ninja && cmake --install . --prefix $HOME/../../ucrt64   # -> C:\msys64\ucrt64\bin\uxplay.exe
```
- **Découverte (Bonjour/mDNS)** : UxPlay 1.74 contient son propre mDNS (expérimental), rien d'autre à installer. Avec une version plus ancienne (ou `cmake -DUSE_DNS_SD=1`), installe d'abord le **Bonjour SDK for Windows** (`C:\Program Files\Bonjour SDK`) et le service Bonjour (fourni avec iTunes / Appareils Apple).
- CastApp cherche `uxplay.exe` dans : variable `CASTAPP_UXPLAY`, `resources\uxplay\` (installeur), `hub\build\uxplay\` (dev, après `npm run bundle:uxplay`), `C:\msys64\ucrt64\bin`, `C:\msys64\mingw64\bin`, puis le `PATH`. Sinon le bouton reste grisé (« UxPlay introuvable » / « trop ancien »).
- **Pare-feu** : autorise `uxplay.exe` sur les réseaux **privés** (fenêtre au 1er lancement, ou en PowerShell administrateur) :
  ```powershell
  New-NetFirewallRule -DisplayName "UxPlay (CastApp)" -Direction Inbound -Program "C:\msys64\ucrt64\bin\uxplay.exe" -Action Allow -Profile Private -Protocol Any
  ```
  Ports : mDNS UDP 5353 et, pour CastApp-*k*, TCP+UDP `7200+10(k-1)` à `+2` (7200-7202, 7210-7212, …). Le PC doit être en profil réseau **Privé**, et le Wi-Fi sans « isolation des clients ». Vérifie avec `Get-NetConnectionProfile` : si le réseau est **Public**, passe-le en Privé (*Paramètres → Réseau et Internet → ton Wi-Fi → Type de profil réseau → Privé*). Sinon, la règle ci-dessus ne s'applique pas et l'iPhone voit le récepteur sans pouvoir s'y connecter.

**Comment ça marche** : chaque instance est lancée avec `-n CastApp-k -nh -m <ID unique> -p <ports> -pin <code> -reg/-key <fichiers du dossier de données> -vrtp "config-interval=-1 ! udpsink host=127.0.0.1 port=<port local>"`. UxPlay déchiffre le flux et l'envoie en RTP H.264 au hub (`hub/src/airplay.js`), qui reconstitue les images (RFC 6184) et les envoie au dashboard comme pour l'app. Les logs d'UxPlay donnent le nom de l'iPhone (`connection request from …`) ; la fin de la recopie est détectée quand le processus UxPlay n'a plus de connexion TCP établie (vérifié toutes les 3 s). Si UxPlay plante en boucle (port pris, plugin GStreamer manquant…), le récepteur s'arrête et l'erreur s'affiche dans l'onglet *iPhone sans app*.

**Limites (honnêtes)**
- **Testé avec un vrai iPhone (iPhone17,1)** : appairage par code, recopie, tuile. Deux problèmes trouvés en route :
  - UxPlay 1.74 plantait juste après l'appairage par code : il vérifiait un mot de passe inexistant, `strlen(NULL)`. Corrigé par `hub/tools/uxplay-pin-digest-fix.patch`, appliqué par la CI et par `setup-windows.ps1`.
  - L'iPhone n'envoie qu'une seule image clé, au début. Les images arrivées pendant « Autoriser » étaient perdues, d'où une image verte et baveuse. Elles sont maintenant gardées et rejouées.
- Image en 498×1080 environ : UxPlay annonce un écran 1920×1080, donc un iPhone en portrait est réduit à 1080 px de haut.
- Le mDNS intégré d'UxPlay 1.74 n'annonce que sur **une** interface, choisie au démarrage : la 1re active avec une passerelle, hors adaptateurs virtuels. Si le PC a Ethernet + Wi-Fi sur deux réseaux différents, l'iPhone doit être sur ce réseau-là. CastApp relance les récepteurs libres quand les adresses réseau changent (câble débranché, autre Wi-Fi).
- L'installeur grossit à cause d'UxPlay : GStreamer exige le plugin `libav`, donc ffmpeg et ses codecs (x265, aom, svt-av1…), même s'ils ne servent pas ici.
- **Wi-Fi uniquement** (AirPlay = découverte mDNS sur le réseau local), pas d'USB ni de Bluetooth.
- **Son** : envoyé par UxPlay (`-artp`, PCM 44,1 kHz) au mixeur du dashboard, après le volume réglé sur l'iPhone ; `CASTAPP_AIRPLAY_AUDIO=0` le coupe. Image et son ne sont pas synchronisés à la milliseconde. Latence plus élevée que l'app, 30 i/s max.
- Code AirPlay à **4 chiffres** (contre 6 pour l'app) ; un iPhone déjà appairé peut se reconnecter sans code : la **confirmation « Autoriser »** sur le PC reste demandée à chaque connexion.
- Impossible de demander une image clé à l'iPhone. Le hub garde donc toutes les images depuis la dernière image clé, jusqu'à 64 Mo, et les rejoue après « Autoriser », à l'ouverture d'un dashboard ou après une erreur de décodage. Au-delà de 64 Mo (longue recopie), un nouveau dashboard voit une image dégradée. Si l'écran de l'iPhone ne bouge pas pendant 10 min, la tuile est retirée (elle revient au mouvement suivant, avec une nouvelle confirmation).
- Plusieurs instances UxPlay sur un même PC : avec le mDNS intégré (expérimental) de la 1.74, les 4 annonces sont bien visibles depuis le PC ; pas encore confirmé depuis un iPhone. En cas de souci : `CASTAPP_AIRPLAY_SLOTS=1`, ou compiler avec Bonjour (`-DUSE_DNS_SD=1`).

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
npm run test:airplay    # seulement la recopie AirPlay
npm run test:audio      # seulement le son et le mixeur
node tools/diagnose-test.js   # « Vérifier ce PC » et connexion sans scan
node tools/usb-test.js        # Android USB sans application (faux adb)
npm run test:pc         # seulement PC émetteur + écran principal (sans navigateur)
```
Le test lance le hub, 3 faux téléphones (ffmpeg → H.264 → WSS épinglé) et un dashboard Chromium, puis vérifie : 3 tuiles distinctes décodées, late-join, déconnexion, PIN erroné refusé, **mauvaise empreinte refusée**, **ws:// non chiffré refusé**, **verrouillage après 5 échecs**, dashboard inaccessible avec un Host étranger, lancement USB refusé depuis une autre page web, liaisons classées (wifi/usb/bluetooth), tuile d'ajout, **agrandir / réduire** un écran, **fenêtre écran principal** (une seule source, bascule avec la touche 2, décodage de la nouvelle source).

`tools/pc-share-test.js` : l'émetteur PC (`src/sender.js`) contre un vrai hub : lien d'appairage analysé, **mauvaise empreinte refusée avant le PIN**, mauvais PIN, adresse injoignable → suivante, profil 1920 px, tuile `pc`, flux H.264 (ffmpeg) découpé SPS/PPS + images clés ; **recherche réseau** (PC trouvé avec son code, connexion sans PIN acceptée seulement après autorisation, refus → blocage 1 min, téléphone sans PIN refusé, recherche désactivée → invisible et PIN exigé, bascule refusée depuis une autre page web) ; écran principal : 1re source par défaut, bascule, id inconnu ignoré, retour à la suivante quand la source part.

`tools/airplay-test.js` (sans iPhone ni UxPlay) : ffmpeg paquetise du H.264 en RTP (NAL simples, STAP-A, FU-A) et l'envoie aux ports locaux des récepteurs AirPlay, comme UxPlay avec `-vrtp`. Vérifie : reconstitution des images, perte de paquet (attente de l'image clé suivante), rebouclage du numéro de séquence, activation refusée depuis une autre page web, tuile `ios-airplay` décodée avec le nom de l'iPhone, confirmation PC et refus, *Agrandir* + *Déconnecter*, fin de connexion, désactivation. Sous Windows, il lance aussi un **faux UxPlay** (`tools/fake-uxplay.js`, mêmes arguments et logs) pour vérifier : lancement, nom de l'iPhone lu dans les logs, *Déconnecter* → relance, fin de recopie détectée par les connexions TCP, arrêt + erreur affichée si UxPlay plante en boucle.

## Protocole

Son : message texte `audio-config` (`codec` : `opus`, `aac`, `pcm-s16le`, `pcm-s16be` ; `sampleRate`, `channels`) puis messages binaires avec le bit `4` des flags (une trame encodée ou un bloc PCM). Le hub ne mélange jamais le son avec la vidéo.

`hub/src/protocol.js` : H.264 Annex-B sur WebSocket TLS (`/ingest`). QR : `castapp://pair?h=ip1,ip2&t=w,b&p=8765&fp=<sha256 hex>&pin=<pin>` (`t` = liaison de chaque adresse : `w` Wi-Fi/LAN, `u` USB, `b` Bluetooth). Le message `accepted` du PC contient `transport` et `profile` (`maxSize`, `bitrate`, `fps`). `platform` du hello : `android`, `ios` ou `pc`. Dashboard ↔ hub : `{type:"program", id}` = écran principal (partagé par toutes les fenêtres).

## État de vérification (honnête)

Voir la section en bas, mise à jour après la CI.
