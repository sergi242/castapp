'use strict';
// Test bout en bout : hub + 3 faux telephones + dashboard Chromium (Playwright) -> capture d'ecran.
const { spawn } = require('child_process');
const path = require('path');
const { createHub } = require('../src/server');
const { chromium } = require('playwright');

(async () => {
  const hub = createHub({ port: 18765, pin: '4242' });
  await hub.listen();
  const senders = [];
  const mk = (name, source, size, platform) => {
    const p = spawn('node', [path.join(__dirname, 'fake-sender.js'), '--name', name, '--source', source, '--size', size,
      '--pin', '4242', '--host', 'localhost:18765', '--platform', platform], { stdio: 'inherit' });
    senders.push(p); return p;
  };
  // mauvais PIN doit etre rejete
  const bad = spawn('node', [path.join(__dirname, 'fake-sender.js'), '--pin', '0000', '--host', 'localhost:18765'], { stdio: 'pipe' });
  const badCode = await new Promise((r) => bad.on('exit', r));
  console.log('mauvais PIN rejete (exit 2):', badCode === 2);

  mk('Pixel 8', 'testsrc2', '360x640', 'android');
  mk('Galaxy S23', 'smptebars', '360x800', 'android');
  mk('iPhone 15', 'mandelbrot', '390x844', 'ios');
  await new Promise((r) => setTimeout(r, 2500));

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('console', (m) => console.log('[page]', m.text()));
  await page.goto('http://localhost:18765/');
  const supported = await page.evaluate(async () => {
    if (!('VideoDecoder' in window)) return 'no VideoDecoder';
    const r = await VideoDecoder.isConfigSupported({ codec: 'avc1.42c01e' });
    return r.supported ? 'h264 ok' : 'h264 NON supporte';
  });
  console.log('WebCodecs:', supported);
  await page.waitForFunction(() => [...window.__castapp.tiles.values()].filter((t) => t.frames > 5).length === 3, null, { timeout: 15000 }).catch(() => {});
  const stats = await page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => ({ name: t.el.dataset.name, frames: t.frames, w: t.canvas.width, h: t.canvas.height })));
  console.log('tuiles (late-join + live):', JSON.stringify(stats));
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(__dirname, '..', '..', 'docs', 'dashboard.png') });

  // pixels distincts : hash de chaque canvas
  const hashes = await page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => {
    const d = t.ctx.getImageData(0, 0, t.canvas.width, t.canvas.height).data; let s = 0, nz = 0;
    for (let i = 0; i < d.length; i += 97) { s = (s * 31 + d[i]) >>> 0; if (d[i]) nz++; } return { s, nz };
  }));
  console.log('hashes:', JSON.stringify(hashes));

  // deconnexion d'un sender -> tuile retiree
  senders[0].kill();
  await page.waitForTimeout(1000);
  const remaining = await page.evaluate(() => window.__castapp.tiles.size);
  console.log('apres deconnexion, tuiles:', remaining);

  const ok = stats.length === 3 && stats.every((s) => s.frames > 5) && new Set(hashes.map((h) => h.s)).size === 3 && hashes.every((h) => h.nz > 100) && remaining === 2 && badCode === 2;
  console.log(ok ? 'RESULTAT: OK' : 'RESULTAT: ECHEC');
  senders.forEach((s) => s.kill()); await browser.close(); await hub.close();
  process.exit(ok ? 0 : 1);
})();
