# CastApp — caster plusieurs écrans de téléphone sur un ordinateur

Le **hub** tourne sur l'ordinateur et affiche **tous** les écrans (iPhone + Android) connectés au même réseau Wi-Fi dans une grille. Clic sur une tuile = plein écran.

![dashboard](docs/dashboard.png)

```
Android (app CastApp) ──H.264/WebSocket──┐
Android (app CastApp) ──────────────────►├─► hub Node ─► dashboard (navigateur, WebCodecs)
iPhone  (AirPlay natif) ─► UxPlay ───────┘     http://localhost:8765
```

## État de la vérification (honnête)

| Élément | Statut |
|---|---|
| Hub + protocole + dashboard multi-écrans | **Testé** : 3 faux téléphones simultanés (ffmpeg), 3 tuiles distinctes décodées, late-join, déconnexion, PIN rejeté (`npm test`) |
| Lancement de N instances UxPlay (flags vérifiés via `uxplay -h`) | Lancement OK ; **non testé avec un vrai iPhone**, et affichage dans une fenêtre UxPlay séparée (pas dans la grille web) |
| App Android (Kotlin) | **Écrite mais jamais compilée ni lancée** (pas de SDK Android ici). À ouvrir dans Android Studio ; des petits correctifs sont possibles |

## 1. Hub (ordinateur)

Prérequis : Node.js ≥ 18, navigateur Chrome/Edge/Chromium récent (WebCodecs H.264).

```bash
cd hub
npm install
npm start                    # Android seulement
npm start -- --iphones 2     # + 2 récepteurs AirPlay (2 iPhone en parallèle)
```

Le terminal affiche le **PIN** et l'adresse IP. Ouvre `http://localhost:8765`. Bouton « Connecter un appareil » = PIN + adresse + QR.

Sécurité : le dashboard n'est accessible que depuis l'ordinateur (`--allow-remote-view` pour l'ouvrir au réseau). Un téléphone doit fournir le PIN pour apparaître. Le flux n'est pas chiffré (réseau local de confiance uniquement). Pare-feu : autoriser le port TCP 8765.

Options : `--port N`, `--pin XXXX`, `--iphones N`, `--allow-remote-view`.

## 2. Android

1. Ouvre le dossier `android/` dans **Android Studio** (il génère le wrapper Gradle), puis Run sur le téléphone (ou `Build > Build APK`).
2. Téléphone sur le même Wi-Fi. Lance **CastApp** : l'adresse du hub est détectée automatiquement (mDNS), sinon saisis `IP:8765`.
3. Entre le **PIN**, « Démarrer le cast », accepte la capture d'écran. Une notification reste affichée (obligatoire Android 14+).

Plusieurs téléphones Android : répète l'opération sur chacun.
Limite : l'orientation est fixée au démarrage (relancer le cast après rotation).

## 3. iPhone (AirPlay, sans app)

Apple ne permet pas à une app tierce de capturer l'écran sans extension ReplayKit signée ; on utilise donc AirPlay via [UxPlay](https://github.com/FDH2/UxPlay).

- **Linux** : `sudo apt install uxplay gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav avahi-daemon`
- **macOS** : `brew install uxplay` (ou compiler depuis GitHub)
- **Windows** : build UxPlay + Bonjour (voir dépôt UxPlay)

Lance `npm start -- --iphones N` : N destinations `CastApp-iPhone-1…N` apparaissent. Sur chaque iPhone : Centre de contrôle → **Recopie de l'écran** → choisis une destination **différente** par iPhone. Le hub lance chaque instance avec son nom, son identifiant (`-m`), sa clé (`-key`) et ses ports (`-p`) propres, ce qui permet le parallélisme. Chaque écran iPhone s'ouvre dans sa **propre fenêtre UxPlay** (intégration à la grille web : amélioration future).

## Tests sans téléphone

```bash
cd hub && npm test   # nécessite ffmpeg et Playwright/Chromium
node tools/fake-sender.js --name "Test" --pin 1234   # un faux téléphone à la main
```

## Protocole

Voir `hub/src/protocol.js` : H.264 Annex-B sur WebSocket (`/ingest` pour les envoyeurs, `/view` pour le dashboard).
