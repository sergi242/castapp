'use strict';
// Test de la recopie AirPlay SANS iPhone ni UxPlay :
//  - ffmpeg produit du H.264 et le paquetise lui-meme en RTP (muxer "rtp" : NAL simples, STAP-A, FU-A),
//    exactement ce que UxPlay envoie avec -vrtp (rtph264pay ... ! udpsink 127.0.0.1:<port>).
//  - 1) depaquetiseur hors ligne : flux complet, perte de paquet, rebouclage du numero de sequence
//  - 2) bout en bout : hub (AirPlay sans spawn) + dashboard Chromium -> tuile "ios-airplay" decodee,
//       PIN/confirmation PC (approve), refus, "Deconnecter", actions protegees par Origin.
const { spawn } = require('child_process');
const dgram = require('dgram');
const os = require('os');
const { createHub } = require('../src/server');
const { H264Depacketizer } = require('../src/airplay');
const { chromium } = require('playwright');

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ffmpegRtp(port, { size = '720x1280', source = 'testsrc2', seconds = 0, gop = 30 } = {}) {
  const args = ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `${source}=size=${size}:rate=30`,
    '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-preset', 'ultrafast',
    '-g', String(gop), '-x264-params', 'repeat-headers=1', // SPS/PPS dans le flux (comme config-interval=-1)
    ...(seconds ? ['-t', String(seconds)] : []),
    '-f', 'rtp', '-payload_type', '96', `rtp://127.0.0.1:${port}?pkt_size=1200`];
  return spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'inherit'] });
}

// capture quelques secondes de RTP produits par ffmpeg
async function capture(seconds) {
  const sock = dgram.createSocket('udp4');
  await new Promise((r) => sock.bind(0, '127.0.0.1', r));
  const pkts = [];
  sock.on('message', (m) => pkts.push(Buffer.from(m)));
  const ff = ffmpegRtp(sock.address().port, { seconds });
  await new Promise((r) => ff.on('exit', r));
  await sleep(200); sock.close();
  return pkts;
}

function runDepack(pkts) {
  const aus = [];
  const d = new H264Depacketizer((au) => aus.push(au));
  for (const p of pkts) d.push(p);
  return aus;
}

