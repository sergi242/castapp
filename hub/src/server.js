'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { FLAG_CONFIG, FLAG_KEY } = require('./protocol');
const { loadOrCreateCert } = require('./cert');
const { PROFILES, links, transportForLocalAddress } = require('./links');
const { createUsbManager } = require('./adb');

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
  const tls = await loadOrCreateCert(opts.dataDir || path.join(os.homedir(), '.castapp'));

  let nextId = 1;
  const sessions = new Map();
  const viewers = new Set();
  const fails = new Map(); // ip -> {n, until}
  let globalFails = 0, globalUntil = 0;

  // t = liaison de chaque adresse (w = Wi-Fi/LAN, u = USB, b = Bluetooth) : le telephone n'essaie que celle choisie
  const LINK_CODE = { wifi: 'w', usb: 'u', bluetooth: 'b' };
  const pairUri = (ls) => `castapp://pair?h=${ls.map((l) => l.ip).join(',')}&t=${ls.map((l) => LINK_CODE[l.transport]).join(',')}&p=${port}&fp=${tls.fingerprint}&pin=${pin}`;
  const usb = opts.usb ? createUsbManager({ port, pairUri }) : null;

  const publicInfo = (s) => ({ id: s.id, name: s.name, platform: s.platform, transport: s.transport, width: s.width, height: s.height, rotation: s.rotation || 0 });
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
        usb: { available: !!usb?.available, devices: usb ? usb.list() : [] },
      });
    }
    if (url.pathname === '/api/usb/launch') {
      // action : POST + Origin du dashboard obligatoires (une page web tierce ne peut pas la declencher)
      const origin = req.headers.origin || '';
      if (req.method !== 'POST' || !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) return json(403, { ok: false });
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

  function onViewer(ws) {
    viewers.add(ws);
    ws.on('close', () => viewers.delete(ws));
    ws.on('error', () => {});
    ws.send(JSON.stringify({ type: 'sessions', list: [...sessions.values()].map(publicInfo) }));
    for (const s of sessions.values()) { // late-join
      if (s.config) sendBin(ws, s.id, FLAG_CONFIG, s.config);
      if (s.key) sendBin(ws, s.id, FLAG_KEY, s.key);
      if (s.ws.readyState === 1) s.ws.send('{"type":"keyframe"}');
    }
    ws.on('message', (m, isBin) => {
      if (isBin) return;
      try {
        const msg = JSON.parse(m.toString());
        const s = sessions.get(msg.id);
        if (!s) return;
        if (msg.type === 'need-keyframe' && s.ws.readyState === 1) s.ws.send('{"type":"keyframe"}');
        else if (msg.type === 'kick') s.ws.close(4000, 'kicked');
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
        const given = crypto.createHash('sha256').update(String(h.pin ?? '')).digest();
        const want = crypto.createHash('sha256').update(pin).digest();
        if (!crypto.timingSafeEqual(given, want)) {
          recordFail(ip);
          ws.send(JSON.stringify({ type: 'rejected', reason: 'PIN invalide' }));
          return ws.close(4003, 'bad pin');
        }
        if (sessions.size >= MAX_SESSIONS) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Trop d\'ecrans' })); return ws.close(4004, 'full'); }
        const info = {
          name: String(h.name || 'Appareil').slice(0, 40),
          platform: ['android', 'ios'].includes(h.platform) ? h.platform : 'other',
          width: Number(h.width) || 0, height: Number(h.height) || 0, ip, transport,
        };
        helloing = true;
        let ok = false;
        try { ok = await approve(info); } catch { ok = false; }
        if (!ok) { ws.send(JSON.stringify({ type: 'rejected', reason: 'Refuse sur l\'ordinateur' })); return ws.close(4006, 'denied'); }
        if (ws.readyState !== 1) return;
        clearTimeout(helloTimer);
        session = { id: nextId++, ...info, rotation: 0, ws, config: null, key: null };
        sessions.set(session.id, session);
        // profil video adapte a la liaison (Bluetooth = petit debit)
        ws.send(JSON.stringify({ type: 'accepted', id: session.id, transport, profile: PROFILES[transport] }));
        sendViewers({ type: 'add', session: publicInfo(session) });
        return;
      }
      if (!isBin) {
        try {
          const m = JSON.parse(data.toString());
          if (m.type === 'resize') { session.width = Number(m.width) || session.width; session.height = Number(m.height) || session.height; }
          else if (m.type === 'rotation') session.rotation = [0, 90, 180, 270].includes(m.degrees) ? m.degrees : 0;
          else return;
          sendViewers({ type: 'update', session: publicInfo(session) });
        } catch { /* ignore */ }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      if (buf.length < 2) return;
      const flags = buf[0];
      const payload = buf.subarray(1);
      if (flags & FLAG_CONFIG) session.config = Buffer.from(payload);
      if (flags & FLAG_KEY) session.key = Buffer.from(payload);
      const out = pack(session.id, flags, payload);
      for (const v of viewers) if (v.readyState === 1 && v.bufferedAmount < 4 * 1024 * 1024) v.send(out, { binary: true });
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (session) { sessions.delete(session.id); sendViewers({ type: 'remove', id: session.id }); }
    });
  }

  const listen = (srv, p, host) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(p, host, () => resolve(srv.address().port)); });
  return {
    async resetLockouts() { fails.clear(); globalFails = 0; globalUntil = 0; },
    pin, sessions, fingerprint: tls.fingerprint, dashboardUrl: null, lanAddresses, port,
    async listen() {
      const p = await listen(ingestServer, port, '0.0.0.0');
      const vp = await listen(viewServer, dashboardPort, '127.0.0.1');
      for (const h of ['127.0.0.1', 'localhost']) allowedHosts.add(`${h}:${vp}`);
      this.dashboardUrl = `http://127.0.0.1:${vp}/`; this.port = p;
      usb?.start();
      return { port: p, dashboardPort: vp };
    },
    usb,
    close: () => new Promise((resolve) => {
      usb?.stop();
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
  });
}
