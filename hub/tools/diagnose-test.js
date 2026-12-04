'use strict';
// Test de "Verifier ce PC" (sans rien modifier sur la machine) et de la connexion des telephones sans scan.
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const { createHub } = require('../src/server');
const { evaluate, firewallScript } = require('../src/diagnose');
const { discoverHubs, verifyCode } = require('../src/discovery');

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HUB = 'C:\\Program Files\\CastApp\\CastApp.exe';
const UX = 'C:\\Program Files\\CastApp\\resources\\uxplay\\uxplay.exe';
// releve d'un vrai PC : iPhone repris par libusb, aucun composant Apple, Wi-Fi "Public", regle UxPlay limitee au profil Prive
const SNAP = {
  usb: [{ name: 'iPhone (Composite Parent)', provider: 'libusb-win32', inf: 'oem69.inf' }],
  services: [],
  adapters: [
    { name: 'Wi-Fi 2', desc: 'Realtek RTL8852BE WiFi 6 802.11ax PCIe Adapter', ip: '192.168.1.136', profile: 'Public' },
    { name: 'VMware Network Adapter VMnet8', desc: 'VMware Virtual Ethernet Adapter for VMnet8', ip: '192.168.32.1', profile: '' },
    { name: 'Ethernet', desc: 'Realtek PCIe GbE', ip: '169.254.136.252', profile: '' },
  ],
  rules: [{ program: UX, name: 'UxPlay (CastApp)', action: 'Allow', profile: 'Private', enabled: true, direction: 'Inbound' }],
};
const byId = (list) => Object.fromEntries(list.map((c) => [c.id, c]));

