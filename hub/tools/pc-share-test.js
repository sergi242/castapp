'use strict';
// Test sans ecran reel : un PC "emetteur" (src/sender.js) se connecte a un hub, + ecran principal (program).
const { spawnSync } = require('child_process');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { createHub } = require('../src/server');
const { parsePairUri, connectSender, splitAnnexB } = require('../src/sender');
const { discoverHubs, verifyCode } = require('../src/discovery');

const PORT = 18775, PIN = '135790';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'OK ' : 'KO '} ${name}${extra ? ' ' + extra : ''}`); };

function connect(uri, opts = {}) {
  return new Promise((resolve) => {
    const pair = parsePairUri(uri);
    const r = { profile: null, reason: null };
    r.sender = connectSender(pair, { name: opts.name || 'PC test', openTimeoutMs: 2000,
      onAccepted: (p) => { r.profile = p; resolve(r); }, onClose: (reason) => { r.reason = reason; resolve(r); } });
  });
}

(async () => {
  const hub = await createHub({ port: PORT, dashboardPort: 0, pin: PIN, dataDir: path.join(os.tmpdir(), 'castapp-pctest-' + process.pid), discovery: { port: 18767 } });
  await hub.listen();
  const fp = hub.fingerprint;
  const uri = (o = {}) => `castapp://pair?h=${o.h || '127.0.0.1'}&t=w&p=${PORT}&fp=${o.fp || fp}&pin=${o.pin || PIN}`;

  check('lien analyse', JSON.stringify(parsePairUri(uri())) === JSON.stringify({ hosts: ['127.0.0.1'], port: PORT, fingerprint: fp, pin: PIN }));
  check('lien invalide refuse', parsePairUri('https://x/pair?h=1') === null && parsePairUri('castapp://pair?h=1&fp=zz&pin=1') === null);

  const mitm = await connect(uri({ fp: 'ab'.repeat(32) }));
  check('mauvaise empreinte : refuse avant le PIN', !mitm.profile && /certificat|introuvable/.test(mitm.reason), mitm.reason);
  const badPin = await connect(uri({ pin: '000001' }));
  check('mauvais PIN refuse', !badPin.profile && badPin.reason === 'PIN invalide', badPin.reason);
  await hub.resetLockouts();
  const fallback = await connect(uri({ h: '127.0.0.2,127.0.0.1' }).replace('127.0.0.2', '10.255.255.1'));
  check('adresse injoignable -> adresse suivante', !!fallback.profile);
  fallback.sender.close(); await wait(300);

  // dashboard (viewer) : suit les sessions et l'ecran principal
  const viewer = new WebSocket(hub.dashboardUrl.replace('http', 'ws') + 'view');
  const programs = [], bins = new Map(), added = [];
  viewer.on('message', (m, isBin) => {
    if (isBin) { const id = m.readUInt32BE(0); bins.set(id, (bins.get(id) || 0) + 1); return; }
    const msg = JSON.parse(m.toString());
    if (msg.type === 'program') programs.push(msg.id);
    if (msg.type === 'add') added.push(msg.session);
  });
  await new Promise((r) => viewer.on('open', r));

  const pc = await connect(uri(), { name: 'Bureau' });
  check('PC accepte, profil 1920 px', pc.profile?.maxSize === 1920, JSON.stringify(pc.profile));
  await wait(200);
  const s1 = added.find((s) => s.name === 'Bureau');
  check('tuile plateforme pc', s1?.platform === 'pc');
  check('1re source = ecran principal', hub.programId === s1?.id && programs.at(-1) === s1?.id);

  // flux H.264 reel (ffmpeg) decoupe par splitAnnexB -> le dashboard le recoit
  const ff = spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=10', '-frames:v', '10',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-g', '5', '-bsf:v', 'h264_metadata=aud=insert', '-f', 'h264', '-'], { maxBuffer: 1 << 24 });
  if (ff.status === 0 && ff.stdout.length) {
    const aus = [];
    let last = 0;
    for (let i = 0; i + 4 < ff.stdout.length; i++) { // decoupe aux AUD (00 00 00 01 09)
      if (ff.stdout[i] === 0 && ff.stdout[i + 1] === 0 && ff.stdout[i + 2] === 0 && ff.stdout[i + 3] === 1 && (ff.stdout[i + 4] & 0x1f) === 9 && i > last) { aus.push(ff.stdout.subarray(last, i)); last = i; }
    }
    aus.push(ff.stdout.subarray(last));
    let cfgSent = 0, keys = 0;
    for (const au of aus) {
      const { config, frame } = splitAnnexB(au);
      const isKey = !!frame && [...frame].some((b, i) => i > 3 && frame[i - 1] === 1 && frame[i - 2] === 0 && frame[i - 3] === 0 && (b & 0x1f) === 5);
      if (config) { pc.sender.send(1, config); cfgSent++; }
      if (frame) { pc.sender.send(isKey ? 2 : 0, frame); if (isKey) keys++; }
    }
    await wait(400);
    const sess = hub.sessions.get(s1.id);
    check('flux H.264 transmis (SPS/PPS + images cles en cache)', cfgSent >= 2 && keys >= 2 && !!sess?.config && (sess.config[4] & 0x1f) === 7 && (bins.get(s1.id) || 0) >= aus.length - 1, `aus=${aus.length} recus=${bins.get(s1.id)}`);
  } else console.log('(ffmpeg absent : flux video non teste)');

  const pc2 = await connect(uri(), { name: 'Portable' });
  await wait(200);
  const s2 = added.find((s) => s.name === 'Portable');
  check('2e source : ecran principal inchange', hub.programId === s1.id);
  viewer.send(JSON.stringify({ type: 'program', id: s2.id }));
  await wait(200);
  check('bascule vers la 2e source', hub.programId === s2.id && programs.at(-1) === s2.id);
  viewer.send(JSON.stringify({ type: 'program', id: 999 }));
  await wait(100);
  check('source inconnue ignoree', hub.programId === s2.id);
  pc2.sender.close();
  await wait(400);
  check('source principale partie -> retour a la suivante', hub.programId === s1.id && programs.at(-1) === s1.id);
  pc.sender.close();
  await wait(400);
  check('plus de source -> aucun ecran principal', hub.programId === null && programs.at(-1) === null);

  viewer.close(); await hub.close();

  // ---- recherche des PC sur le reseau + connexion sans PIN (autorisation obligatoire)
  let answer = true; const asked = [];
  const hub2 = await createHub({ port: PORT + 20, dashboardPort: 0, pin: PIN, usb: false, dataDir: path.join(os.tmpdir(), 'castapp-pctest2-' + process.pid),
    discovery: { port: 18768, enabled: true }, approve: async (info) => { asked.push(info); return answer; } });
  await hub2.listen();
  const found = await discoverHubs({ port: 18768, timeoutMs: 800, extraTargets: ['127.0.0.1'] });
  const me = found.find((h) => h.fingerprint === hub2.fingerprint);
  check('recherche : PC trouve avec port et code', !!me && me.port === PORT + 20 && me.code === verifyCode(hub2.fingerprint), JSON.stringify(me));
  const target = { hosts: ['127.0.0.1'], port: me?.port, fingerprint: me?.fingerprint, pin: '' };
  const viaTarget = (name) => new Promise((resolve) => {
    const r = {}; r.sender = connectSender(target, { name, openTimeoutMs: 2000, onAccepted: (p) => { r.profile = p; resolve(r); }, onClose: (reason) => { r.reason = reason; resolve(r); } });
  });
  const okPc = await viaTarget('Salle');
  check('sans PIN : accepte apres autorisation, code montre au PC principal', !!okPc.profile && asked.at(-1)?.pinless === true && asked.at(-1)?.code === me?.code);
  okPc.sender.close(); await wait(200);
  answer = false;
  const denied = await viaTarget('Intrus');
  const again = await viaTarget('Intrus');
  check('refus -> nouvelle demande bloquee 1 min (pas de spam)', !denied.profile && !again.profile && /Refus/.test(denied.reason) && /récemment/.test(again.reason) && asked.filter((a) => a.name === 'Intrus').length === 1, `${denied.reason} / ${again.reason}`);
  const helloNoPin = (platform) => new Promise((resolve) => {
    const w = new WebSocket(`wss://127.0.0.1:${PORT + 20}/ingest`, { rejectUnauthorized: false });
    w.on('open', () => w.send(JSON.stringify({ type: 'hello', name: 'x', platform, pin: '' })));
    w.on('message', (m) => resolve(JSON.parse(m.toString()).reason)); w.on('error', () => resolve('err'));
  });
  // les telephones suivent la meme regle que les PC (autorisation obligatoire, blocage apres un refus)
  const phone = await helloNoPin('android');
  check('telephone sans PIN : meme blocage apres un refus', /récemment/.test(phone), phone);
  const other = await helloNoPin('other');
  check('autre plateforme sans PIN refusee', other === 'PIN invalide', other);
  await hub2.resetLockouts();
  const off = await fetch(hub2.dashboardUrl + 'api/discovery?on=0', { method: 'POST', headers: { origin: hub2.dashboardUrl.replace(/\/$/, '') } }).then((r) => r.json());
  const evilToggle = await fetch(hub2.dashboardUrl + 'api/discovery?on=1', { method: 'POST', headers: { origin: 'http://evil.example' } }).then((r) => r.status);
  const hidden = await discoverHubs({ port: 18768, timeoutMs: 600, extraTargets: ['127.0.0.1'] });
  answer = true;
  const noPin = await viaTarget('Salle');
  check('recherche desactivee : invisible, sans PIN refuse, bascule protegee', off.discovery?.enabled === false && evilToggle === 403 && !hidden.some((h) => h.fingerprint === hub2.fingerprint) && noPin.reason === 'PIN invalide', noPin.reason);
  await hub2.close();
  const ok = results.every(Boolean);
  console.log(ok ? 'RESULTAT PC/ECRAN PRINCIPAL: OK' : 'RESULTAT PC/ECRAN PRINCIPAL: ECHEC');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
