'use strict';
// Dashboard CastApp : une tuile <canvas> par appareil, decodage H.264 via WebCodecs.
const FLAG_CONFIG = 1, FLAG_KEY = 2;
const grid = document.getElementById('grid');
const tiles = new Map(); // id -> tile
const LINK_NAMES = { wifi: 'Wi-Fi', usb: 'USB', bluetooth: 'Bluetooth' };
const MAX_SCREENS = 16;
let focusId = null; // telephone agrandi (null = grille)

// tuile "+ Ajouter un ecran" : toujours en dernier dans la grille
const addTile = document.createElement('button');
addTile.type = 'button';
addTile.className = 'add-tile';
addTile.innerHTML = '<span class="plus">+</span><span>Ajouter un écran</span><small>Wi-Fi, USB, Bluetooth ou AirPlay</small>';
addTile.onclick = () => document.getElementById('infoBtn').click();
grid.appendChild(addTile);

function toggleFullscreen(el) {
  if (document.fullscreenElement === el) document.exitFullscreen(); else el.requestFullscreen?.();
}

function setFocus(id) {
  focusId = id;
  for (const t of tiles.values()) {
    t.el.classList.toggle('focused', t.id === id);
    t.el.querySelector('[data-act="focus"]').textContent = t.id === id ? 'Réduire' : 'Agrandir';
  }
  layout();
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && focusId !== null && !document.fullscreenElement) setFocus(null); });
let ws;

function codecFromConfig(buf) {
  // cherche le NAL SPS (type 7) dans le flux Annex-B -> avc1.PPCCLL
  for (let i = 0; i + 6 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      const h = i + (buf[i + 2] === 1 ? 3 : 4);
      if ((buf[h] & 0x1f) === 7) {
        const hex = (n) => n.toString(16).padStart(2, '0');
        return `avc1.${hex(buf[h + 1])}${hex(buf[h + 2])}${hex(buf[h + 3])}`;
      }
    }
  }
  return null;
}

function concat(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a, 0); o.set(b, a.length); return o; }

function makeTile(info) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.innerHTML = '<canvas width="2" height="2"></canvas><div class="wait">Connexion…</div><div class="label"></div>'
    + '<div class="tools">'
    + '<button type="button" data-act="focus" title="Agrandir dans la fenêtre (clic sur l\'écran)">Agrandir</button>'
    + '<button type="button" data-act="full" title="Plein écran (double-clic)">Plein écran</button>'
    + '<button type="button" data-act="kick" class="danger" title="Déconnecter ce téléphone">Déconnecter</button>'
    + '</div>';
  const canvas = el.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const t = { id: info.id, el, canvas, ctx, decoder: null, codec: null, config: null, gotKey: false, ts: 0, frames: 0 };
  let clickTimer = null;
  el.addEventListener('click', (e) => {
    const act = e.target.dataset?.act;
    if (act === 'kick') { ws.send(JSON.stringify({ type: 'kick', id: t.id })); return; }
    if (act === 'full') { toggleFullscreen(el); return; }
    if (act === 'focus') { setFocus(focusId === t.id ? null : t.id); return; }
    // clic simple = agrandir / reduire ; double-clic = plein ecran
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => setFocus(focusId === t.id ? null : t.id), 220);
  });
  el.addEventListener('dblclick', (e) => { if (e.target.dataset?.act) return; clearTimeout(clickTimer); toggleFullscreen(el); });
  grid.insertBefore(el, addTile);
  updateTile(t, info);
  return t;
}

function updateTile(t, info) {
  const label = t.el.querySelector('.label');
  label.textContent = info.name;
  if (info.transport) {
    const via = document.createElement('span');
    via.className = 'via';
    via.textContent = `· ${info.platform === 'ios-airplay' ? 'AirPlay' : (LINK_NAMES[info.transport] || info.transport)}`;
    label.appendChild(via);
  }
  t.el.dataset.transport = info.transport || '';
  t.el.dataset.name = info.name;
  t.rotation = info.rotation || 0;
  t.el.dataset.platform = info.platform;
  layout();
}

function resetDecoder(t) {
  try { t.decoder?.close(); } catch {}
  t.decoder = new VideoDecoder({
    output: (frame) => {
      // rotation (iOS envoie l'orientation a part) : on tourne dans le canvas, pas en CSS
      const r = t.rotation || 0, w = frame.displayWidth, h = frame.displayHeight;
      const cw = r % 180 ? h : w, ch = r % 180 ? w : h;
      if (t.canvas.width !== cw || t.canvas.height !== ch) { t.canvas.width = cw; t.canvas.height = ch; layout(); }
      t.ctx.save(); t.ctx.translate(cw / 2, ch / 2); t.ctx.rotate(r * Math.PI / 180);
      t.ctx.drawImage(frame, -w / 2, -h / 2); t.ctx.restore();
      frame.close();
      t.frames++;
      t.el.classList.add('live');
    },
    error: (e) => { console.warn('decoder', t.id, e); t.gotKey = false; t.codec = null; ws.send(JSON.stringify({ type: 'need-keyframe', id: t.id })); },
  });
  t.gotKey = false;
}

