'use strict';
// Ecran Android par USB SANS application : "adb exec-out screenrecord --output-format=h264 -" (outil integre
// a Android). Il faut seulement le debogage USB. Pas de son (l'application CastApp l'envoie).
// screenrecord s'arrete au bout de 3 minutes : on le relance. Ecran immobile = aucune image envoyee.
const { spawn, execFile } = require('child_process');
const { FLAG_CONFIG, FLAG_KEY } = require('./protocol');

const SC = Buffer.from([0, 0, 0, 1]);
const GOP_MAX_BYTES = 64 * 1024 * 1024;
const IDLE_MS = 60; // plus rien depuis ce delai : l'image en cours est complete

/** Decoupe un flux H.264 Annex-B continu (sans AUD) en images : onAU({config, frame, key}) */
function createAnnexBParser(onAU) {
  let buf = Buffer.alloc(0), cfg = [], slices = [], key = false;
  const emit = () => {
    if (cfg.length) { onAU({ config: Buffer.concat(cfg.flatMap((n) => [SC, n])), frame: null, key: false }); cfg = []; }
    if (slices.length) { onAU({ config: null, frame: Buffer.concat(slices.flatMap((n) => [SC, n])), key }); slices = []; key = false; }
  };
  const nal = (n) => {
    while (n.length && n[n.length - 1] === 0) n = n.subarray(0, n.length - 1); // zero de tete du start code suivant
    if (n.length < 2) return;
    const type = n[0] & 0x1f;
    if (type === 7 || type === 8) { if (slices.length) emit(); cfg.push(Buffer.from(n)); return; }
    if (type !== 1 && type !== 5) return; // SEI, AUD... : inutiles
    if ((n[1] & 0x80) && slices.length) emit(); // first_mb_in_slice = 0 : nouvelle image
    if (cfg.length) emit();
    slices.push(Buffer.from(n)); if (type === 5) key = true;
  };
  const startCode = (from) => buf.indexOf(Buffer.from([0, 0, 1]), from);
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let a = startCode(0);
      if (a < 0) return;
      for (;;) {
        const b = startCode(a + 3);
        if (b < 0) break;
        nal(buf.subarray(a + 3, b));
        a = b;
      }
      buf = buf.subarray(a);
    },
    /** plus de donnees pour l'instant : la derniere unite est complete */
    flush() { const a = startCode(0); if (a >= 0) nal(buf.subarray(a + 3)); buf = Buffer.alloc(0); emit(); },
  };
}

/** taille d'encodage : grand cote <= max, multiples de 8 */
function fitSize(w, h, max = 1920) {
  const s = Math.min(1, max / Math.max(w, h));
  return { width: Math.floor((w * s) / 8) * 8, height: Math.floor((h * s) / 8) * 8 };
}

