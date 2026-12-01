'use strict';
// Application Windows (Electron) : hub + dashboard dans une fenetre.
const { app, BrowserWindow, dialog, shell } = require('electron');
const path = require('path');
const { createHub } = require('../src/server');

if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('app.castapp.desktop');

let win, hub;
const PLATFORMS = { android: 'Android', ios: 'iPhone', 'ios-airplay': 'iPhone, AirPlay' };
const LINK_NAMES = { wifi: 'Wi-Fi / réseau local', usb: 'USB', bluetooth: 'Bluetooth' };

// Chaque nouvel appareil doit etre accepte a la main sur l'ordinateur (en plus du PIN).
async function approve(info) {
  const r = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Autoriser', 'Refuser'], defaultId: 1, cancelId: 1,
    title: 'Nouvel appareil',
    message: `Autoriser « ${info.name} » (${PLATFORMS[info.platform] || info.platform}) à partager son écran ?`,
    detail: info.platform === 'ios-airplay'
      ? `Recopie de l'écran (AirPlay)\n${info.ip}`
      : `Liaison : ${LINK_NAMES[info.transport] || info.transport}\nAdresse : ${info.ip}`,
  });
  return r.response === 0;
}

app.whenReady().then(async () => {
  hub = await createHub({ port: Number(process.env.CASTAPP_PORT) || 8765, dashboardPort: 0, dataDir: app.getPath('userData'), approve, usb: true });
  await hub.listen();
  win = new BrowserWindow({ width: 1280, height: 800, title: 'CastApp', autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true } });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(hub.dashboardUrl)) e.preventDefault(); });
  win.loadURL(hub.dashboardUrl);
});
app.on('window-all-closed', () => { hub?.close(); app.quit(); });
