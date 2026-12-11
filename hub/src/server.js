'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { FLAG_CONFIG, FLAG_KEY, FLAG_AUDIO, sanitizeAudioConfig } = require('./protocol');
const { loadOrCreateCert } = require('./cert');
const { PROFILES, links, transportForLocalAddress } = require('./links');
const { createUsbManager, findAdb } = require('./adb');
const { createAirPlay } = require('./airplay');
const { createDiagnostics } = require('./diagnose');
const { DISCOVERY_PORT, createDiscoveryResponder, verifyCode } = require('./discovery');
const { createRelays } = require('./relay');

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const MAX_SESSIONS = 16;
const MAX_FAILS_PER_IP = 5;
const LOCK_MS = 60_000;
const MAX_FAILS_GLOBAL = 15;

// Adresses candidates (Wi-Fi/LAN, partage de connexion USB, PAN Bluetooth), hors adaptateurs virtuels
const lanAddresses = () => links().map((l) => l.ip);

async function createHub(opts = {}) {
  const port = opts.port ?? 8765;           // TLS, ecoute sur le reseau : telephones (/ingest)
  const dashboardPort = opts.dashboardPort ?? 8766;   // HTTP, loopback uniquement : dashboard (/view)
  const pin = opts.pin ?? String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const approve = opts.approve || (async () => true); // hook : accepter un nouvel appareil ?
  const dataDir = opts.dataDir || path.join(os.homedir(), '.castapp');
  const tls = await loadOrCreateCert(dataDir);

  let nextId = 1;
  const sessions = new Map();
  const viewers = new Set();
  let programId = null; // "ecran principal" : la source affichee dans la fenetre principale
  const fails = new Map(); // ip -> {n, until}
  let globalFails = 0, globalUntil = 0;
  // PC trouves par la recherche reseau : pas de PIN, mais autorisation obligatoire sur ce PC.
  // Anti-spam : une seule demande en attente par adresse, 3 au total, 1 min de blocage apres un refus.
  const pinlessPending = new Set();
  const pinlessDenied = new Map(); // ip -> until

  // t = liaison de chaque adresse (w = Wi-Fi/LAN, u = USB, b = Bluetooth) : le telephone n'essaie que celle choisie
  const LINK_CODE = { wifi: 'w', usb: 'u', bluetooth: 'b' };
  const pairUri = (ls) => `castapp://pair?h=${ls.map((l) => l.ip).join(',')}&t=${ls.map((l) => LINK_CODE[l.transport]).join(',')}&p=${port}&fp=${tls.fingerprint}&pin=${pin}`;
  const usb = opts.usb ? createUsbManager({
    port, pairUri, ...(typeof opts.usb === 'object' ? opts.usb : {}),
    hub: { canAddSession: () => canAddSession(), addSession: (...a) => addSession(...a), pushFrame: (...a) => pushFrame(...a), removeSession: (s) => removeSession(s) },
  }) : null;

  const publicInfo = (s) => ({ id: s.id, name: s.name, platform: s.platform, transport: s.transport, width: s.width, height: s.height, rotation: s.rotation || 0, relay: relays.info(s.id) });
  const sendViewers = (msg) => { const t = JSON.stringify(msg); for (const v of viewers) if (v.readyState === 1) v.send(t); };
  const pack = (id, flags, data) => {
    const b = Buffer.allocUnsafe(5 + data.length);
    b.writeUInt32BE(id, 0); b[4] = flags; data.copy(b, 5);
    return b;
  };
  const sendBin = (v, id, flags, data) => { if (v.readyState === 1) v.send(pack(id, flags, data), { binary: true }); };

  const isLocked = (ip) => Date.now() < globalUntil || Date.now() < (fails.get(ip)?.until || 0);
  const recordFail = (ip) => {
    const f = fails.get(ip) || { n: 0, until: 0 };
    f.n++; if (f.n >= MAX_FAILS_PER_IP) { f.until = Date.now() + LOCK_MS; f.n = 0; }
    fails.set(ip, f);
    if (++globalFails >= MAX_FAILS_GLOBAL) { globalUntil = Date.now() + 5 * LOCK_MS; globalFails = 0; }
  };

  // ---- serveur TLS : uniquement /ingest
  const ingestServer = https.createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, (req, res) => { res.writeHead(404); res.end(); });
  // ---- serveur HTTP loopback : dashboard + /view
  const allowedHosts = new Set();
  const viewServer = http.createServer(async (req, res) => {
    if (!allowedHosts.has(req.headers.host)) { res.writeHead(403); return res.end(); } // anti DNS-rebinding
    const url = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/api/info') {
      const ls = links();
      const ips = ls.map((l) => l.ip);
      const qrText = pairUri(ls);
      const qr = await QRCode.toDataURL(qrText, { margin: 1, width: 240 });
      return json(200, {
        pin, port, ips, links: ls, qr, qrText, fingerprint: tls.fingerprint, hostname: os.hostname(),
        usb: { available: !!usb?.available, devices: usb ? usb.list() : [], conflict: usb?.conflict || null },
        airplay: airplay.status(),
        discovery: { enabled: discoveryEnabled, active: discoveryActive, code: verifyCode(tls.fingerprint) },
      });
    }
    // actions : POST + Origin du dashboard obligatoires (une page web tierce ne peut pas les declencher)
    const actionOk = () => req.method === 'POST' && allowedHosts.has((req.headers.origin || '').replace(/^https?:\/\//, ''));
    if (url.pathname === '/api/airplay') {
      if (!actionOk()) return json(403, { ok: false });
      const ok = await airplay.setEnabled(url.searchParams.get('on') === '1');
      saveSettings({ airplay: airplay.enabled });
      return json(ok ? 200 : 503, { ok, airplay: airplay.status() });
    }
    // "Verifier ce PC" : diagnostic (lecture seule) et reparations declenchees par un clic sur le dashboard
    if (url.pathname === '/api/diagnose') return json(200, await diagnostics.run());
    if (url.pathname === '/api/fix') {
      if (!actionOk()) return json(403, { ok: false });
      return json(200, await diagnostics.fix(url.searchParams.get('id') || ''));
    }
    if (url.pathname === '/api/discovery') {
      if (!actionOk()) return json(403, { ok: false });
      discoveryEnabled = url.searchParams.get('on') === '1';
      saveSettings({ discovery: discoveryEnabled });
      return json(200, { ok: true, discovery: { enabled: discoveryEnabled, active: discoveryActive, code: verifyCode(tls.fingerprint) } });
    }
    // relais vers une tele CastApp TV : recherche (lecture seule) puis envoi / arret (POST depuis le dashboard)
    if (url.pathname === '/api/relay/tvs') return json(200, { tvs: await relays.findTvs() });
    if (url.pathname === '/api/relay/start') {
      if (!actionOk()) return json(403, { ok: false });
      return json(200, relays.start(Number(url.searchParams.get('id')), url.searchParams.get('fp') || ''));
    }
    if (url.pathname === '/api/relay/stop') {
      if (!actionOk()) return json(403, { ok: false });
      return json(200, { ok: relays.stop(Number(url.searchParams.get('id'))) });
    }
    if (url.pathname === '/api/usb/mirror') { // ecran Android sans application
      if (!actionOk()) return json(403, { ok: false });
      if (!usb?.available) return json(503, { ok: false, error: 'adb introuvable' });
      return json(200, await usb.mirror(url.searchParams.get('serial') || '', url.searchParams.get('on') !== '0'));
    }
    if (url.pathname === '/api/usb/launch') {
      if (!actionOk()) return json(403, { ok: false });
      if (!usb?.available) return json(503, { ok: false, error: 'adb introuvable' });
      const serial = url.searchParams.get('serial') || '';
      return json(200, await usb.launch(serial));
    }
    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.normalize(path.join(PUBLIC, file));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end('404'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });

  const wssIngest = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const wssView = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  ingestServer.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ingest') return socket.destroy();
    wssIngest.handleUpgrade(req, socket, head, (ws) => onIngest(ws, req.socket.remoteAddress, transportForLocalAddress(req.socket.localAddress)));
  });
  viewServer.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    const originOk = !origin || allowedHosts.has(origin.replace(/^https?:\/\//, '')) || origin.startsWith('file://') || origin === 'null';
    if (new URL(req.url, 'http://x').pathname !== '/view' || !allowedHosts.has(req.headers.host) || !originOk) return socket.destroy();
    wssView.handleUpgrade(req, socket, head, (ws) => onViewer(ws));
  });

  // ---- sessions generiques (WSS /ingest ou AirPlay) : meme tuile, meme diffusion aux dashboards
  const canAddSession = () => sessions.size < MAX_SESSIONS;
  // replay(send) : la source rejoue elle-meme ses images en cache (AirPlay : IDR + images P depuis)
  function addSession(info, { requestKeyframe = () => false, kick = () => {}, replay = null } = {}) {
    const session = { id: nextId++, ...info, rotation: info.rotation || 0, config: null, key: null, requestKeyframe, kick, replay };
    sessions.set(session.id, session);
    sendViewers({ type: 'add', session: publicInfo(session) });
    if (programId === null) setProgram(session.id); // 1re source = ecran principal par defaut
    return session;
  }
  function pushFrame(session, flags, payload) {
    if (flags & FLAG_CONFIG) session.config = Buffer.from(payload);
    if (flags & FLAG_KEY) session.key = Buffer.from(payload);
    relays.video(session, flags, payload);
    const out = pack(session.id, flags, payload);
    for (const v of viewers) if (v.readyState === 1 && v.bufferedAmount < 4 * 1024 * 1024) v.send(out, { binary: true });
  }
  // audio : jamais stocke dans config/key ni dans le cache d'images (sinon envoye au decodeur video)
  function setAudio(session, config) {
    session.audio = config;
    relays.audioConfig(session, config);
    sendViewers({ type: 'audio', id: session.id, config });
  }
  function pushAudio(session, payload) {
    if (!session.audio || !payload.length) return;
    relays.audio(session, payload);
    const out = pack(session.id, FLAG_AUDIO, payload);
    for (const v of viewers) if (v.readyState === 1 && v.bufferedAmount < 4 * 1024 * 1024) v.send(out, { binary: true });
  }
  function updateSession(session) { relays.resize(session); sendViewers({ type: 'update', session: publicInfo(session) }); }
  function removeSession(session) {
    if (sessions.get(session.id) !== session) return;
    relays.drop(session);
    sessions.delete(session.id); sendViewers({ type: 'remove', id: session.id });
    if (programId === session.id) setProgram(sessions.keys().next().value ?? null);
  }
  function setProgram(id) {
    if (id !== null && !sessions.has(id)) return;
    programId = id;
    sendViewers({ type: 'program', id });
  }

  // ---- recopie AirPlay (UxPlay -> RTP local -> tuile), activable depuis le dashboard
  const relays = createRelays({
    getSession: (id) => sessions.get(id),
    onChange: (id) => { const s = sessions.get(id); if (s) sendViewers({ type: 'update', session: publicInfo(s) }); },
    discoveryPort: opts.discovery?.tvPort ?? DISCOVERY_PORT, selfFingerprint: tls.fingerprint,
    extraTargets: opts.relayTargets || [],
  });
  const settingsFile = path.join(dataDir, 'settings.json');
  const loadSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return {}; } };
  const saveSettings = (patch) => { try { fs.writeFileSync(settingsFile, JSON.stringify({ ...loadSettings(), ...patch })); } catch { /* ignore */ } };
  const airplay = createAirPlay({ approve, canAddSession, addSession, pushFrame, removeSession, setAudio, pushAudio }, { dataDir, ...(opts.airplay || {}) });

  const diagnostics = opts.diagnostics || createDiagnostics({
    port: () => tlsPort,
    // pare-feu : seulement pour l'application installee (CastApp.exe), pas pour node en developpement
    hubExe: () => (/castapp\.exe$/i.test(process.execPath) ? process.execPath : null),
    uxplay: () => airplay.bin,
    adb: () => findAdb(),
  });

  function onViewer(ws) {
    viewers.add(ws);
    ws.on('close', () => viewers.delete(ws));
    ws.on('error', () => {});
    ws.send(JSON.stringify({ type: 'sessions', list: [...sessions.values()].map(publicInfo) }));
    ws.send(JSON.stringify({ type: 'program', id: programId }));
    for (const s of sessions.values()) { // late-join
      if (s.audio) ws.send(JSON.stringify({ type: 'audio', id: s.id, config: s.audio }));
      if (s.replay) { s.replay((flags, data) => sendBin(ws, s.id, flags, data)); continue; }
      if (s.config) sendBin(ws, s.id, FLAG_CONFIG, s.config);
      if (s.key) sendBin(ws, s.id, FLAG_KEY, s.key);
      s.requestKeyframe();
    }
    ws.on('message', (m, isBin) => {
      if (isBin) return;
      try {
        const msg = JSON.parse(m.toString());
        if (msg.type === 'program') return setProgram(msg.id === null ? null : Number(msg.id));
        const s = sessions.get(msg.id);
        if (!s) return;
        if (msg.type === 'need-keyframe') {
          // AirPlay : impossible de demander une image cle a l'iPhone -> on rejoue les images en cache
          if (s.replay) s.replay((flags, data) => sendBin(ws, s.id, flags, data));
          else if (!s.requestKeyframe()) { if (s.config) sendBin(ws, s.id, FLAG_CONFIG, s.config); if (s.key) sendBin(ws, s.id, FLAG_KEY, s.key); }
        } else if (msg.type === 'kick') s.kick();
      } catch { /* ignore */ }
    });
  }

  function onIngest(ws, ip, transport) {
    let session = null, helloing = false;
    const helloTimer = setTimeout(() => { if (!session) ws.close(4001, 'hello timeout'); }, 30000);
    ws.on('error', () => {});
    ws.on('message', async (data, isBin) => {
      if (!session) {
        if (helloing) return;
        if (isBin) return ws.close(4002, 'hello expected');
        let h;
        try { h = JSON.parse(data.toString()); } catch { return ws.close(4002, 'bad hello'); }
        if (h.type !== 'hello') return ws.close(4002, 'hello expected');
        if (isLocked(ip)) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Trop d\'essais, patiente 1 min' })); return ws.close(4005, 'locked'); }
        // PC ou telephone qui a trouve ce PC par la recherche reseau : sans PIN (comparaison du code +
        // autorisation obligatoire sur ce PC), seulement si la recherche est active
        const pinless = ['pc', 'android', 'ios'].includes(h.platform) && !h.pin && discoveryEnabled;
        if (pinless) {
          if (Date.now() < (pinlessDenied.get(ip) || 0)) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Refusé récemment, patiente 1 min' })); return ws.close(4006, 'denied'); }
          if (pinlessPending.has(ip) || pinlessPending.size >= 3) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Demande déjà en attente sur le PC principal' })); return ws.close(4007, 'pending'); }
        }
        const given = crypto.createHash('sha256').update(String(h.pin ?? '')).digest();
        const want = crypto.createHash('sha256').update(pin).digest();
        if (!pinless && !crypto.timingSafeEqual(given, want)) {
          recordFail(ip);
          ws.send(JSON.stringify({ type: 'rejected', reason: 'PIN invalide' }));
          return ws.close(4003, 'bad pin');
        }
        if (!canAddSession()) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Trop d\'ecrans' })); return ws.close(4004, 'full'); }
        const info = {
          name: String(h.name || 'Appareil').slice(0, 40),
          platform: ['android', 'ios', 'pc'].includes(h.platform) ? h.platform : 'other',
          width: Number(h.width) || 0, height: Number(h.height) || 0, ip, transport,
          ...(pinless ? { pinless: true, code: verifyCode(tls.fingerprint) } : {}),
        };
        helloing = true;
        let ok = false;
        if (pinless) pinlessPending.add(ip);
        try { ok = await approve(info); } catch { ok = false; }
        if (pinless) { pinlessPending.delete(ip); if (!ok) pinlessDenied.set(ip, Date.now() + LOCK_MS); }
        if (!ok) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Refuse sur l\'ordinateur' })); return ws.close(4006, 'denied'); }
        if (ws.readyState !== 1) return;
        clearTimeout(helloTimer);
        if (!canAddSession()) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Trop d\'ecrans' })); return ws.close(4004, 'full'); }
        session = addSession(info, {
          requestKeyframe: () => { if (ws.readyState === 1) ws.send('{"type":"keyframe"}'); return true; },
          kick: () => ws.close(4000, 'kicked'),
        });
        // profil video adapte a la liaison (Bluetooth = petit debit)
        // un PC partage un ecran paysage plus grand : 1920 px hors Bluetooth
        const profile = info.platform === 'pc' && transport !== 'bluetooth' ? { maxSize: 1920, bitrate: 6_000_000, fps: 30 } : PROFILES[transport];
        ws.send(JSON.stringify({ type: 'accepted', id: session.id, transport, profile }));
        return;
      }
      if (!isBin) {
        try {
          const m = JSON.parse(data.toString());
          if (m.type === 'audio-config') {
            const cfg = sanitizeAudioConfig(m);
            if (cfg) setAudio(session, cfg);
            return;
          }
          if (m.type === 'resize') { session.width = Number(m.width) || session.width; session.height = Number(m.height) || session.height; }
          else if (m.type === 'rotation') session.rotation = [0, 90, 180, 270].includes(m.degrees) ? m.degrees : 0;
          else return;
          updateSession(session);
        } catch { /* ignore */ }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      if (buf.length < 2) return;
      if (buf[0] & FLAG_AUDIO) return pushAudio(session, buf.subarray(1)); // audio : route a part, jamais vers la video
      pushFrame(session, buf[0], buf.subarray(1));
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (session) removeSession(session);
    });
  }

  // ---- recherche des PC sur le reseau (UDP) : on repond avec nom + port + empreinte
  let discoveryEnabled = opts.discovery?.enabled ?? (loadSettings().discovery !== false);
  let discoveryActive = false, tlsPort = port;
  const discovery = createDiscoveryResponder({
    port: opts.discovery?.port ?? DISCOVERY_PORT,
    info: () => (discoveryEnabled ? { name: os.hostname(), port: tlsPort, fp: tls.fingerprint } : null),
  });

  const listen = (srv, p, host) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(p, host, () => resolve(srv.address().port)); });
  return {
    async resetLockouts() { fails.clear(); globalFails = 0; globalUntil = 0; },
    pin, sessions, fingerprint: tls.fingerprint, dashboardUrl: null, lanAddresses, port,
    get programId() { return programId; },
    async listen() {
      const p = await listen(ingestServer, port, '0.0.0.0');
      const vp = await listen(viewServer, dashboardPort, '127.0.0.1');
      for (const h of ['127.0.0.1', 'localhost']) allowedHosts.add(`${h}:${vp}`);
      this.dashboardUrl = `http://127.0.0.1:${vp}/`; this.port = p; tlsPort = p;
      discoveryActive = await discovery.start(); // port UDP deja pris : recherche indisponible, le reste marche
      usb?.start();
      const want = opts.airplay?.enabled ?? loadSettings().airplay;
      if (want) await airplay.setEnabled(true);
      return { port: p, dashboardPort: vp };
    },
    usb, airplay,
    close: () => new Promise((resolve) => {
      usb?.stop();
      relays.closeAll();
      airplay.close();
      discovery.stop();
      for (const c of [...wssIngest.clients, ...wssView.clients]) c.terminate();
      ingestServer.close(); viewServer.close(() => resolve());
      ingestServer.closeAllConnections?.(); viewServer.closeAllConnections?.();
    }),
  };
}

module.exports = { createHub, lanAddresses };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  createHub({ port: Number(get('--port')) || 8765, dashboardPort: Number(get('--dashboard-port')) || 8766, pin: get('--pin'), usb: !args.includes('--no-usb') }).then(async (hub) => {
    const { port, dashboardPort } = await hub.listen();
    console.log(`CastApp hub pret.  Dashboard : http://127.0.0.1:${dashboardPort}`);
    console.log(`PIN : ${hub.pin}   Empreinte TLS : ${hub.fingerprint}`);
    for (const l of links()) console.log(`  Adresse pour les telephones : ${l.ip}:${port}  (${l.transport}, ${l.iface})`);
    console.log(hub.usb?.available ? `  USB (ADB) : ${hub.usb.adbPath}` : '  USB (ADB) : adb introuvable');
    const a = hub.airplay.status();
    console.log(a.available ? `  AirPlay : UxPlay ${a.version}${a.enabled ? ` actif, PIN ${a.pin}` : ' (desactive, bouton dans le dashboard)'}` : `  AirPlay : ${a.error}`);
    // Ctrl+C / arret : fermer proprement (arrete aussi les instances UxPlay)
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => { hub.close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
  });
}
