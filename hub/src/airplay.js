'use strict';
// Recopie AirPlay (iPhone sans app) : une instance UxPlay par "slot" (CastApp-1, CastApp-2, ...).
// UxPlay dechiffre le flux de "Recopie de l'ecran" et, avec -vrtp, le renvoie en RTP H.264
// (rtph264pay ... ! udpsink 127.0.0.1:<port>) au lieu de l'afficher. Ici on recoit ce RTP sur
// la boucle locale, on reconstitue les images H.264 (RFC 6184) et on les pousse dans une tuile.
//
// Options UxPlay verifiees dans le source (uxplay.cpp v1.74) :
//   -n nom  -nh  -m mac (Device ID, "use for concurrent UxPlays")  -p n (TCP+UDP n,n+1,n+2)
//   -pin xxxx (4 chiffres)  -reg fichier  -key fichier  -a (pas d'audio)
//   -vrtp pl : le pipeline devient "... h264parse ! rtph264pay <pl>"   (UxPlay >= 1.73)
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { FLAG_CONFIG, FLAG_KEY } = require('./protocol');

const SC = Buffer.from([0, 0, 0, 1]);

/** Charge utile d'un paquet RTP (en-tete, CSRC, extension et bourrage retires) ; null si invalide */
function rtpPayload(pkt) {
  if (pkt.length < 12 || (pkt[0] >> 6) !== 2) return null;
  let off = 12 + (pkt[0] & 0x0f) * 4;
  if (pkt[0] & 0x10) { if (pkt.length < off + 4) return null; off += 4 + pkt.readUInt16BE(off + 2) * 4; }
  let end = pkt.length;
  if (pkt[0] & 0x20) end -= pkt[end - 1];
  return off < end ? pkt.subarray(off, end) : null;
}
const annexB = (nals) => Buffer.concat(nals.flatMap((n) => [SC, n]));

/**
 * Depaquetiseur RTP H.264 (RFC 6184 : NAL simple, STAP-A, FU-A).
 * onAU({ config: Buffer|null, frame: Buffer|null, key: bool, ssrc })
 *  - config = SPS+PPS (Annex-B), frame = reste de l'image (sans AUD), key = contient un IDR.
 *  - une image se termine sur le bit "marker" (ou au changement de timestamp).
 *  - perte de paquet : on jette tout jusqu'au prochain IDR (sinon image corrompue).
 */
class H264Depacketizer {
  constructor(onAU) {
    this.onAU = onAU;
    this.reset();
  }

  reset() {
    this.nals = []; this.fu = null; this.ts = null; this.seq = null; this.ssrc = null;
    this.broken = false; this.waitKey = true;
  }

  push(pkt) {
    if (pkt.length < 13 || (pkt[0] >> 6) !== 2) return;
    const cc = pkt[0] & 0x0f;
    const ext = pkt[0] & 0x10;
    const marker = !!(pkt[1] & 0x80);
    const seq = pkt.readUInt16BE(2);
    const ts = pkt.readUInt32BE(4);
    const ssrc = pkt.readUInt32BE(8);
    let off = 12 + cc * 4;
    if (ext) { if (pkt.length < off + 4) return; off += 4 + pkt.readUInt16BE(off + 2) * 4; }
    let end = pkt.length;
    if (pkt[0] & 0x20) end -= pkt[end - 1]; // padding
    if (off >= end) return;

    if (this.ssrc !== null && ssrc !== this.ssrc) { this.reset(); }
    this.ssrc = ssrc;
    if (this.seq !== null && seq !== ((this.seq + 1) & 0xffff)) {
      // paquet perdu (ou desordonne) : image courante inutilisable, on attend un IDR
      this.broken = true; this.waitKey = true; this.fu = null;
    }
    this.seq = seq;
    if (this.ts !== null && ts !== this.ts && (this.nals.length || this.fu)) this.flush();
    this.ts = ts;

    const p = pkt.subarray(off, end);
    const type = p[0] & 0x1f;
    if (type >= 1 && type <= 23) this.nals.push(Buffer.from(p));
    else if (type === 24) { // STAP-A
      let i = 1;
      while (i + 2 <= p.length) {
        const n = p.readUInt16BE(i); i += 2;
        if (!n || i + n > p.length) break;
        this.nals.push(Buffer.from(p.subarray(i, i + n))); i += n;
      }
    } else if (type === 28 && p.length > 2) { // FU-A
      const start = p[1] & 0x80, stop = p[1] & 0x40;
      if (start) this.fu = [Buffer.from([(p[0] & 0xe0) | (p[1] & 0x1f)]), Buffer.from(p.subarray(2))];
      else if (this.fu) this.fu.push(Buffer.from(p.subarray(2)));
      if (stop && this.fu) { this.nals.push(Buffer.concat(this.fu)); this.fu = null; }
    }
    if (marker) this.flush();
  }

