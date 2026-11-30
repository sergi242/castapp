'use strict';
// Test bout en bout : hub + 3 faux telephones + dashboard Chromium (Playwright) -> capture d'ecran.
const { spawn } = require('child_process');
const path = require('path');
const { createHub } = require('../src/server');
const { chromium } = require('playwright');

(async () => {
  const hub = await createHub({ port: 18765, dashboardPort: 0, pin: '424242', dataDir: require('os').tmpdir() + '/castapp-test-' + process.pid });
  const { dashboardPort } = await hub.listen();
  const FP = hub.fingerprint;
  const senders = [];
  const mk = (name, source, size, platform) => {
    const p = spawn('node', [path.join(__dirname, 'fake-sender.js'), '--name', name, '--source', source, '--size', size,
      '--pin', '424242', '--fp', FP, '--host', 'localhost:18765', '--platform', platform], { stdio: 'inherit' });
    senders.push(p); return p;
  };
  // mauvais PIN doit etre rejete
  const bad = spawn('node', [path.join(__dirname, 'fake-sender.js'), '--pin', '000000', '--fp', FP, '--host', 'localhost:18765'], { stdio: 'pipe' });
  const badCode = await new Promise((r) => bad.on('exit', r));
  console.log('mauvais PIN rejete (exit 2):', badCode === 2);
  // faux hub (mauvaise empreinte epinglee) : le client doit refuser la connexion
  const mitm = spawn('node', [path.join(__dirname, 'fake-sender.js'), '--pin', '424242', '--fp', 'ab'.repeat(32), '--host', 'localhost:18765'], { stdio: 'pipe' });
  const mitmCode = await new Promise((r) => mitm.on('exit', r));
  console.log('mauvaise empreinte refusee (exit 1):', mitmCode === 1);
  // connexion non chiffree (ws://) refusee
  const plain = await new Promise((r) => { const W = require('ws'); const w = new W('ws://localhost:18765/ingest'); w.on('open', () => r('OUVERT')); w.on('error', () => r('refuse')); w.on('close', () => r('refuse')); });
  console.log('ws:// non chiffre refuse:', plain === 'refuse');
  // dashboard injoignable avec un Host/Origin etranger
  const evil = await new Promise((r) => { const u = new URL(hub.dashboardUrl); require('http').get({ host: u.hostname, port: u.port, path: '/', headers: { host: 'evil.example' } }, (res) => { res.resume(); r(res.statusCode); }).on('error', () => r('err')); });
  console.log('dashboard Host etranger bloque:', evil === 403 || evil === 'err');

  // verrouillage anti brute-force : 5 mauvais PIN -> meme le bon PIN est refuse temporairement
  for (let i = 0; i < 5; i++) await new Promise((r) => spawn('node', [path.join(__dirname, 'fake-sender.js'), '--pin', '999999', '--fp', FP, '--host', 'localhost:18765'], { stdio: 'pipe' }).on('exit', r));
  const locked = spawn('node', [path.join(__dirname, 'fake-sender.js'), '--pin', '424242', '--fp', FP, '--host', 'localhost:18765'], { stdio: 'pipe' });
  const lockedCode = await new Promise((r) => locked.on('exit', r));
  console.log('verrouillage apres 5 echecs (exit 2):', lockedCode === 2);
  await hub.resetLockouts();

  mk('Pixel 8', 'testsrc2', '360x640', 'android');
  mk('Galaxy S23', 'smptebars', '360x800', 'android');
  mk('iPhone 15', 'mandelbrot', '390x844', 'ios');
  await new Promise((r) => setTimeout(r, 2500));

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('console', (m) => console.log('[page]', m.text()));
  await page.goto(hub.dashboardUrl);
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

  const ok = stats.length === 3 && stats.every((s) => s.frames > 5) && new Set(hashes.map((h) => h.s)).size === 3 && hashes.every((h) => h.nz > 100) && remaining === 2 && badCode === 2 && mitmCode === 1 && plain === 'refuse' && lockedCode === 2 && (evil === 403 || evil === 'err');
  console.log(ok ? 'RESULTAT: OK' : 'RESULTAT: ECHEC');
  senders.forEach((s) => s.kill()); await browser.close(); await hub.close();
  process.exit(ok ? 0 : 1);
})();
