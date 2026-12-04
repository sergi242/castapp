'use strict';
// Test du son et du mixeur, sans telephone ni haut-parleur :
//  - un faux emetteur (WSS) envoie video H.264 + PCM ; un autre video + Opus encode par ffmpeg
//  - un "iPhone AirPlay" : ffmpeg envoie du L16 en RTP au port audio d'un recepteur (comme UxPlay -artp)
//  - dashboard Chromium : on mesure le niveau (RMS) de chaque ecran apres le mixeur
const { spawn } = require('child_process');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const { createHub } = require('../src/server');
const { sanitizeAudioConfig } = require('../src/protocol');
const { splitAnnexB, connectSender } = require('../src/sender');
const { chromium } = require('playwright');

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ffmpeg = (args, stdio) => spawn('ffmpeg', ['-loglevel', 'error', ...args], { stdio });

/** images H.264 (une par AUD) d'une courte mire */
function videoFrames() {
  return new Promise((resolve) => {
    const ff = ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=15', '-t', '2', '-c:v', 'libx264', '-profile:v', 'baseline',
      '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-g', '15', '-x264-params', 'aud=1:repeat-headers=1', '-f', 'h264', '-'], ['ignore', 'pipe', 'inherit']);
    const chunks = [];
    ff.stdout.on('data', (d) => chunks.push(d));
    ff.on('close', () => {
      const b = Buffer.concat(chunks), starts = [];
      for (let i = 0; i + 4 < b.length; i++) if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1 && (b[i + 4] & 0x1f) === 9) starts.push(i);
      resolve(starts.map((s, k) => splitAnnexB(b.subarray(s, starts[k + 1] ?? b.length))));
    });
  });
}

/** paquets Opus (20 ms) extraits d'un flux RTP produit par ffmpeg */
async function opusPackets() {
  const dgram = require('dgram');
  const sock = dgram.createSocket('udp4');
  await new Promise((r) => sock.bind(0, '127.0.0.1', r));
  const out = [];
  sock.on('message', (m) => out.push(Buffer.from(m.subarray(12))));
  const ff = ffmpeg(['-re', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '1.5', '-ac', '2', '-c:a', 'libopus', '-frame_duration', '20',
    '-f', 'rtp', `rtp://127.0.0.1:${sock.address().port}`], ['ignore', 'ignore', 'inherit']);
  await new Promise((r) => ff.on('close', r));
  await sleep(200); sock.close();
  return out;
}

function sineBlock(rate, channels, ms, freq, phase) {
  const n = Math.round(rate * ms / 1000);
  const b = Buffer.alloc(n * channels * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * freq * (phase + i) / rate) * 12000);
    for (let c = 0; c < channels; c++) b.writeInt16LE(v, (i * channels + c) * 2);
  }
  return b;
}

/** faux emetteur : video en boucle + son */
function sender(hub, name, frames, audio) {
  const ws = new WebSocket(`wss://localhost:${hub.port}/ingest`, { rejectUnauthorized: false });
  const timers = [];
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', name, platform: 'android', width: 360, height: 640, pin: '424242' })));
  ws.on('message', (m) => {
    if (JSON.parse(m.toString()).type !== 'accepted') return;
    const send = (flags, d) => { if (ws.readyState === 1) ws.send(Buffer.concat([Buffer.from([flags]), d])); };
    let i = 0;
    timers.push(setInterval(() => {
      const f = frames[i++ % frames.length];
      if (f.config) send(1, f.config);
      if (f.frame) send((i - 1) % frames.length % 15 === 0 ? 2 : 0, f.frame);
    }, 66));
    if (audio) audio(ws, send, timers);
  });
  ws.on('error', () => {});
  return { close: () => { timers.forEach(clearInterval); ws.close(); } };
}