  flush() {
    const nals = this.nals; this.nals = []; this.fu = null;
    const broken = this.broken; this.broken = false;
    if (!nals.length) return;
    const cfg = nals.filter((n) => [7, 8].includes(n[0] & 0x1f));
    const rest = nals.filter((n) => ![7, 8, 9].includes(n[0] & 0x1f));
    const key = rest.some((n) => (n[0] & 0x1f) === 5);
    if (broken && !key) { this.waitKey = true; }
    if (key && !broken) this.waitKey = false;
    const frameOk = rest.length && !this.waitKey && !(broken && !key);
    if (!cfg.length && !frameOk) return;
    this.onAU({ config: cfg.length ? annexB(cfg) : null, frame: frameOk ? annexB(rest) : null, key, ssrc: this.ssrc });
  }
}

/** Cherche uxplay.exe : CASTAPP_UXPLAY, a cote de l'app (resources/uxplay), MSYS2, puis PATH. */
function findUxPlay() {
  const exe = process.platform === 'win32' ? 'uxplay.exe' : 'uxplay';
  const cands = [process.env.CASTAPP_UXPLAY,
    process.resourcesPath && path.join(process.resourcesPath, 'uxplay', exe), // embarque dans l'installeur
    path.join(__dirname, '..', 'build', 'uxplay', exe), // dev : apres "node tools/bundle-uxplay.js"
    process.platform === 'win32' && 'C:\\msys64\\ucrt64\\bin\\uxplay.exe',
    process.platform === 'win32' && 'C:\\msys64\\mingw64\\bin\\uxplay.exe'].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['uxplay'], { encoding: 'utf8', windowsHide: true });
  const first = r.status === 0 && r.stdout.split(/\r?\n/).find(Boolean);
  return first || null;
}

/**
 * UxPlay embarque (dossier avec lib/gstreamer-1.0 a cote de l'exe) : GStreamer ne doit charger QUE ses plugins,
 * avec ses DLL (meme dossier), sans processus gst-plugin-scanner separe. Sinon (MSYS2) : environnement inchange.
 */