(async () => {
  let c = byId(evaluate(SNAP, { hubExe: HUB, uxplay: UX, adb: null }));
  check('pare-feu : CastApp sans regle -> bloque', c['firewall-hub'].ok === false && !!c['firewall-hub'].fix);
  check('pare-feu : regle AirPlay "Prive" insuffisante en profil Public', c['firewall-airplay'].ok === false && /Public/.test(c['firewall-airplay'].detail));
  check('pilote iPhone remplace detecte, retrait avec confirmation', c['iphone-driver'].ok === false && /oem69\.inf/.test(c['iphone-driver'].detail) && /iPhoneMirror/.test(c['iphone-driver'].fix.confirm));
  check('composants Apple manquants -> telechargement propose', c['apple-support'].ok === false && /Télécharger/.test(c['apple-support'].fix.label));
  check('partage iPhone non detecte, adb manquant -> telechargement', c['iphone-tether'].ok === false && c.adb.ok === false && !!c.adb.fix);

  const good = {
    usb: [{ name: 'Apple Mobile Device USB Composite Device', provider: 'Apple, Inc.', inf: 'oem12.inf' }], services: [{ name: 'Apple Mobile Device Service', running: true }],
    adapters: [{ name: 'Ethernet 3', desc: 'Apple Mobile Device Ethernet', ip: '172.20.10.2', profile: 'Public' }],
    rules: [HUB, UX].map((p) => ({ program: p.toUpperCase(), action: 'Allow', profile: 'Any', enabled: true, direction: 'Inbound' })),
  };
  c = byId(evaluate(good, { hubExe: HUB, uxplay: UX, adb: 'adb.exe' }));
  check('PC correct : aucun point en echec', Object.values(c).every((x) => x.ok !== false && !x.fix), Object.values(c).filter((x) => x.ok === false).map((x) => x.id).join());
  // « Appareils Apple » du Microsoft Store : aucun service Windows (releve d'un vrai PC, iPhone en partage de connexion)
  const store = { ...good, services: [], appx: ['AppleInc.AppleDevices'], processes: ['AppleMobileDeviceHelper', 'AppleMobileDeviceLauncher', 'AppleMobileDeviceProcess'] };
  const s = byId(evaluate(store, { hubExe: HUB, uxplay: UX, adb: 'a' }));
  check('Appareils Apple (Store) reconnu sans service Windows', s['apple-support'].ok === true && !s['apple-support'].fix && s['apple-support'].detail === '');
  check('chaque preuve suffit seule : paquet, processus, carte reseau Apple', [
    { ...store, processes: [], adapters: [] }, { ...store, appx: [], adapters: [] }, { ...store, appx: [], processes: [] },
  ].every((x) => byId(evaluate(x, { hubExe: HUB, uxplay: UX, adb: 'a' }))['apple-support'].ok === true));
  const idle = byId(evaluate({ ...store, processes: [], adapters: [] }, { hubExe: HUB, uxplay: UX, adb: 'a' }))['apple-support'];
  check('installe mais pas lance : conseil d\'ouvrir Appareils Apple', /Ouvre « Appareils Apple »/.test(idle.detail));
  check('partage iPhone actif : dit ce qui marche par le cable', s['iphone-tether'].ok === true && /Recopie de l’écran/.test(s['iphone-tether'].detail) && /TestFlight/.test(s['iphone-tether'].detail));
  const blocked = { ...good, rules: [...good.rules, { program: HUB, action: 'Block', profile: 'Public', enabled: true, direction: 'Inbound' }] };
  check('une regle "Bloquer" est signalee', byId(evaluate(blocked, { hubExe: HUB, uxplay: UX, adb: 'a' }))['firewall-hub'].ok === false);
  const fw = firewallScript('Test', "C:\\x'y\\CastApp.exe", [{ proto: 'TCP', ports: 8765 }]);
  check('regles creees limitees au reseau local, chemin echappe', /-RemoteAddress LocalSubnet/.test(fw) && /x''y/.test(fw) && /-LocalPort 8765/.test(fw));

  // ---------- API du dashboard + connexion d'un telephone sans scan
  const fixed = [], asked = [];
  let allow = true;
  const hub = await createHub({
    port: 18795, dashboardPort: 0, pin: '424242', usb: false, dataDir: `${os.tmpdir()}/castapp-diag-test-${process.pid}`,
    discovery: { port: 18797, enabled: true },
    diagnostics: { run: async () => ({ supported: true, checks: [] }), fix: async (id) => { fixed.push(id); return { ok: true }; } },
    approve: async (info) => { asked.push(info); return allow; },
  });
  await hub.listen();
  const post = (p, origin) => fetch(hub.dashboardUrl + p, { method: 'POST', headers: origin ? { origin } : {} });
  const evil = await post('api/fix?id=firewall-hub', 'http://evil.example');
  const get = await fetch(hub.dashboardUrl + 'api/fix?id=firewall-hub');
  check('reparation refusee depuis une autre page web et en GET', evil.status === 403 && get.status === 403 && fixed.length === 0);
  const ok = await post('api/fix?id=firewall-hub', new URL(hub.dashboardUrl).origin);
  check('reparation acceptee depuis le dashboard', ok.status === 200 && fixed.join() === 'firewall-hub');

  const found = await discoverHubs({ port: 18797, timeoutMs: 800, extraTargets: ['127.0.0.1'] });
  const me = found.find((h) => h.fingerprint === hub.fingerprint);
  check('telephone : le PC est trouve avec son code', !!me && me.code === verifyCode(hub.fingerprint) && me.port === 18795);
  // vecteur partage avec les apps (Discovery.kt / Discovery.swift) : meme code pour la meme empreinte
  check('code de verification : vecteur de reference', verifyCode('0a1b2c3d4e5f' + '0'.repeat(52)) === '0A1B 2C3D');

  const phone = (platform) => new Promise((resolve) => {
    const ws = new WebSocket('wss://127.0.0.1:18795/ingest', { rejectUnauthorized: false });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', name: 'Tel sans scan', platform, width: 1, height: 1, pin: '' })));
    ws.on('message', (m) => resolve({ ws, msg: JSON.parse(m.toString()) }));
    ws.on('error', () => resolve({ ws, msg: { type: 'error' } }));
  });
  const a = await phone('android');
  check('Android sans PIN accepte apres "Autoriser"', a.msg.type === 'accepted' && asked.at(-1).pinless === true && asked.at(-1).code === verifyCode(hub.fingerprint));
  a.ws.close(); await sleep(200);
  allow = false;
  const i = await phone('ios');
  check('iPhone sans PIN refuse sur le PC', i.msg.type === 'rejected' && hub.sessions.size === 0);
  const again = await phone('ios');
  check('apres un refus : nouvelle demande bloquee', again.msg.type === 'rejected' && /Refusé récemment/.test(again.msg.reason) && asked.length === 2);
  const other = await phone('other');
  check('autre plateforme : PIN toujours exige', other.msg.reason === 'PIN invalide', other.msg.reason);

  await hub.close();
  const good2 = results.every(Boolean);
  console.log(good2 ? 'RESULTAT DIAGNOSTIC: OK' : 'RESULTAT DIAGNOSTIC: ECHEC');
  process.exit(good2 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