function createAdbMirror({ adb, adbArgs = [], hub, log = (...a) => console.log('[usb]', ...a) }) {
  const mirrors = new Map(); // serial -> etat
  const errors = new Map();
  const sh = (serial, args) => new Promise((resolve) => execFile(adb, [...adbArgs, '-s', serial, ...args], { windowsHide: true, timeout: 8000 },
    (err, out) => resolve(err ? '' : String(out))));

  function end(m, why) {
    if (mirrors.get(m.serial) !== m) return;
    mirrors.delete(m.serial);
    clearTimeout(m.idle); clearTimeout(m.retry);
    const p = m.proc; m.proc = null; p?.kill();
    if (m.session) hub.removeSession(m.session);
    log(`${m.name}: fin (${why})`);
  }

  function onAU(m, au) {
    if (au.config) m.gop.cfg = au.config;
    if (au.frame) {
      if (au.key) { m.gop.frames = [{ flags: FLAG_KEY, data: au.frame }]; m.gop.bytes = au.frame.length; }
      else if (m.gop.frames.length) { m.gop.frames.push({ flags: 0, data: au.frame }); m.gop.bytes += au.frame.length; if (m.gop.bytes > GOP_MAX_BYTES) { m.gop.frames = []; m.gop.bytes = 0; } }
    }
    if (!m.session) {
      if (!au.frame || !m.gop.cfg || !hub.canAddSession()) return;
      m.session = hub.addSession({ name: m.name, platform: 'android-adb', transport: 'usb', width: m.size.width, height: m.size.height, ip: 'USB' }, {
        requestKeyframe: () => false,
        replay: (send) => { if (m.gop.cfg) send(FLAG_CONFIG, m.gop.cfg); for (const f of m.gop.frames) send(f.flags, f.data); },
        kick: () => end(m, 'deconnecte depuis le dashboard'),
      });
      hub.pushFrame(m.session, FLAG_CONFIG, m.gop.cfg);
      for (const f of m.gop.frames) hub.pushFrame(m.session, f.flags, f.data);
      return;
    }
    if (au.config) hub.pushFrame(m.session, FLAG_CONFIG, au.config);
    if (au.frame) hub.pushFrame(m.session, au.key ? FLAG_KEY : 0, au.frame);
  }

  function launch(m) {
    const parser = createAnnexBParser((au) => onAU(m, au));
    const p = spawn(adb, [...adbArgs, '-s', m.serial, 'exec-out', 'screenrecord', '--output-format=h264', '--bit-rate', '8000000',
      '--size', `${m.size.width}x${m.size.height}`, '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    m.proc = p;
    const started = Date.now();
    let bytes = 0, err = '';
    p.stdout.on('data', (d) => {
      bytes += d.length; parser.push(d);
      clearTimeout(m.idle); m.idle = setTimeout(() => parser.flush(), IDLE_MS);
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-300); });
    p.on('error', (e) => { err = e.message; });
    p.on('close', () => {
      if (m.proc !== p) return;
      m.proc = null; clearTimeout(m.idle); parser.flush();
      // arret normal (limite de 3 min) : on enchaine ; echec immediat : on essaie plus petit puis on abandonne
      const quick = !bytes || Date.now() - started < 1500;
      m.fails = quick ? m.fails + 1 : 0;
      if (m.fails === 1 && !bytes) m.size = fitSize(m.size.width, m.size.height, 1280);
      if (m.fails >= 3) { errors.set(m.serial, err.trim() || 'La capture s’arrête aussitôt (téléphone débranché ?)'); return end(m, errors.get(m.serial)); }
      m.retry = setTimeout(() => { if (mirrors.get(m.serial) === m) launch(m); }, quick ? 800 : 0);
    });
  }

  return {
    active: (serial) => mirrors.has(serial),
    error: (serial) => errors.get(serial) || null,
    async start(serial, name) {
      if (mirrors.has(serial)) return { ok: true };
      if (!hub.canAddSession()) return { ok: false, error: 'Trop d’écrans' };
      const m = { serial, name: String(name || serial).slice(0, 40), proc: null, session: null, fails: 0, gop: { cfg: null, frames: [], bytes: 0 }, idle: null, retry: null };
      mirrors.set(serial, m); errors.delete(serial);
      const out = await sh(serial, ['shell', 'wm', 'size']);
      const found = [...out.matchAll(/(Physical|Override) size: (\d+)x(\d+)/g)].pop();
      m.size = found ? fitSize(Number(found[2]), Number(found[3])) : { width: 720, height: 1280 };
      if (mirrors.get(serial) !== m) return { ok: false };
      launch(m);
      log(`${m.name}: capture ${m.size.width}x${m.size.height}`);
      return { ok: true };
    },
    stop(serial) { const m = mirrors.get(serial); if (m) end(m, 'arrete'); return { ok: true }; },
    close() { for (const m of [...mirrors.values()]) end(m, 'fermeture'); },
  };
}

module.exports = { createAdbMirror, createAnnexBParser, fitSize };