function gstEnv(bin, dataDir) {
  const dir = bin ? path.dirname(bin) : '';
  const plugins = path.join(dir, 'lib', 'gstreamer-1.0');
  if (!dir || !fs.existsSync(plugins)) return process.env;
  return {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH || ''}`,
    GST_PLUGIN_SYSTEM_PATH_1_0: plugins,
    GST_PLUGIN_PATH_1_0: plugins,
    GST_PLUGIN_SCANNER_1_0: '',
    GST_REGISTRY_FORK: 'no',
    ...(dataDir ? { GST_REGISTRY_1_0: path.join(dataDir, 'airplay', 'gst-registry.bin') } : {}),
  };
}

function uxplayVersion(bin, pre = []) {
  const r = spawnSync(bin, [...pre, '-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: gstEnv(bin) });
  const m = /UxPlay version ([\d.]+)/i.exec(`${r.stdout || ''}${r.stderr || ''}`);
  return m ? m[1] : null;
}
const GOP_MAX_BYTES = 64 * 1024 * 1024;
const newGop = () => ({ cfg: null, frames: [], bytes: 0, overflow: false });
const versionOk = (v) => { if (!v) return false; const [a, b] = v.split('.').map(Number); return a > 1 || (a === 1 && b >= 73); };

/**
 * Connexions TCP etablies par processus (Windows : Get-NetTCPConnection, etat non traduit).
 * Sert a detecter la fin de la recopie : sous Windows, UxPlay ne vide son stdout immediatement
 * que SANS -d (setbuf(stdout, NULL) si !debug_log), donc pas de "Open connections: 0" fiable.
 */
function tcpEstablishedByPid(pids) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' || !pids.length) return resolve(null);
    // (Get-NetTCPConnection -OwningProcess sort en erreur s'il n'y a AUCUNE connexion : on filtre apres coup,
    //  et -InputObject @(...) donne "[]" quand la liste est vide)
    const ids = pids.map(Number).join(',');
    const cmd = `ConvertTo-Json -Compress -InputObject @(Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Where-Object { @(${ids}) -contains $_.OwningProcess } | Select-Object OwningProcess,LocalPort)`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 8000 }, (err, out) => {
      try {
        const list = [].concat(JSON.parse(out) || []);
        resolve(list.map((c) => ({ pid: c.OwningProcess, port: c.LocalPort })));
      } catch { resolve(null); } // reponse illisible : on ne sait pas
    });
  });
}

/**
 * Gestionnaire AirPlay attache au hub.
 * hub = { approve, canAddSession, addSession, pushFrame, removeSession }
 * opts : slots (4), prefix ('CastApp'), basePort (7200), dataDir, idleMs, spawn (false = tests : pas d'UxPlay,
 *        seulement les ports UDP), bin (chemin uxplay), binArgs (arguments places avant ceux d'UxPlay : tests),
 *        pin (4 chiffres), pollMs (verification des connexions TCP)
 */
function createAirPlay(hub, opts = {}) {
  const count = Math.max(1, Math.min(16, opts.slots ?? (Number(process.env.CASTAPP_AIRPLAY_SLOTS) || 4)));
  const prefix = opts.prefix || 'CastApp';
  const basePort = opts.basePort ?? 7200;
  const dataDir = opts.dataDir || path.join(os.homedir(), '.castapp');
  const idleMs = opts.idleMs ?? 10 * 60_000; // filet de securite : l'iPhone n'envoie rien si l'ecran ne bouge pas
  const pollMs = opts.pollMs ?? 3000;
  const doSpawn = opts.spawn !== false;
  // son de l'iPhone joue par UxPlay sur la sortie audio du PC (CASTAPP_AIRPLAY_AUDIO=0 pour le couper)
  const audio = opts.audio ?? process.env.CASTAPP_AIRPLAY_AUDIO !== '0';
  const pin = opts.pin || String(crypto.randomInt(1, 10000)).padStart(4, '0');
  const bin = doSpawn ? (opts.bin !== undefined ? opts.bin : findUxPlay()) : null;
  const binArgs = opts.binArgs || [];
  const version = bin ? uxplayVersion(bin, binArgs) : null;
  const available = !doSpawn || (!!bin && versionOk(version));
  const log = opts.log || ((...a) => console.log('[airplay]', ...a));

  let enabled = false, pollTimer = null;
  // adresses IPv4 actives (hors boucle locale) : sert a detecter un changement de reseau
  const netSignature = () => Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address).sort().join(',');
  const slots = [];
  const tcpPorts = (slot) => { const p = basePort + (slot.k - 1) * 10; return [p, p + 1, p + 2]; };
  // jamais d'UxPlay orphelin (sinon au lancement suivant : ports pris -> plantage en boucle)
  process.once('exit', () => { for (const s of slots) try { s.proc?.kill(); } catch { /* ignore */ } });

  function makeSlot(k) {
    const slot = {
      k, name: `${prefix}-${k}`, port: 0, udp: null, proc: null, state: 'idle', session: null,
      blockedSsrc: null, gen: 0, client: null, gop: newGop(), idleTimer: null, restartTimer: null,
      lines: [], exits: [], failed: null, noConn: 0,
    };
    slot.depack = new H264Depacketizer((au) => onAU(slot, au));
    return slot;
  }

  function endSession(slot, why) {
    clearTimeout(slot.idleTimer);
    slot.gen++;
    if (slot.session) log(`${slot.name}: fin (${why})`);
    if (slot.session) hub.removeSession(slot.session);
    slot.session = null; slot.state = 'idle'; slot.gop = newGop(); slot.noConn = 0;
    slot.depack.reset();
  }

  // Coupe l'iPhone : on bloque ce flux (SSRC) et on relance UxPlay (nouvelle instance = nouveau SSRC).
  function drop(slot, why) {
    slot.blockedSsrc = slot.depack.ssrc;
    endSession(slot, why);
    if (slot.proc) { const p = slot.proc; p.expected = true; slot.proc = null; p.kill(); }
  }

  function armIdle(slot) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => endSession(slot, 'inactif'), idleMs);
  }

  // L'iPhone n'envoie qu'UNE image cle (IDR) au debut de la recopie, puis uniquement des images P :
  // pour qu'un decodeur qui demarre plus tard (apres "Autoriser", nouveau dashboard, erreur de decodage)
  // ait une image correcte, on garde TOUTES les images depuis le dernier IDR (plafond GOP_MAX_BYTES).
  function cacheAU(gop, au) {
    if (au.config) gop.cfg = au.config;
    if (!au.frame) return;
    if (au.key) { gop.frames = [{ flags: FLAG_KEY, data: au.frame }]; gop.bytes = au.frame.length; gop.overflow = false; return; }
    if (!gop.frames.length || gop.overflow) return;
    gop.frames.push({ flags: 0, data: au.frame }); gop.bytes += au.frame.length;
    if (gop.bytes > GOP_MAX_BYTES) { gop.overflow = true; gop.frames = []; gop.bytes = 0; log("cache d'images plein : un nouveau dashboard verra une image degradee jusqu'a la prochaine image cle"); }
  }
  function replayGop(gop, send) {
    if (gop.cfg) send(FLAG_CONFIG, gop.cfg);
    for (const f of gop.frames) send(f.flags, f.data);
  }

  async function onAU(slot, au) {
    if (au.ssrc === slot.blockedSsrc) return;
    armIdle(slot);
    cacheAU(slot.gop, au);
    if (slot.state === 'live') {
      if (au.config) hub.pushFrame(slot.session, FLAG_CONFIG, au.config);
      if (au.frame) hub.pushFrame(slot.session, au.key ? FLAG_KEY : 0, au.frame);
      return;
    }
    if (slot.state !== 'idle' || !slot.gop.cfg) return;
    slot.state = 'pending';
    const gen = slot.gen;
    const info = {
      name: (slot.client?.name || 'iPhone').slice(0, 40) + ` (${slot.name})`,
      platform: 'ios-airplay', transport: 'wifi', ip: slot.client?.model ? `AirPlay · ${slot.client.model}` : 'AirPlay',
      width: 0, height: 0,
    };
    let ok = hub.canAddSession();
    if (ok) { try { ok = await hub.approve(info); } catch { ok = false; } }
    if (gen !== slot.gen || slot.state !== 'pending') return; // l'iPhone a arrete entre-temps
    if (!ok || !hub.canAddSession()) { drop(slot, 'refuse'); return; }
    slot.state = 'live';
    slot.session = hub.addSession(info, {
      requestKeyframe: () => false, // impossible de demander un IDR a l'iPhone
      replay: (send) => replayGop(slot.gop, send), // dashboard ouvert en cours de route / erreur de decodage
      kick: () => drop(slot, 'deconnecte depuis le dashboard'),
    });
    log(`${slot.name}: ${info.name} affiche (tuile ${slot.session.id}, ${slot.gop.frames.length} images en attente)`);
    if (audio) hub.setAudio?.(slot.session, { codec: 'pcm-s16be', sampleRate: 44100, channels: 2 });
    // tout ce qui est arrive pendant la confirmation (IDR + images P suivantes), dans l'ordre
    replayGop(slot.gop, (flags, data) => hub.pushFrame(slot.session, flags, data));
  }

  // Lignes de log UxPlay (stdout, non bufferise sous Windows sans -d) : qui se connecte, et perte de connexion.
  function onLog(slot, line) {
    if (line.trim()) { slot.lines.push(line.slice(0, 300)); if (slot.lines.length > 20) slot.lines.shift(); }
    const req = /connection request from (.*) \((.*)\) with deviceID = (.*)$/.exec(line);
    if (req) { slot.client = { name: req[1].trim(), model: req[2].trim(), id: req[3].trim() }; return; }
    const oc = /Open connections: (\d+)/.exec(line); // seulement avec -d (non utilise par defaut)
    if ((oc && oc[1] === '0') || /lost connection with client/.test(line)) endSession(slot, 'iPhone deconnecte');
  }

  // Fin de recopie : plus aucune connexion TCP etablie sur les ports de l'instance (2 verifications de suite).
  async function pollConnections() {
    const watched = slots.filter((s) => s.proc && s.state !== 'idle');
    if (!watched.length) return;
    const conns = await tcpEstablishedByPid(watched.map((s) => s.proc.pid));
    if (!conns) return; // impossible de savoir : on garde le minuteur d'inactivite
    for (const s of watched) {
      if (!s.proc) continue;
      const ports = tcpPorts(s);
      const n = conns.filter((c) => c.pid === s.proc.pid && ports.includes(c.port)).length;
      s.noConn = n ? 0 : s.noConn + 1;
      if (s.noConn >= 2) endSession(s, 'iPhone deconnecte (plus de connexion)');
    }
  }

  function startProc(slot) {
    if (!enabled || !doSpawn || slot.proc || slot.failed) return;
    const keyDir = path.join(dataDir, 'airplay');
    fs.mkdirSync(keyDir, { recursive: true });
    const mac = `02:ca:57:00:00:${slot.k.toString(16).padStart(2, '0')}`;
    const args = ['-n', slot.name, '-nh', '-m', mac, '-p', String(tcpPorts(slot)[0]),
      '-pin', pin, '-reg', path.join(keyDir, `register-${slot.k}.txt`), '-key', path.join(keyDir, `key-${slot.k}.pem`),
      ...(audio ? ['-artp', `pt=96 ! udpsink host=127.0.0.1 port=${slot.audioPort}`] : ['-a']),
      '-vrtp', `config-interval=-1 ! udpsink host=127.0.0.1 port=${slot.port}`];
    const p = spawn(bin, [...binArgs, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: gstEnv(bin, dataDir) });
    slot.proc = p;
    let buf = '';
    const onData = (d) => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const l of lines) onLog(slot, l);
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('error', (e) => onLog(slot, `erreur : ${e.message}`));
    p.on('exit', (code) => {
      if (slot.proc === p) slot.proc = null;
      endSession(slot, `UxPlay arrete (${code})`);
      clearTimeout(slot.restartTimer);
      if (!enabled) return;
      // plantage en boucle (port pris, plugin GStreamer manquant, pare-feu...) : on arrete et on montre l'erreur
      if (!p.expected) {
        const now = Date.now();
        slot.exits = slot.exits.filter((t) => now - t < 20_000).concat(now);
        if (slot.exits.length >= 3) {
          slot.failed = slot.lines.slice(-6).join('\n') || `UxPlay s'arrete aussitot (code ${code})`;
          log(`${slot.name}: UxPlay s'arrete en boucle, abandon :\n${slot.failed}`);
          return;
        }
      }
      // relance (apres "Deconnecter", refus, ou plantage isole) tant que la recopie est activee
      slot.restartTimer = setTimeout(() => startProc(slot), p.expected ? 500 : 1500);
    });
    log(`${slot.name} lance (ports ${tcpPorts(slot)[0]}-${tcpPorts(slot)[2]}, RTP 127.0.0.1:${slot.port})`);
  }

  const bindLocal = async (sock) => {
    await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(0, '127.0.0.1', resolve); });
    try { sock.setRecvBufferSize(4 * 1024 * 1024); } catch { /* ignore */ }
    return sock.address().port;
  };
  async function openSlot(k) {
    const slot = makeSlot(k);
    const udp = dgram.createSocket('udp4');
    udp.on('message', (m, rinfo) => { if (rinfo.address === '127.0.0.1') slot.depack.push(m); }); // boucle locale uniquement
    udp.on('error', (e) => log(`${slot.name} UDP: ${e.message}`));
    slot.udp = udp; slot.port = await bindLocal(udp);
    // son : UxPlay -artp envoie du PCM S16BE 44,1 kHz stereo (rtpL16pay), apres le volume de l'iPhone
    const audioUdp = dgram.createSocket('udp4');
    audioUdp.on('message', (m, rinfo) => {
      if (rinfo.address !== '127.0.0.1' || slot.state !== 'live' || !slot.session) return;
      const pcm = rtpPayload(m);
      if (pcm && pcm.length >= 4) hub.pushAudio?.(slot.session, pcm);
    });
    audioUdp.on('error', (e) => log(`${slot.name} UDP audio: ${e.message}`));
    slot.audioUdp = audioUdp; slot.audioPort = await bindLocal(audioUdp);
    return slot;
  }

  return {
    pin, available, version, bin, slots,
    get enabled() { return enabled; },
    status() {
      return {
        available, enabled, version, pin, minVersion: '1.73',
        error: available ? null : (bin ? `UxPlay ${version || '?'} trop ancien ou illisible (1.73+ requis)` : 'UxPlay introuvable'),
        receivers: (enabled ? slots : []).map((s) => ({
          name: s.name, busy: s.state !== 'idle', running: !doSpawn || !!s.proc, error: s.failed,
        })),
      };
    },
    async setEnabled(on) {
      on = !!on;
      if (on && !available) return false;
      if (on === enabled) return true;
      enabled = on;
      if (on) {
        for (let k = 1; k <= count; k++) slots.push(await openSlot(k));
        slots.forEach(startProc);
        if (doSpawn) {
          let busy = false;
          let net = netSignature();
          pollTimer = setInterval(async () => {
            if (busy) return; busy = true;
            try {
              await pollConnections();
              // Le mDNS integre d'UxPlay 1.74 n'annonce que sur l'interface choisie au demarrage :
              // cable debranche / autre Wi-Fi => on relance les recepteurs libres pour qu'ils s'annoncent au bon endroit.
              const now = netSignature();
              if (now !== net) {
                net = now;
                log(`reseau change (${now || 'aucun'}) : relance des recepteurs libres`);
                for (const s of slots) if (s.proc && s.state === 'idle') { const p = s.proc; p.expected = true; s.proc = null; p.kill(); }
              }
            } finally { busy = false; }
          }, pollMs);
        }
      } else {
        clearInterval(pollTimer);
        for (const s of slots.splice(0)) {
          clearTimeout(s.restartTimer);
          endSession(s, 'recopie desactivee');
          if (s.proc) { const p = s.proc; p.expected = true; s.proc = null; p.kill(); }
          s.udp?.close(); s.audioUdp?.close();
        }
      }
      return true;
    },
    close() { return this.setEnabled(false); },
    _onLog: onLog, // tests
  };
}

module.exports = { createAirPlay, H264Depacketizer, findUxPlay, gstEnv, rtpPayload };
