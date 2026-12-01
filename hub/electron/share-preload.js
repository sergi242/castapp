'use strict';
// Pont minimal (fenetre "Partager cet ecran") : la page ne voit que ces fonctions, pas Node.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('castappShare', {
  sources: () => ipcRenderer.invoke('share:sources'),
  /** prepare la capture (source choisie) puis se connecte au PC cible */
  start: (uri, sourceId, width, height) => ipcRenderer.invoke('share:start', { uri, sourceId, width, height }),
  stop: () => ipcRenderer.invoke('share:stop'),
  send: (flags, data) => ipcRenderer.send('share:frame', flags, data),
  on: (cb) => {
    const h = (_e, ev) => cb(ev);
    ipcRenderer.on('share:event', h);
    return () => ipcRenderer.removeListener('share:event', h);
  },
});
