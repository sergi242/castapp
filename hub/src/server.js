'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { FLAG_CONFIG, FLAG_KEY } = require('./protocol');

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const MAX_SESSIONS = 16;

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function createHub(opts = {}) {
  const port = opts.port ?? 8765;
  const pin = opts.pin ?? String(crypto.randomInt(0, 10000)).padStart(4, '0');
  const allowRemoteView = !!opts.allowRemoteView;

  let nextId = 1;
  const sessions = new Map(); // id -> {id,name,platform,width,height,ws,config,key,connectedAt}
  const viewers = new Set();

  const publicInfo = (s) => ({ id: s.id, name: s.name, platform: s.platform, width: s.width, height: s.height });
  const sendViewers = (msg) => { const t = JSON.stringify(msg); for (const v of viewers) if (v.readyState === 1) v.send(t); };
  const pack = (id, flags, data) => {
    const b = Buffer.allocUnsafe(5 + data.length);
    b.writeUInt32BE(id, 0); b[4] = flags; data.copy(b, 5);
    return b;
  };
  const sendBin = (v, id, flags, data) => { if (v.readyState === 1) v.send(pack(id, flags, data), { binary: true }); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!allowRemoteView && !isLoopback(req.socket.remoteAddress)) {
      res.writeHead(403); return res.end('Dashboard reserve a cet ordinateur');
    }
    if (url.pathname === '/api/info') {
      const ips = lanAddresses();
      const qrText = `castapp://${ips[0] || 'localhost'}:${port}?pin=${pin}`;
      const qr = await QRCode.toDataURL(qrText, { margin: 1, width: 220 });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ pin, port, ips, qr, qrText, hostname: os.hostname() }));
    }
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.normalize(path.join(PUBLIC, file));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404); return res.end('404');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/ingest') {
      wss.handleUpgrade(req, socket, head, (ws) => onIngest(ws, req));
    } else if (url.pathname === '/view') {
      if (!allowRemoteView && !isLoopback(req.socket.remoteAddress)) { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => onViewer(ws));
    } else socket.destroy();
  });

  function onViewer(ws) {
    viewers.add(ws);
    ws.on('close', () => viewers.delete(ws));
    ws.on('error', () => {});
    ws.send(JSON.stringify({ type: 'sessions', list: [...sessions.values()].map(publicInfo) }));
    // late-join : rejouer config + derniere image cle, et demander une nouvelle image cle
    for (const s of sessions.values()) {
      if (s.config) sendBin(ws, s.id, FLAG_CONFIG, s.config);
      if (s.key) sendBin(ws, s.id, FLAG_KEY, s.key);
      if (s.ws.readyState === 1) s.ws.send('{"type":"keyframe"}');
    }
    ws.on('message', (m, isBin) => {
      if (isBin) return;
      try {
        const msg = JSON.parse(m.toString());
        if (msg.type === 'need-keyframe') {
          const s = sessions.get(msg.id);
          if (s && s.ws.readyState === 1) s.ws.send('{"type":"keyframe"}');
        } else if (msg.type === 'kick') {
          const s = sessions.get(msg.id);
          if (s) s.ws.close(4000, 'kicked');
        }
      } catch { /* ignore */ }
    });
  }

  function onIngest(ws, req) {
    let session = null;
    const helloTimer = setTimeout(() => { if (!session) ws.close(4001, 'hello timeout'); }, 5000);
    ws.on('error', () => {});
    ws.on('message', (data, isBin) => {
      if (!session) {
        if (isBin) return ws.close(4002, 'hello expected');
        let h;
        try { h = JSON.parse(data.toString()); } catch { return ws.close(4002, 'bad hello'); }
        if (h.type !== 'hello') return ws.close(4002, 'hello expected');
        const given = Buffer.from(String(h.pin ?? ''));
        const want = Buffer.from(pin);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
          ws.send(JSON.stringify({ type: 'rejected', reason: 'PIN invalide' }));
          return ws.close(4003, 'bad pin');
        }
        if (sessions.size >= MAX_SESSIONS) {
          ws.send(JSON.stringify({ type: 'rejected', reason: 'Trop d\'ecrans' }));
          return ws.close(4004, 'full');
        }
        clearTimeout(helloTimer);
        session = {
          id: nextId++,
          name: String(h.name || 'Appareil').slice(0, 40),
          platform: ['android', 'ios'].includes(h.platform) ? h.platform : 'other',
          width: Number(h.width) || 0, height: Number(h.height) || 0,
          ws, config: null, key: null,
        };
        sessions.set(session.id, session);
        ws.send(JSON.stringify({ type: 'accepted', id: session.id }));
        sendViewers({ type: 'add', session: publicInfo(session) });
        return;
      }
      if (!isBin) {
        try {
          const m = JSON.parse(data.toString());
          if (m.type === 'resize') {
            session.width = Number(m.width) || session.width; session.height = Number(m.height) || session.height;
            sendViewers({ type: 'update', session: publicInfo(session) });
          }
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

  return {
    pin, port, sessions, server,
    listen: () => new Promise((resolve) => server.listen(port, '0.0.0.0', () => resolve(server.address().port))),
    close: () => new Promise((resolve) => {
      for (const c of wss.clients) c.terminate();
      server.close(() => resolve()); server.closeAllConnections?.();
    }),
  };
}

module.exports = { createHub, lanAddresses };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const hub = createHub({
    port: Number(get('--port')) || 8765,
    pin: get('--pin'),
    allowRemoteView: args.includes('--allow-remote-view'),
  });
  hub.listen().then((p) => {
    console.log(`CastApp hub pret.  Dashboard : http://localhost:${p}`);
    console.log(`PIN : ${hub.pin}`);
    for (const ip of lanAddresses()) console.log(`  Adresse pour les telephones : ${ip}:${p}`);
    const n = Number(get('--iphones')) || 0;
    if (n > 0) require('./uxplay').startUxPlay(n);
    try {
      const { Bonjour } = require('bonjour-service');
      const b = new Bonjour();
      b.publish({ name: `CastApp ${require('os').hostname()}`, type: 'castapp', port: p, txt: { v: '1' } });
      process.on('SIGINT', () => { b.unpublishAll(() => process.exit(0)); });
      console.log('mDNS : _castapp._tcp annonce');
    } catch (e) { console.log('mDNS indisponible :', e.message); }
  });
}