(async () => {
  check('config audio non fiable filtree', !sanitizeAudioConfig({ codec: 'mp3', sampleRate: 44100, channels: 2 })
    && !sanitizeAudioConfig({ codec: 'opus', sampleRate: 1e9, channels: 2 }) && !sanitizeAudioConfig({ codec: 'opus', sampleRate: 48000, channels: 9 })
    && !sanitizeAudioConfig({ codec: 'aac', sampleRate: 48000, channels: 2 }) && !sanitizeAudioConfig({ codec: 'opus', sampleRate: 48000, channels: 2, description: 'x'.repeat(2000) })
    && sanitizeAudioConfig({ codec: 'opus', sampleRate: 48000, channels: 2, extra: 1 })?.extra === undefined);

  const frames = await videoFrames();
  const opus = await opusPackets();
  const hub = await createHub({
    port: 18785, dashboardPort: 0, pin: '424242', usb: false, dataDir: `${os.tmpdir()}/castapp-audio-test-${process.pid}`,
    airplay: { spawn: false, slots: 1, enabled: true }, discovery: { enabled: false, port: 0 }, approve: async () => true,
  });
  await hub.listen();

  const pcm = sender(hub, 'Tel PCM', frames, (ws, send, timers) => {
    ws.send(JSON.stringify({ type: 'audio-config', codec: 'pcm-s16le', sampleRate: 48000, channels: 2 }));
    let phase = 0;
    timers.push(setInterval(() => { send(4, sineBlock(48000, 2, 40, 440, phase)); phase += 1920; }, 40));
  });
  const op = sender(hub, 'Tel Opus', frames, (ws, send, timers) => {
    ws.send(JSON.stringify({ type: 'audio-config', codec: 'opus', sampleRate: 48000, channels: 2 }));
    let i = 0; timers.push(setInterval(() => send(4, opus[i++ % opus.length]), 20));
  });
  const silent = sender(hub, 'Tel muet', frames, null);

  // "AirPlay" : H.264 en RTP sur le port video, L16 en RTP sur le port audio du recepteur
  const slot = hub.airplay.slots[0];
  const apV = ffmpeg(['-re', '-f', 'lavfi', '-i', 'smptebars=size=480x854:rate=30', '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
    '-tune', 'zerolatency', '-g', '30', '-x264-params', 'repeat-headers=1', '-f', 'rtp', `rtp://127.0.0.1:${slot.port}?pkt_size=1200`], ['ignore', 'ignore', 'inherit']);
  await sleep(1500);
  const apA = ffmpeg(['-re', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100', '-ac', '2', '-c:a', 'pcm_s16be', '-payload_type', '96',
    '-f', 'rtp', `rtp://127.0.0.1:${slot.audioPort}?pkt_size=1200`], ['ignore', 'ignore', 'inherit']);

  const browser = await chromium.launch({ args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('console', (m) => console.log('[page]', m.text()));
  await page.goto(hub.dashboardUrl);
  await page.waitForFunction(() => window.__castapp.tiles.size === 4 && window.__castapp.mixer.tracks.size === 3, null, { timeout: 15000 }).catch(() => {});
  await sleep(2500);

  const levels = () => page.evaluate(async () => {
    const m = window.__castapp.mixer, out = {};
    // max sur 400 ms : le niveau instantane varie
    for (let k = 0; k < 8; k++) {
      for (const t of window.__castapp.tiles.values()) out[t.el.dataset.name] = Math.max(out[t.el.dataset.name] || 0, m.level(t.id));
      await new Promise((r) => setTimeout(r, 50));
    }
    return out;
  });
  const fmt = (l) => Object.entries(l).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(' ');
  const AP = 'iPhone (CastApp-1)';
  const heard = (l, ...names) => Object.entries(l).every(([k, v]) => (names.includes(k) ? v > 0.05 : v < 0.005));
  const set = async (fn, arg) => { await page.evaluate(fn, arg); await sleep(500); };

  let l = await levels();
  check('3 sources sonores entendues (PCM, Opus, AirPlay), la muette sans son', heard(l, 'Tel PCM', 'Tel Opus', AP), fmt(l));
  const video = await page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => ({ n: t.el.dataset.name, f: t.frames, s: t.decoder?.state })));
  check('video intacte avec le son melange', video.length === 4 && video.every((v) => v.f > 20 && v.s === 'configured'), JSON.stringify(video));

  await set(() => window.__castapp.mixer.solo('Tel Opus'));
  l = await levels(); check('"Ecouter seul" coupe les autres', heard(l, 'Tel Opus'), fmt(l));
  await set(() => window.__castapp.mixer.solo(null));
  await set(() => window.__castapp.mixer.setMuted('Tel PCM', true));
  l = await levels(); check('muet par ecran', heard(l, 'Tel Opus', AP), fmt(l));
  await set(() => window.__castapp.mixer.setMuted('Tel PCM', false));

  const before = (await levels())['Tel PCM'];
  await set(() => window.__castapp.mixer.setVolume('Tel PCM', 0.25));
  const after = (await levels())['Tel PCM'];
  check('volume par ecran', after > before * 0.15 && after < before * 0.4, `${before.toFixed(3)} -> ${after.toFixed(3)}`);

  // le son suit l'ecran agrandi
  await set((name) => { const c = window.__castapp; c.mixer.setFollow(true); c.setFocus([...c.tiles.values()].find((t) => t.el.dataset.name === name).id); }, AP);
  l = await levels(); check('le son suit l\'ecran agrandi', heard(l, AP), fmt(l));
  await set(() => { window.__castapp.mixer.setFollow(false); window.__castapp.setFocus(null); });

  // panneau "Son" : une ligne par ecran, bouton sur la tuile
  await page.click('#mixBtn');
  const rows = await page.$$eval('#mixList li', (li) => li.map((x) => `${x.dataset.name}:${x.classList.contains('nosound') ? 'sans' : 'son'}`).sort());
  if (process.env.CASTAPP_SHOT) await page.screenshot({ path: process.env.CASTAPP_SHOT });
  check('panneau Son liste les ecrans', rows.length === 4 && rows.filter((r) => r.endsWith(':son')).length === 3, rows.join(', '));
  await page.click('#mixList li[data-name="Tel Opus"] [data-act="mute"]'); await sleep(500);
  l = await levels(); check('bouton muet du panneau', l['Tel Opus'] < 0.005, fmt(l));
  const volKept = await page.evaluate(() => JSON.parse(localStorage.getItem('castapp.mixer')).dev['Tel PCM'].vol);
  check('reglages memorises par nom d\'appareil', volKept === 0.25);

  // fenetre "Ecran principal" : muette
  const main = await browser.newPage();
  await main.goto(hub.dashboardUrl + '?view=main');
  await sleep(1500);
  check('fenetre Ecran principal sans son', await main.evaluate(() => window.__castapp.mixer.ctx === null && window.__castapp.mixer.tracks.size === 0));
  await main.close();

  // autre PC CastApp (src/sender.js) : video + son Opus
  let pcSender = null, pcTimer = null;
  await new Promise((resolve) => {
    pcSender = connectSender({ hosts: ['127.0.0.1'], port: hub.port, fingerprint: hub.fingerprint, pin: '424242' }, {
      name: 'PC bureau', onClose: resolve,
      onAccepted: () => {
        pcSender.audioConfig({ codec: 'opus', sampleRate: 48000, channels: 2 });
        let i = 0, j = 0;
        pcTimer = setInterval(() => {
          pcSender.send(4, opus[i++ % opus.length]);
          if (i % 4 === 0) { const k = j++ % frames.length; if (frames[k].config) pcSender.send(1, frames[k].config); pcSender.send(k % 15 === 0 ? 2 : 0, frames[k].frame); }
        }, 20);
        resolve();
      },
    });
  });
  await sleep(1500);
  l = await levels(); check('son d\'un autre PC entendu', l['PC bureau'] > 0.03, fmt(l));
  clearInterval(pcTimer); pcSender.close(); await sleep(500);

  // deconnexion : la piste disparait
  pcm.close(); await sleep(800);
  check('deconnexion : piste audio retiree', await page.evaluate(() => window.__castapp.mixer.tracks.size === 2));

  apV.kill(); apA.kill(); op.close(); silent.close();
  await browser.close(); await hub.close();
  const ok = results.every(Boolean);
  console.log(ok ? 'RESULTAT AUDIO: OK' : 'RESULTAT AUDIO: ECHEC');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
