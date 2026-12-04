'use strict';
// Pont minimal (fenetre "Partager cet ecran") : la page ne voit que ces fonctions, pas Node.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('castappShare', {
  sources: () => ipcRenderer.invoke('share:sources'),
  /** PC CastApp trouves sur le reseau : [{name, host, port, fingerprint, code}] */
  discover: () => ipcRenderer.invoke('share:discover'),
  /** prepare la capture (source choisie) puis se connecte au PC cible (target = PC trouve, sinon lien) */
  start: (target, uri, sourceId, width, height, audio) => ipcRenderer.invoke('share:start', { target, uri, sourceId, width, height, audio }),
  audioConfig: (cfg) => ipcRenderer.send('share:audio-config', cfg),
  stop: () => ipcRenderer.invoke('share:stop'),
  send: (flags, data) => ipcRenderer.send('share:frame', flags, data),
  on: (cb) => {
    const h = (_e, ev) => cb(ev);
    ipcRenderer.on('share:event', h);
    return () => ipcRenderer.removeListener('share:event', h);
  },
});
