'use strict';
// Application Windows (Electron) : hub + dashboard dans une fenetre.
// + "Ecran principal" (2e fenetre, pour un projecteur / 2e moniteur)
// + "Partager cet ecran" (ce PC envoie son ecran vers un autre PC CastApp)
const { app, BrowserWindow, dialog, shell, ipcMain, desktopCapturer, session } = require('electron');
const path = require('path');
const { createHub } = require('../src/server');
const { parsePairUri, connectSender } = require('../src/sender');
const { discoverHubs } = require('../src/discovery');

// Meme dossier de donnees en version installee et en developpement : meme certificat => les
// telephones deja appaires (empreinte epinglee) continuent de se connecter sans rescanner.
app.setPath('userData', path.join(app.getPath('appData'), 'castapp-hub'));
if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('app.castapp.desktop');

let win, hub, mainView = null, shareWin = null;
const PLATFORMS = { android: 'Android', 'android-adb': 'Android, USB', ios: 'iPhone', 'ios-airplay': 'iPhone, AirPlay', pc: 'PC' };
const LINK_NAMES = { wifi: 'Wi-Fi / réseau local', usb: 'USB', bluetooth: 'Bluetooth' };

// Chaque nouvel appareil doit etre accepte a la main sur l'ordinateur (en plus du PIN).
async function approve(info) {
  const r = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Autoriser', 'Refuser'], defaultId: 1, cancelId: 1,
    title: 'Nouvel appareil',
    message: `Autoriser « ${info.name} » (${PLATFORMS[info.platform] || info.platform}) à partager son écran ?`,
    detail: info.platform === 'ios-airplay'
      ? `Recopie de l'écran (AirPlay)\n${info.ip}`
      : info.pinless
        ? `Appareil qui a trouvé ce PC sur le réseau, sans scan (${info.ip})\n\nVérifie que l'autre appareil affiche le code : ${info.code}\nSi le code est différent, clique « Refuser ».`
        : `Liaison : ${LINK_NAMES[info.transport] || info.transport}\nAdresse : ${info.ip}`,
  });
  return r.response === 0;
}

const isOurs = (url) => !!hub?.dashboardUrl && url.startsWith(hub.dashboardUrl);

function openMainView() {
  if (mainView && !mainView.isDestroyed()) { mainView.show(); mainView.focus(); return; }
  mainView = new BrowserWindow({
    width: 1280, height: 720, title: 'CastApp — Écran principal', backgroundColor: '#000', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  guard(mainView);
  mainView.loadURL(hub.dashboardUrl + '?view=main');
  mainView.on('closed', () => { mainView = null; });
}

function openShare() {
  if (shareWin && !shareWin.isDestroyed()) { shareWin.show(); shareWin.focus(); return; }
  shareWin = new BrowserWindow({
    width: 760, height: 640, title: 'CastApp — Partager cet écran', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: path.join(__dirname, 'share-preload.js') },
  });
  guard(shareWin);
  shareWin.loadURL(hub.dashboardUrl + 'share.html');
  shareWin.on('closed', () => { stopShare(); shareWin = null; });
}

function guard(w) {
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (isOurs(url) && url.includes('view=main')) { openMainView(); return { action: 'deny' }; }
    if (isOurs(url) && url.includes('share.html')) { openShare(); return { action: 'deny' }; }
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => { if (!isOurs(url)) e.preventDefault(); });
}

// ---- partage de cet ecran vers un autre PC
let sender = null, pendingSource = null, pendingAudio = null; // null | 'loopback' | 'loopbackWithMute'
const shareEvent = (ev) => { if (shareWin && !shareWin.isDestroyed()) shareWin.webContents.send('share:event', ev); };
function stopShare() { sender?.close(); sender = null; }

ipcMain.handle('share:sources', async (e) => {
  if (e.sender !== shareWin?.webContents) return [];
  const list = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
  return list.map((s) => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.toDataURL() }));
});
// recherche des PC CastApp sur le reseau (sauf celui-ci)
ipcMain.handle('share:discover', async (e) => {
  if (e.sender !== shareWin?.webContents) return [];
  const list = await discoverHubs({ timeoutMs: 1500 });
  return list.filter((h) => h.fingerprint !== hub.fingerprint);
});
ipcMain.handle('share:start', async (e, { uri, target, sourceId, width, height, audio }) => {
  if (e.sender !== shareWin?.webContents) return { ok: false };
  // PC trouve par la recherche : empreinte epinglee, pas de PIN (le PC principal autorise)
  const pair = target && /^[0-9a-f]{64}$/.test(target.fingerprint || '')
    ? { hosts: [String(target.host)], port: Number(target.port) || 8765, fingerprint: target.fingerprint, pin: '' }
    : parsePairUri(uri);
  if (!pair) return { ok: false, error: "Choisis un PC dans la liste (ou colle un lien valide)" };
  stopShare();
  pendingSource = sourceId;
  pendingAudio = ['loopback', 'loopbackWithMute'].includes(audio) ? audio : null;
  sender = connectSender(pair, {
    width: Number(width) || 1920, height: Number(height) || 1080,
    onAccepted: (profile) => shareEvent({ type: 'accepted', profile }),
    onKeyframe: () => shareEvent({ type: 'keyframe' }),
    onClose: (reason) => { sender = null; shareEvent({ type: 'closed', reason }); },
  });
  return { ok: true };
});
ipcMain.handle('share:stop', (e) => { if (e.sender === shareWin?.webContents) stopShare(); });
ipcMain.on('share:frame', (e, flags, data) => { if (e.sender === shareWin?.webContents) sender?.send(flags, data); });
ipcMain.on('share:audio-config', (e, cfg) => { if (e.sender === shareWin?.webContents) sender?.audioConfig(cfg || {}); });

app.whenReady().then(async () => {
  hub = await createHub({ port: Number(process.env.CASTAPP_PORT) || 8765, dashboardPort: 0, dataDir: app.getPath('userData'), approve, usb: true });
  await hub.listen();

  // getDisplayMedia() de la fenetre de partage : capture la source choisie dans la liste (pas de selecteur systeme)
  session.defaultSession.setDisplayMediaRequestHandler(async (req, callback) => {
    if (req.frame?.url && !isOurs(req.frame.url)) return callback({});
    const all = await desktopCapturer.getSources({ types: ['screen', 'window'] });
    const src = all.find((s) => s.id === pendingSource) || all.find((s) => s.id.startsWith('screen:'));
    // son du PC (Windows) : capture "loopback" de tout ce que ce PC joue, seulement si demande
    callback(src ? { video: src, ...(req.audioRequested && pendingAudio ? { audio: pendingAudio } : {}) } : {});
  });

  // autoplayPolicy : le mixeur doit jouer le son des ecrans sans attendre un clic
  win = new BrowserWindow({ width: 1280, height: 800, title: 'CastApp', autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true, autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false } });
  guard(win);
  win.loadURL(hub.dashboardUrl);
  win.on('closed', () => { win = null; app.quit(); });
});
app.on('window-all-closed', () => { stopShare(); hub?.close(); app.quit(); });