function onFrame(t, flags, data) {
  if (flags & FLAG_CONFIG) {
    const codec = codecFromConfig(data);
    // on compare les OCTETS du SPS/PPS (pas seulement le profil) : une rotation/resolution
    // differente garde le meme profil mais change le SPS.
    const same = t.config && t.config.length === data.length && t.config.every((b, i) => b === data[i]);
    t.config = data.slice();
    if (codec && (!same || !t.decoder || t.decoder.state !== 'configured')) {
      if (!t.decoder || t.decoder.state === 'closed') resetDecoder(t);
      t.decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' });
      t.codec = codec; t.gotKey = false;
    }
    return;
  }
  if (!t.decoder || t.decoder.state !== 'configured') return;
  const isKey = !!(flags & FLAG_KEY);
  if (isKey) t.gotKey = true;
  if (!t.gotKey) return;
  if (t.decoder.decodeQueueSize > 30 && !isKey) return; // on lache les images si le decodeur est en retard
  t.ts += 33333;
  try {
    t.decoder.decode(new EncodedVideoChunk({
      type: isKey ? 'key' : 'delta',
      timestamp: t.ts,
      data: isKey && t.config ? concat(t.config, data) : data,
    }));
  } catch (e) { console.warn('decode', e); }
}

function layout() {
  const n = tiles.size;
  if (focusId !== null && !tiles.has(focusId)) focusId = null;
  document.getElementById('count').textContent = `${n}/${MAX_SCREENS} écran${n > 1 ? 's' : ''}`;
  const canAdd = n < MAX_SCREENS;
  grid.classList.toggle('focus-mode', focusId !== null);

  if (focusId !== null) {
    // mode agrandi : le telephone choisi a gauche, les autres en colonne a droite
    const others = [...tiles.values()].filter((t) => t.id !== focusId);
    const rows = Math.max(1, others.length);
    addTile.hidden = true;
    grid.style.gridTemplateColumns = others.length ? 'minmax(0, 1fr) minmax(140px, 20%)' : 'minmax(0, 1fr)';
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    for (const t of tiles.values()) {
      const f = t.id === focusId;
      t.el.style.gridColumn = f ? '1' : '2';
      t.el.style.gridRow = f ? `1 / span ${rows}` : 'auto';
    }
    return;
  }

  // grille : telephones (portrait) + tuile d'ajout
  for (const t of tiles.values()) { t.el.style.gridColumn = ''; t.el.style.gridRow = ''; }
  addTile.hidden = !canAdd;
  addTile.classList.toggle('alone', n === 0);
  const cells = n + (canAdd ? 1 : 0) || 1;
  const cols = Math.ceil(Math.sqrt(cells));
  const rows = Math.ceil(cells / cols);
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
}

function connect() {
  ws = new WebSocket(`ws://${location.host}/view`);
  ws.binaryType = 'arraybuffer';
  const status = document.getElementById('status');
  ws.onopen = () => { status.textContent = 'en ligne'; status.className = 'pill on'; };
  ws.onclose = () => {
    status.textContent = 'hors ligne'; status.className = 'pill off';
    for (const t of tiles.values()) { try { t.decoder?.close(); } catch {} t.el.remove(); }
    tiles.clear(); layout();
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      if (m.type === 'sessions') { for (const s of m.list) if (!tiles.has(s.id)) tiles.set(s.id, makeTile(s)); layout(); }
      else if (m.type === 'add') { if (!tiles.has(m.session.id)) tiles.set(m.session.id, makeTile(m.session)); layout(); }
      else if (m.type === 'update') { const t = tiles.get(m.session.id); if (t) updateTile(t, m.session); }
      else if (m.type === 'remove') { const t = tiles.get(m.id); if (t) { try { t.decoder?.close(); } catch {} t.el.remove(); tiles.delete(m.id); layout(); } }
      return;
    }
    const dv = new DataView(ev.data);
    const t = tiles.get(dv.getUint32(0));
    if (t) onFrame(t, dv.getUint8(4), new Uint8Array(ev.data, 5));
  };
}

// --- dialogue "connecter un appareil"
const dlg = document.getElementById('info');
const $ = (id) => document.getElementById(id);
let lastQr = '', refreshTimer = null;

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  for (const k of kids) e.append(k);
  return e;
}

function showLink(id, name, list) {
  const p = $(id);
  p.className = 'link ' + (list.length ? 'on' : 'off');
  p.textContent = list.length ? `Liaison ${name} détectée : ${list.map((l) => l.ip).join(', ')}` : `Liaison ${name} : non détectée`;
}

