'use strict';
// Faux telephone : envoie un flux H.264 de test (ffmpeg) au hub. Sert aux tests sans telephone.
// usage: node tools/fake-sender.js --fp <empreinte> --name "Test 1" --source testsrc2 --size 360x640 --pin 1234 [--host localhost:8765]
const { spawn } = require('child_process');
const WebSocket = require('ws');

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const name = get('--name', 'Faux telephone');
const source = get('--source', 'testsrc2');
const [w, h] = get('--size', '360x640').split('x').map(Number);
const host = get('--host', 'localhost:8765');
const pin = get('--pin', '0000');
const platform = get('--platform', 'android');
const duration = Number(get('--duration', 0));

const fp = get('--fp', '').toLowerCase();
const crypto = require('crypto');
// meme logique que l'app Android : on n'accepte QUE le certificat dont l'empreinte SHA-256 est epinglee
// Meme logique que les apps : on ne fait confiance QU'AU certificat dont l'empreinte est epinglee.
// Verifie AVANT d'envoyer le PIN (l'evenement 'upgrade' precede 'open').
const ws = new WebSocket(`wss://${host}/ingest`, { rejectUnauthorized: false });
ws.on('upgrade', (res) => {
  const raw = res.socket.getPeerCertificate().raw;
  if (!raw || crypto.createHash('sha256').update(raw).digest('hex') !== fp) {
    console.error('empreinte du certificat differente : connexion refusee');
    process.exit(1);
  }
});
let ff;
let needKey = false;

ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', name, platform, width: w, height: h, pin })));
ws.on('message', (m) => {
  const msg = JSON.parse(m.toString());
  if (msg.type === 'accepted') start();
  else if (msg.type === 'rejected') { console.error('rejete:', msg.reason); process.exit(2); }
  else if (msg.type === 'keyframe') needKey = true;
});
ws.on('close', () => { ff?.kill(); process.exit(0); });
ws.on('error', (e) => { console.error(e.message); process.exit(1); });

function start() {
  ff = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `${source}=size=${w}x${h}:rate=15`,
    '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-preset', 'ultrafast',
    '-g', '15', '-bsf:v', 'h264_metadata=aud=insert', '-f', 'h264', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  ff.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]); buf = drain(buf); });
  if (duration) setTimeout(() => ws.close(), duration * 1000);
}

// Decoupe en "access units" (separes par des AUD, NAL type 9) et envoie CONFIG + frame.
let au = [];
function emitAU() {
  if (!au.length) return;
  const types = au.map((n) => n[0] & 0x1f);
  const sc = Buffer.from([0, 0, 0, 1]);
  const join = (ns) => Buffer.concat(ns.flatMap((n) => [sc, n]));
  const cfg = au.filter((n) => [7, 8].includes(n[0] & 0x1f));
  const rest = au.filter((n) => ![7, 8, 9].includes(n[0] & 0x1f));
  const isKey = types.includes(5);
  if (cfg.length && ws.readyState === 1) ws.send(Buffer.concat([Buffer.from([1]), join(cfg)]), { binary: true });
  if (rest.length && ws.readyState === 1) ws.send(Buffer.concat([Buffer.from([isKey ? 2 : 0]), join(rest)]), { binary: true });
  au = [];
}
function drain(b) {
  const idx = [];
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) idx.push(i);
  }
  if (idx.length < 2) return b;
  for (let k = 0; k < idx.length - 1; k++) {
    let end = idx[k + 1];
    if (end > 0 && b[end - 1] === 0) end--; // 4-byte start code
    const nal = b.subarray(idx[k] + 3, end);
    if ((nal[0] & 0x1f) === 9) emitAU();
    au.push(nal);
  }
  return b.subarray(idx[idx.length - 1]);
}
