'use strict';
// Ecran Android par USB sans application, sans telephone : un faux "adb" (ce fichier, lance avec --fake-adb)
// imite "devices", "wm size" et "exec-out screenrecord" (flux H.264 continu de ffmpeg, sans AUD).
const { spawn } = require('child_process');
const os = require('os');

if (process.argv.includes('--fake-adb')) {
  const a = process.argv.slice(process.argv.indexOf('--fake-adb') + 1);
  if (a[0] === 'devices') console.log('List of devices attached\nFAKE123 device product:x model:Faux_Pixel device:x');
  else if (a.includes('wm')) console.log('Physical size: 1080x2400');
  else if (a.includes('screenrecord')) {
    const size = a[a.indexOf('--size') + 1];
    // 3 s puis fin, comme la limite de 3 minutes de screenrecord
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=20`, '-t', '3', '-c:v', 'libx264', '-profile:v', 'high',
      '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-preset', 'ultrafast', '-g', '200', '-x264-params', 'repeat-headers=1', '-f', 'h264', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
    ff.stdout.pipe(process.stdout);
    process.on('exit', () => ff.kill());
  }
} else {
  const { createHub } = require('../src/server');
  const { createAnnexBParser, fitSize } = require('../src/adbmirror');
  const { chromium } = require('playwright');
  const WebSocket = require('ws');
  const results = [];
  const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  (async () => {
    check('taille adaptee au telephone', JSON.stringify(fitSize(1216, 2688)) === '{"width":864,"height":1920}' && fitSize(720, 1280).width === 720);

    // decoupage : memes images quelle que soit la taille des morceaux recus
    const h264 = await new Promise((resolve) => {
      const ff = spawn('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x640:rate=20', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-g', '20', '-x264-params', 'repeat-headers=1', '-f', 'h264', '-']);
      const c = []; ff.stdout.on('data', (d) => c.push(d)); ff.on('close', () => resolve(Buffer.concat(c)));
    });
    const parse = (step) => { const aus = []; const p = createAnnexBParser((x) => aus.push(x)); for (let i = 0; i < h264.length; i += step) p.push(h264.subarray(i, i + step)); p.flush(); return aus; };
    const small = parse(7), big = parse(65536);
    const frames = big.filter((x) => x.frame);
    check('decoupage H.264 continu', frames.length === 40 && frames.filter((x) => x.key).length === 2 && small.filter((x) => x.frame).length === 40
      && Buffer.concat(frames.map((x) => x.frame)).equals(Buffer.concat(small.filter((x) => x.frame).map((x) => x.frame))), `(${frames.length} images)`);

    const hub = await createHub({ port: 18805, dashboardPort: 0, pin: '424242', dataDir: `${os.tmpdir()}/castapp-usb-test-${process.pid}`,
      discovery: { enabled: false, port: 0 }, usb: { adbPath: process.execPath, adbArgs: [__filename, '--fake-adb'], interval: 1000 } });
    await hub.listen();
    await sleep(1500);
    const origin = new URL(hub.dashboardUrl).origin;
    const mirror = (on, o = origin) => fetch(`${hub.dashboardUrl}api/usb/mirror?serial=FAKE123&on=${on}`, { method: 'POST', headers: { origin: o } });
    check('capture refusee depuis une autre page web', (await mirror(1, 'http://evil.example')).status === 403 && hub.sessions.size === 0);

    const browser = await chromium.launch({ args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.goto(hub.dashboardUrl);
    // bouton du dashboard
    await page.click('#infoBtn'); await page.click('.tabs button[data-tab="usb"]');
    await page.click('#usbList [data-act="mirror"]');
    const tile = () => page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => ({ f: t.frames, w: t.canvas.width, h: t.canvas.height, p: t.el.dataset.platform, n: t.el.dataset.name, id: t.id })));
    await sleep(2500);
    const a = (await tile())[0];
    check('ecran affiche sans application', a && a.p === 'android-adb' && a.n === 'Faux Pixel' && a.w === 864 && a.h === 1920 && a.f > 10, JSON.stringify(a));
    await sleep(3500); // fin des 3 s -> relance
    const b = (await tile())[0];
    check('relance automatique en fin de capture (meme tuile)', b && b.id === a.id && b.f > a.f + 20, `(${a?.f} -> ${b?.f})`);

    const late = await new Promise((resolve) => { const v = new WebSocket(hub.dashboardUrl.replace('http', 'ws') + 'view'); let n = 0, k = 0; v.on('message', (m, bin) => { if (bin) { n++; if (m[4] & 2) k++; } }); setTimeout(() => { v.close(); resolve({ n, k }); }, 400); });
    check('dashboard ouvert en cours de route : image cle + suite', late.n > 5 && late.k >= 1, JSON.stringify(late));

    await mirror(0); await sleep(500);
    check('arret : tuile retiree', (await tile()).length === 0 && hub.sessions.size === 0);

    await browser.close(); await hub.close();
    const ok = results.every(Boolean);
    console.log(ok ? 'RESULTAT USB: OK' : 'RESULTAT USB: ECHEC');
    process.exit(ok ? 0 : 1);
  })().catch((e) => { console.error(e); process.exit(1); });
}
