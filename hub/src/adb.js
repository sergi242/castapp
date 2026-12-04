'use strict';
// USB via ADB : detecte les telephones Android branches (debogage USB active), ouvre un tunnel
// "adb reverse" vers le port TLS du hub, et peut lancer l'app deja appairee (castapp://pair?h=127.0.0.1...).
// Le canal reste chiffre et epingle : le tunnel ne transporte que les octets TLS.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { createAdbMirror } = require('./adbmirror');

const EXE = process.platform === 'win32' ? 'adb.exe' : 'adb';

function findAdb() {
  const env = process.env;
  const candidates = [
    env.CASTAPP_ADB,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', EXE), // installe par "Verifier ce PC"
    process.resourcesPath && path.join(process.resourcesPath, 'platform-tools', EXE),
    env.ANDROID_HOME && path.join(env.ANDROID_HOME, 'platform-tools', EXE),
    env.ANDROID_SDK_ROOT && path.join(env.ANDROID_SDK_ROOT, 'platform-tools', EXE),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', EXE),
    process.platform === 'win32' && 'C:\\Android\\sdk\\platform-tools\\adb.exe',
    env.HOME && path.join(env.HOME, 'Library', 'Android', 'sdk', 'platform-tools', EXE),
    env.HOME && path.join(env.HOME, 'Android', 'Sdk', 'platform-tools', EXE),
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.statSync(c).isFile()) return c; } catch { /* absent */ } }
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    const c = path.join(dir, EXE);
    try { if (fs.statSync(c).isFile()) return c; } catch { /* absent */ }
  }
  return null;
}

function run(adb, args, timeout = 8000, pre = []) {
  return new Promise((resolve) => {
    execFile(adb, [...pre, ...args], { windowsHide: true, timeout }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') }));
  });
}

/** Gestionnaire USB : interroge "adb devices" et maintient "adb reverse tcp:PORT tcp:PORT" sur chaque telephone. */
function createUsbManager({ port, pairUri, interval = 3000, adbPath, adbArgs = [], hub = null }) {
  const adb = adbPath || findAdb();
  const exec = (args) => run(adb, args, 8000, adbArgs);
  // ecran sans application (screenrecord) ; hub = { canAddSession, addSession, pushFrame, removeSession }
  const mirror = adb && hub ? createAdbMirror({ adb, adbArgs, hub }) : null;
  const devices = new Map(); // serial -> { serial, model, state, reversed }
  let timer = null, busy = false;
  // un autre logiciel (AirDroid, Android Studio, scrcpy...) avec une autre version d'adb redemarre le
  // serveur adb en boucle et efface le tunnel : on le signale dans le dashboard
  let conflict = null, conflictAt = 0;

  async function poll() {
    if (!adb || busy) return;
    busy = true;
    try {
      const r = await exec(['devices', '-l']);
      if (/doesn't match this client|server version .* doesn't match/i.test(r.err + r.out)) { conflict = "Un autre logiciel utilise une autre version d'adb (AirDroid, Android Studio, scrcpy…) : ferme-le, il coupe le tunnel USB."; conflictAt = Date.now(); }
      else if (Date.now() - conflictAt > 60000) conflict = null;
      const seen = new Set();
      for (const line of r.out.split(/\r?\n/).slice(1)) {
        const m = line.trim().match(/^(\S+)\s+(device|unauthorized|offline|no permissions)\b(.*)$/);
        if (!m) continue;
        const [, serial, state, rest] = m;
        if (/^[\d.]+:\d+$/.test(serial) || serial.includes('._adb-tls-')) continue; // adb Wi-Fi : pas de l'USB
        seen.add(serial);
        const model = (rest.match(/model:(\S+)/) || [])[1]?.replace(/_/g, ' ') || serial;
        const d = devices.get(serial) || { serial, model, state, reversed: false };
        d.model = model;
        if (d.state !== state) { d.state = state; d.reversed = false; }
        devices.set(serial, d);
        if (state === 'device' && d.reversed) {
          // le tunnel disparait si le serveur adb a redemarre : on verifie et on le recree
          const ls = await exec(['-s', serial, 'reverse', '--list']);
          if (ls.ok && !ls.out.includes(`tcp:${port}`)) d.reversed = false;
        }
        if (state === 'device' && !d.reversed) {
          const rv = await exec(['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`]);
          d.reversed = rv.ok;
        }
      }
      for (const s of [...devices.keys()]) if (!seen.has(s)) devices.delete(s);
    } finally { busy = false; }
  }

  return {
    available: !!adb,
    adbPath: adb,
    start() { if (adb && !timer) { poll(); timer = setInterval(poll, interval); } },
    stop() { clearInterval(timer); timer = null; mirror?.close(); },
    poll,
    /** affiche (on) ou arrete l'ecran d'un telephone sans application */
    async mirror(serial, on) {
      const d = devices.get(serial);
      if (!mirror || !d) return { ok: false, error: 'Téléphone non disponible' };
      if (!on) return mirror.stop(serial);
      if (d.state !== 'device') return { ok: false, error: 'Accepte « Autoriser le débogage USB » sur le téléphone' };
      return mirror.start(serial, d.model);
    },
    get conflict() { return conflict; },
    list: () => [...devices.values()].map(({ serial, model, state, reversed }) => ({ serial, model, state, reversed,
      mirroring: !!mirror?.active(serial), mirrorError: mirror?.error(serial) || null })),
    /** Ouvre CastApp sur le telephone, deja appaire via le tunnel USB. */
    async launch(serial) {
      const d = devices.get(serial);
      if (!adb || !d || d.state !== 'device') return { ok: false, error: 'Telephone non disponible' };
      if (!d.reversed) {
        const rv = await exec(['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`]);
        d.reversed = rv.ok;
        if (!rv.ok) return { ok: false, error: 'Tunnel USB impossible : ' + rv.err.trim() };
      }
      // l'URI est passee entre apostrophes au shell du telephone (elle contient des '&')
      const r = await exec(['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW',
        '-d', `'${pairUri([{ ip: '127.0.0.1', transport: 'usb' }])}'`, 'app.castapp']);
      if (!r.ok || /Error|does not exist/i.test(r.out + r.err)) {
        return { ok: false, error: /does not exist|unable to resolve/i.test(r.out + r.err)
          ? 'CastApp n\'est pas installee sur ce telephone' : (r.err || r.out).trim().slice(0, 200) };
      }
      return { ok: true };
    },
  };
}

module.exports = { createUsbManager, findAdb };