function renderUsb(usb) {
  const ul = $('usbList');
  ul.replaceChildren();
  if (!usb.available) { ul.append(el('li', {}, el('span', { textContent: 'adb introuvable : installe Android SDK Platform-Tools (ou définis CASTAPP_ADB).' }))); return; }
  if (!usb.devices.length) { ul.append(el('li', {}, el('span', { textContent: 'Aucun téléphone branché avec le débogage USB.' }))); return; }
  for (const d of usb.devices) {
    const state = d.state === 'device' ? (d.reversed ? 'tunnel USB prêt' : 'préparation…')
      : d.state === 'unauthorized' ? 'accepte « Autoriser le débogage USB » sur le téléphone' : d.state;
    const btn = el('button', { type: 'button', textContent: 'Lancer CastApp', disabled: !(d.state === 'device' && d.reversed) });
    const msg = el('small');
    btn.onclick = async () => {
      btn.disabled = true; msg.textContent = 'ouverture…';
      const r = await (await fetch(`/api/usb/launch?serial=${encodeURIComponent(d.serial)}`, { method: 'POST' })).json().catch(() => ({ ok: false }));
      msg.textContent = r.ok ? 'ouvert : appuie sur « Démarrer le partage »' : (r.error || 'échec');
      btn.disabled = false;
    };
    ul.append(el('li', {}, el('span', {}, d.model, ' ', el('small', { textContent: state })), msg, btn));
  }
}

async function refreshInfo() {
  const i = await (await fetch('/api/info')).json();
  if (i.qrText !== lastQr) { $('qr').src = i.qr; lastQr = i.qrText; }
  $('pin').textContent = i.pin;
  $('mIp').textContent = i.links.map((l) => `${l.ip} (${LINK_NAMES[l.transport]})`).join(', ') || 'aucune';
  $('mCode').textContent = i.fingerprint.match(/.{4}/g).join(' ');
  const addr = $('addr');
  addr.replaceChildren(...(i.links.length ? i.links : [{ ip: 'localhost', transport: 'wifi' }])
    .map((l) => el('code', { textContent: `${l.ip}:${i.port} (${LINK_NAMES[l.transport]})` })));
  showLink('usbLink', 'USB', i.links.filter((l) => l.transport === 'usb'));
  showLink('btLink', 'Bluetooth', i.links.filter((l) => l.transport === 'bluetooth'));
  renderUsb(i.usb);
  renderAirPlay(i.airplay);
}

// --- recopie AirPlay (UxPlay) : bouton on/off + recepteurs "CastApp-1", "CastApp-2", ...
const apBtn = $('airplayBtn');
function renderAirPlay(a) {
  if (!a) return;
  apBtn.setAttribute('aria-pressed', String(a.enabled));
  apBtn.textContent = `Recopie AirPlay : ${a.enabled ? 'on' : 'off'}`;
  apBtn.disabled = !a.available && !a.enabled;
  apBtn.title = a.available ? "Recevoir la « Recopie de l'écran » d'un iPhone, sans app" : a.error;
  const st = $('apState');
  st.className = 'link ' + (a.enabled ? 'on' : 'off');
  st.textContent = !a.available ? `${a.error} : installe UxPlay ${a.minVersion}+ (voir README).`
    : a.enabled ? `Actif (UxPlay ${a.version}) : ${a.receivers.filter((r) => !r.busy).length} récepteur(s) libre(s)` : 'Désactivé : clique « Recopie AirPlay » en haut.';
  const failed = (a.enabled ? a.receivers : []).filter((r) => r.error);
  if (failed.length) { st.className = 'link off'; st.textContent = `UxPlay s'arrête en boucle (${failed.map((r) => r.name).join(', ')}) : ${failed[0].error}`; }
  $('apNames').replaceChildren(...(a.enabled ? a.receivers : []).map((r) => el('code', { textContent: r.name + (r.busy ? ' (occupé)' : '') })));
  $('apPin').textContent = a.enabled ? a.pin : '----';
}
apBtn.onclick = async () => {
  apBtn.disabled = true;
  const on = apBtn.getAttribute('aria-pressed') !== 'true';
  const r = await (await fetch(`/api/airplay?on=${on ? 1 : 0}`, { method: 'POST' })).json().catch(() => null);
  if (r?.airplay) renderAirPlay(r.airplay); else apBtn.disabled = false;
};
fetch('/api/info').then((r) => r.json()).then((i) => renderAirPlay(i.airplay)).catch(() => {});

for (const b of document.querySelectorAll('.tabs button')) {
  b.onclick = () => {
    for (const o of document.querySelectorAll('.tabs button')) o.setAttribute('aria-selected', String(o === b));
    for (const s of document.querySelectorAll('[data-pane]')) s.hidden = s.dataset.pane !== b.dataset.tab;
  };
}

$('infoBtn').onclick = async () => {
  await refreshInfo();
  dlg.showModal();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => refreshInfo().catch(() => {}), 2000);
};
dlg.addEventListener('close', () => clearInterval(refreshTimer));

if (!('VideoDecoder' in window)) {
  const e = document.getElementById('empty');
  e.innerHTML = '<p>Ce navigateur ne supporte pas WebCodecs. Utilise Chrome/Edge/Chromium récent.</p>';
  e.classList.remove('hidden');
}
// expose pour les tests
window.__castapp = { tiles, setFocus, get focusId() { return focusId; } };
layout();
connect();