(async () => {
  // ---------- 1) depaquetiseur hors ligne
  const pkts = await capture(2);
  const types = new Set(pkts.map((p) => p[12] & 0x1f));
  check('ffmpeg RTP capture', pkts.length > 50, `(${pkts.length} paquets, types NAL/RTP ${[...types].join(',')})`);
  check('flux exerce FU-A (28)', types.has(28));
  const aus = runDepack(pkts);
  const frames = aus.filter((a) => a.frame), keys = frames.filter((a) => a.key), cfgs = aus.filter((a) => a.config);
  const startsOk = frames.every((a) => a.frame.readUInt32BE(0) === 1) && cfgs.every((a) => a.config.readUInt32BE(0) === 1);
  const noAud = frames.every((a) => !hasNal(a.frame, 9) && !hasNal(a.frame, 7));
  check('images reconstituees', frames.length >= 50 && keys.length >= 2 && cfgs.length >= 2 && startsOk && noAud,
    `(${frames.length} images, ${keys.length} IDR, ${cfgs.length} SPS/PPS)`);

  // perte d'un paquet au milieu d'une image non-cle : images suivantes jetees jusqu'au prochain IDR
  const firstKeyIdx = pkts.findIndex((p, i) => i > 0 && (p[12] & 0x1f) === 28 && (p[13] & 0x1f) === 5);
  const lossIdx = pkts.findIndex((p, i) => i > firstKeyIdx + 40 && (p[12] & 0x1f) === 28 && (p[13] & 0x1f) === 1 && !(p[13] & 0xc0));
  const lossy = runDepack(pkts.filter((_, i) => i !== lossIdx)).filter((a) => a.frame);
  check('perte de paquet -> attente IDR', lossIdx > 0 && lossy.length < frames.length && lossy.length >= keys.length,
    `(${lossy.length}/${frames.length} images gardees)`);

  // rebouclage du numero de sequence (65535 -> 0) : aucune perte detectee
  const wrapped = pkts.map((p, i) => { const q = Buffer.from(p); q.writeUInt16BE((65500 + i) & 0xffff, 2); return q; });
  check('rebouclage sequence 16 bits', runDepack(wrapped).filter((a) => a.frame).length === frames.length);

  // ---------- 2) bout en bout dans le hub + dashboard
  const approvals = [];
  const hub = await createHub({
    port: 18775, dashboardPort: 0, pin: '424242', usb: false,
    dataDir: `${os.tmpdir()}/castapp-airplay-test-${process.pid}`,
    airplay: { spawn: false, slots: 2, enabled: false },
    approve: async (info) => { approvals.push(info); return !info.name.startsWith('Refuse'); },
  });
  await hub.listen();
  const api = (p, origin) => fetch(hub.dashboardUrl + p.replace(/^\//, ''), { method: 'POST', headers: origin ? { origin } : {} });
  const evil = await api('/api/airplay?on=1', 'http://evil.example');
  check('activation AirPlay refusee depuis une autre page web', evil.status === 403 && !hub.airplay.enabled);
  const on = await (await api('/api/airplay?on=1', new URL(hub.dashboardUrl).origin)).json();
  check('activation AirPlay depuis le dashboard', on.ok && on.airplay.enabled && on.airplay.receivers.map((r) => r.name).join() === 'CastApp-1,CastApp-2'
    && /^\d{4}$/.test(on.airplay.pin), JSON.stringify(on.airplay.receivers));

  const [s1, s2] = hub.airplay.slots;
  // ce que UxPlay ecrit quand l'iPhone se connecte (chaine verifiee dans uxplay.cpp)
  hub.airplay._onLog(s1, 'connection request from iPhone de Test (iPhone15,2) with deviceID = AA:BB');
  hub.airplay._onLog(s2, 'connection request from Refuse (iPhone12,1) with deviceID = CC:DD');
  const ff1 = ffmpegRtp(s1.port, { source: 'mandelbrot' });
  const ff2 = ffmpegRtp(s2.port, { source: 'smptebars', size: '640x1136' });

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('console', (m) => console.log('[page]', m.text()));
  await page.goto(hub.dashboardUrl);
  await page.waitForFunction(() => [...window.__castapp.tiles.values()].some((t) => t.frames > 10), null, { timeout: 15000 }).catch(() => {});
  await sleep(1000);
  const tiles = await page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => ({
    id: t.id, name: t.el.dataset.name, platform: t.el.dataset.platform, label: t.el.querySelector('.label').textContent, frames: t.frames, w: t.canvas.width, h: t.canvas.height,
  })));
  console.log('tuiles:', JSON.stringify(tiles));
  const t = tiles[0];
  check('tuile AirPlay decodee', tiles.length === 1 && t.platform === 'ios-airplay' && t.frames > 10 && t.w === 720 && t.h === 1280 && /AirPlay/.test(t.label)
    && t.name === 'iPhone de Test (CastApp-1)');
  check('confirmation PC demandee (2 iPhone), refus respecte', approvals.length === 2 && approvals.every((a) => a.platform === 'ios-airplay'));
  const btn = await page.evaluate(() => ({ text: document.getElementById('airplayBtn').textContent, pressed: document.getElementById('airplayBtn').getAttribute('aria-pressed') }));
  check('bouton "Recopie AirPlay" affiche on', btn.pressed === 'true' && /on/.test(btn.text));

  // agrandir puis "Deconnecter" : tuile retiree et le meme flux ne revient pas (UxPlay serait relance)
  await page.click(`.tile[data-name="${t.name}"] [data-act="focus"]`, { force: true });
  await sleep(300);
  const focused = await page.evaluate((id) => window.__castapp.focusId === id, t.id);
  await page.click(`.tile[data-name="${t.name}"] [data-act="kick"]`, { force: true });
  await sleep(1500);
  const after = await page.evaluate(() => window.__castapp.tiles.size);
  check('agrandir + Deconnecter (tuile retiree, flux bloque)', focused && after === 0 && hub.sessions.size === 0, `(tuiles: ${after})`);

  // fin de connexion signalee par UxPlay ("-d 1" : "Open connections: 0") -> tuile retiree
  ff1.kill(); ff2.kill();
  hub.airplay._onLog(s1, 'connection request from iPad (iPad13,1) with deviceID = EE');
  const ff3 = ffmpegRtp(s1.port, { size: '480x640' });
  await page.waitForFunction(() => [...window.__castapp.tiles.values()].some((x) => x.frames > 5), null, { timeout: 10000 }).catch(() => {});
  const back = await page.evaluate(() => window.__castapp.tiles.size);
  ff3.kill();
  await sleep(400); // paquets encore en vol
  hub.airplay._onLog(s1, 'Open connections: 0');
  await sleep(800);
  const gone = await page.evaluate(() => window.__castapp.tiles.size);
  check('nouvel iPhone puis "Open connections: 0"', back === 1 && gone === 0, `(${back} -> ${gone})`);

  const off = await (await api('/api/airplay?on=0', new URL(hub.dashboardUrl).origin)).json();
  check('desactivation', off.ok && !off.airplay.enabled && hub.airplay.slots.length === 0);

  await hub.close();

  // ---------- 2b) comme un vrai iPhone : UNE seule image cle puis des images P, et "Autoriser" clique 2,5 s
  // plus tard. Toutes les images recues pendant l'attente doivent etre transmises (sinon image verte/baveuse),
  // et un dashboard ouvert en cours de route doit recevoir IDR + toutes les images P depuis.
  {
    const WS = require('ws');
    const hub5 = await createHub({
      port: 18778, dashboardPort: 0, pin: '424242', usb: false, dataDir: `${os.tmpdir()}/castapp-airplay-test5-${process.pid}`,
      airplay: { spawn: false, slots: 1, enabled: true },
      approve: () => new Promise((r) => setTimeout(() => r(true), 2500)),
    });
    await hub5.listen();
    const view = (url) => new Promise((resolve) => {
      const v = new WS(url.replace('http', 'ws') + 'view');
      const st = { msgs: 0, keys: 0, firstBurst: 0, t0: 0 };
      v.on('message', (m, bin) => { if (!bin) return; st.msgs++; if (m[4] & 2) st.keys++; });
      v.on('open', () => resolve({ v, st }));
    });
    const a = await view(hub5.dashboardUrl);
    const ff = ffmpegRtp(hub5.airplay.slots[0].port, { size: '480x854', gop: 100000 });
    await sleep(4000);
    const afterApprove = a.st.msgs;
    const b = await view(hub5.dashboardUrl); // dashboard ouvert en cours de route
    await sleep(300);
    const lateJoin = b.st.msgs;
    ff.kill();
    // ~30 i/s : 2,5 s d'attente => ~75 images ; apres 4 s => ~120 images au total
    check("IDR unique + autorisation lente : images de l'attente transmises", afterApprove >= 90 && a.st.keys === 1, `(${afterApprove} messages, ${a.st.keys} IDR)`);
    check('dashboard ouvert en cours de route : IDR + images P rejouees', lateJoin >= 90 && b.st.keys === 1, `(${lateJoin} messages)`);
    a.v.close(); b.v.close(); await hub5.close();
  }

  // ---------- 3) lancement reel d'un processus "UxPlay" (faux, tools/fake-uxplay.js) : arguments, logs par
  // le tube stdout, Deconnecter = kill + relance, fin de recopie detectee par les connexions TCP (Windows),
  // plantage en boucle -> erreur affichee. Get-NetTCPConnection n'existe que sous Windows.
  if (process.platform === 'win32') {
    const fake = require('path').join(__dirname, 'fake-uxplay.js');
    const approvals3 = [];
    process.env.FAKE_SECONDS = '7';
    const hub3 = await createHub({
      port: 18776, dashboardPort: 0, pin: '424242', usb: false, dataDir: `${os.tmpdir()}/castapp-airplay-test3-${process.pid}`,
      airplay: { bin: process.execPath, binArgs: [fake], slots: 1, basePort: 17200, pollMs: 1000, enabled: true },
      approve: async (info) => { approvals3.push(info.name); return true; },
    });
    await hub3.listen();
    const st = hub3.airplay.status();
    check('faux UxPlay detecte (version 1.74) et lance', st.available && st.version === '1.74' && st.receivers[0].running, JSON.stringify(st.receivers));
    await page.goto(hub3.dashboardUrl);
    const live = () => page.waitForFunction(() => [...window.__castapp.tiles.values()].some((x) => x.frames > 5), null, { timeout: 15000 }).then(() => true, () => false);
    const live1 = await live();
    const name1 = await page.evaluate(() => [...window.__castapp.tiles.values()].map((x) => x.el.dataset.name).join());
    await page.click('.tile [data-act="kick"]', { force: true });
    await sleep(300);
    const kicked = await page.evaluate(() => window.__castapp.tiles.size);
    const live2 = await live(); // UxPlay relance -> nouveau flux -> nouvelle confirmation
    check('processus : nom depuis les logs, Deconnecter -> relance', live1 && name1 === 'Faux iPhone (CastApp-1)' && kicked === 0 && live2 && approvals3.length === 2,
      `(${name1}, approbations ${approvals3.length})`);
    const ended = await page.waitForFunction(() => window.__castapp.tiles.size === 0, null, { timeout: 15000 }).then(() => true, () => false);
    check('fin de recopie (connexion TCP fermee) -> tuile retiree', ended);
    await hub3.close();

    process.env.FAKE_UXPLAY_CRASH = '1';
    const hub4 = await createHub({
      port: 18777, dashboardPort: 0, pin: '424242', usb: false, dataDir: `${os.tmpdir()}/castapp-airplay-test4-${process.pid}`,
      airplay: { bin: process.execPath, binArgs: [fake], slots: 1, basePort: 17300, enabled: true }, approve: async () => true,
    });
    await hub4.listen();
    await sleep(7000);
    delete process.env.FAKE_UXPLAY_CRASH;
    const err = hub4.airplay.status().receivers[0];
    check('UxPlay qui plante en boucle -> arret + erreur visible', !err.running && /fake crash/.test(err.error || ''), JSON.stringify(err));
    await hub4.close();
  }

  await browser.close();
  const ok = results.every(Boolean);
  console.log(ok ? 'RESULTAT AIRPLAY: OK' : 'RESULTAT AIRPLAY: ECHEC');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

function hasNal(buf, type) {
  for (let i = 0; i + 4 < buf.length; i++) if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1 && (buf[i + 3] & 0x1f) === type) return true;
  return false;
}
