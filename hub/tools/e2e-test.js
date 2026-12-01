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
  // action USB : refusee sans Origin du dashboard (une page web tierce ne peut pas lancer d'app)
  const launch = await new Promise((r) => { const u = new URL(hub.dashboardUrl); const q = require('http').request({ method: 'POST', host: u.hostname, port: u.port, path: '/api/usb/launch?serial=x', headers: { origin: 'http://evil.example' } }, (res) => { res.resume(); r(res.statusCode); }); q.on('error', () => r('err')); q.end(); });
  console.log('lancement USB sans Origin du dashboard refuse:', launch === 403);
  // /api/info : liaisons classees (wifi/usb/bluetooth)
  const info = await (await fetch(hub.dashboardUrl + 'api/info')).json();
  const linksOk = Array.isArray(info.links) && info.links.every((l) => ['wifi', 'usb', 'bluetooth'].includes(l.transport)) && typeof info.usb?.available === 'boolean';
  console.log('liaisons:', JSON.stringify(info.links), 'ok:', linksOk);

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
  const stats = await page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => ({ name: t.el.dataset.name, via: t.el.dataset.transport, frames: t.frames, w: t.canvas.width, h: t.canvas.height })));
  // connexions via localhost = meme chemin que le tunnel ADB -> liaison "usb"
  const viaOk = stats.every((s) => s.via === 'usb');
  console.log('tuiles (late-join + live):', JSON.stringify(stats));
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(__dirname, '..', '..', 'docs', 'dashboard.png') });

  // pixels distincts : hash de chaque canvas
  const hashes = await page.evaluate(() => [...window.__castapp.tiles.values()].map((t) => {
    const d = t.ctx.getImageData(0, 0, t.canvas.width, t.canvas.height).data; let s = 0, nz = 0;
    for (let i = 0; i < d.length; i += 97) { s = (s * 31 + d[i]) >>> 0; if (d[i]) nz++; } return { s, nz };
  }));
  console.log('hashes:', JSON.stringify(hashes));

  // tuile "Ajouter un ecran" presente ; mode agrandi : 1 telephone en grand, les autres en colonne
  const addOk = await page.evaluate(() => { const a = document.querySelector('.add-tile'); return !!a && !a.hidden; });
  const firstId = await page.evaluate(() => [...window.__castapp.tiles.keys()][0]);
  await page.click(`.tile[data-name="${stats[0].name}"] [data-act="focus"]`, { force: true });
  await page.waitForTimeout(400);
  const focus = await page.evaluate((id) => {
    const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
    const ts = [...window.__castapp.tiles.values()];
    const big = ts.find((t) => t.id === id), others = ts.filter((t) => t.id !== id);
    return { id: window.__castapp.focusId, big: area(big.el), maxOther: Math.max(...others.map((t) => area(t.el))), addHidden: document.querySelector('.add-tile').hidden };
  }, firstId);
  await page.screenshot({ path: path.join(__dirname, '..', '..', 'docs', 'dashboard-focus.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const unfocused = await page.evaluate(() => window.__castapp.focusId === null);
  const focusOk = addOk && focus.id === firstId && focus.big > 4 * focus.maxOther && focus.addHidden && unfocused;
  console.log('ajout + agrandir/reduire:', focusOk, JSON.stringify(focus));

  // fenetre "ecran principal" : une seule source affichee, bascule depuis le dashboard (touche 2)
  const mainPage = await browser.newPage({ viewport: { width: 960, height: 540 } });
  await mainPage.goto(hub.dashboardUrl + '?view=main');
  const shown = () => mainPage.evaluate(() => {
    const ts = [...window.__castapp.tiles.values()].filter((t) => !t.el.hidden);
    return { n: ts.length, id: ts[0]?.id, frames: ts[0]?.frames || 0, program: window.__castapp.programId };
  });
  await mainPage.waitForFunction(() => { const t = window.__castapp.tiles.get(window.__castapp.programId); return t && t.frames > 3; }, null, { timeout: 10000 }).catch(() => {});
  const before = await shown();
  const ids = await page.evaluate(() => [...window.__castapp.tiles.keys()]);
  await page.keyboard.press('2');
  await mainPage.waitForFunction((id) => { const t = window.__castapp.tiles.get(id); return window.__castapp.programId === id && t.frames > 3; }, ids[1], { timeout: 10000 }).catch(() => {});
  const after = await shown();
  const markOk = await page.evaluate((id) => document.querySelector('.tile.program') === window.__castapp.tiles.get(id).el, ids[1]);
  await mainPage.screenshot({ path: path.join(__dirname, '..', '..', 'docs', 'main-screen.png') });
  const mainOk = before.n === 1 && before.id === ids[0] && before.frames > 3 && after.n === 1 && after.id === ids[1] && after.frames > 3 && markOk;
  console.log('ecran principal + bascule:', mainOk, JSON.stringify({ before, after, markOk }));
  await page.keyboard.press('1');
  await mainPage.close();

  // deconnexion d'un sender -> tuile retiree
  senders[0].kill();
  await page.waitForTimeout(1000);
  const remaining = await page.evaluate(() => window.__castapp.tiles.size);
  console.log('apres deconnexion, tuiles:', remaining);

  console.log('liaison affichee sur les tuiles (usb):', viaOk);
  const ok = mainOk && focusOk && viaOk && linksOk && launch === 403 && stats.length === 3 && stats.every((s) => s.frames > 5) && new Set(hashes.map((h) => h.s)).size === 3 && hashes.every((h) => h.nz > 100) && remaining === 2 && badCode === 2 && mitmCode === 1 && plain === 'refuse' && lockedCode === 2 && (evil === 403 || evil === 'err');
  console.log(ok ? 'RESULTAT: OK' : 'RESULTAT: ECHEC');
  senders.forEach((s) => s.kill()); await browser.close(); await hub.close();
  process.exit(ok ? 0 : 1);
})();
