'use strict';
// Dashboard CastApp : une tuile <canvas> par appareil, decodage H.264 via WebCodecs.
const FLAG_CONFIG = 1, FLAG_KEY = 2, FLAG_AUDIO = 4;
const grid = document.getElementById('grid');
const tiles = new Map(); // id -> tile
const LINK_NAMES = { wifi: 'Wi-Fi', usb: 'USB', bluetooth: 'Bluetooth' };
const MAX_SCREENS = 16;
let focusId = null; // telephone agrandi (null = grille)
// "Ecran principal" : une source choisie (partagee par le hub entre toutes les fenetres).
// ?view=main = fenetre d'affichage (projecteur / 2e ecran) : seule la source principale, en grand.
const MAIN = new URLSearchParams(location.search).get('view') === 'main';
let programId = null;
if (MAIN) { document.body.classList.add('main-view'); document.title = 'CastApp — Écran principal'; }
const IS_ELECTRON = /Electron/.test(navigator.userAgent);
// son : seule la fenetre principale du dashboard joue (la fenetre "Ecran principal" reste muette, sinon double son)
Mixer.setEnabled(!MAIN);
Mixer.setSelectedProvider(() => focusId ?? programId);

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
  Mixer.refresh(); // option "le son suit l'ecran agrandi"
}

document.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, textarea, dialog[open]')) return;
  if (e.key === 'Escape' && focusId !== null && !document.fullscreenElement) setFocus(null);
  // bascule de l'ecran principal : 1..9 = source n, fleches = precedente / suivante
  const ids = [...tiles.keys()];
  if (/^[1-9]$/.test(e.key) && ids[Number(e.key) - 1] !== undefined) sendProgram(ids[Number(e.key) - 1]);
  else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && ids.length) {
    const i = ids.indexOf(programId), d = e.key === 'ArrowRight' ? 1 : -1;
    sendProgram(ids[((i < 0 ? 0 : i + d) + ids.length) % ids.length]);
  } else if (MAIN && (e.key === 'f' || e.key === 'F11')) { e.preventDefault(); toggleFullscreen(document.documentElement); }
});

function sendProgram(id) { if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'program', id })); }

function applyProgram(id) {
  const prev = programId;
  programId = id;
  for (const t of tiles.values()) {
    t.el.classList.toggle('program', t.id === id);
    const b = t.el.querySelector('[data-act="program"]');
    b.textContent = t.id === id ? '● Principal' : 'Principal';
    b.setAttribute('aria-pressed', String(t.id === id));
  }
  // fenetre principale : on ne decode que la source affichee -> nouvelle source = attendre une image cle
  if (MAIN && id !== prev) {
    const t = tiles.get(id);
    if (t) {
      if (t.pendingConfig) { onFrame(t, FLAG_CONFIG, t.pendingConfig); t.pendingConfig = null; }
      t.gotKey = false;
      ws?.send(JSON.stringify({ type: 'need-keyframe', id }));
    }
  }
  renderSourceBar();
  layout();
  Mixer.refresh();
}

// barre des sources (fenetre principale) : clic = basculer
const sourceBar = document.createElement('nav');
sourceBar.className = 'source-bar';
if (MAIN) document.body.appendChild(sourceBar);
function renderSourceBar() {
  if (!MAIN) return;
  sourceBar.replaceChildren(...[...tiles.values()].map((t, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = `${i + 1}. ${t.el.dataset.name}`;
    b.setAttribute('aria-pressed', String(t.id === programId));
    b.onclick = () => sendProgram(t.id);
    return b;
  }));
}
let idleTimer = null;
if (MAIN) {
  const wake = () => { document.body.classList.remove('idle'); clearTimeout(idleTimer); idleTimer = setTimeout(() => document.body.classList.add('idle'), 2500); };
  document.addEventListener('mousemove', wake); wake();
  document.addEventListener('dblclick', () => toggleFullscreen(document.documentElement));
}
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
    + '<button type="button" data-act="program" aria-pressed="false" title="Afficher sur l\'écran principal (touches 1-9, ← →)">Principal</button>'
    + '<button type="button" data-act="focus" title="Agrandir dans la fenêtre (clic sur l\'écran)">Agrandir</button>'
    + '<button type="button" data-act="full" title="Plein écran (double-clic)">Plein écran</button>'
    + '<button type="button" data-act="relay" title="Envoyer cet écran vers une télé (CastApp TV)">📺 Télé</button>'
    + '<button type="button" data-act="mute" hidden title="Couper / remettre le son de cet écran">🔊</button>'
    + '<button type="button" data-act="kick" class="danger" title="Déconnecter ce téléphone">Déconnecter</button>'
    + '</div>';
  const canvas = el.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const t = { id: info.id, el, canvas, ctx, decoder: null, codec: null, config: null, gotKey: false, ts: 0, frames: 0 };
  let clickTimer = null;
  el.addEventListener('click', (e) => {
    const act = e.target.dataset?.act;
    if (act === 'kick') { ws.send(JSON.stringify({ type: 'kick', id: t.id })); return; }
    if (act === 'program') { sendProgram(t.id); return; }
    if (act === 'relay') { if (t.relay?.state === 'on' || t.relay?.state === 'connecting') stopRelay(t); else chooseTv(t); return; }
    if (act === 'mute') { const n = t.el.dataset.name; Mixer.setMuted(n, !Mixer.device(n).muted); return; }
    if (MAIN) return;
    if (act === 'full') { toggleFullscreen(el); return; }
    if (act === 'focus') { setFocus(focusId === t.id ? null : t.id); return; }
    // clic simple = agrandir / reduire ; double-clic = plein ecran
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => setFocus(focusId === t.id ? null : t.id), 220);
  });
  el.addEventListener('dblclick', (e) => { if (MAIN || e.target.dataset?.act) return; clearTimeout(clickTimer); toggleFullscreen(el); });
  grid.insertBefore(el, addTile);
  updateTile(t, info);
  return t;
}

// --- relais vers une tele CastApp TV : choix de la tele, puis envoi (la tele demande l'autorisation a la telecommande)
async function stopRelay(t) { await fetch(`/api/relay/stop?id=${t.id}`, { method: 'POST' }).catch(() => {}); }

async function chooseTv(t) {
  const dlg = document.getElementById('tvDlg'), list = document.getElementById('tvList'), msg = document.getElementById('tvMsg');
  list.replaceChildren(); msg.textContent = 'Recherche des télés sur le réseau…';
  if (!dlg.open) dlg.showModal();
  const r = await (await fetch('/api/relay/tvs')).json().catch(() => null);
  const tvs = r?.tvs || [];
  msg.textContent = tvs.length
    ? `Envoyer « ${t.el.dataset.name} » vers :`
    : 'Aucune télé trouvée. Ouvre CastApp TV sur la télé (même Wi-Fi que ce PC), puis réessaie.';
  for (const tv of tvs) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = 'Envoyer';
    b.onclick = async () => {
      b.disabled = true;
      const res = await (await fetch(`/api/relay/start?id=${t.id}&fp=${tv.fingerprint}`, { method: 'POST' })).json().catch(() => null);
      if (res?.ok) dlg.close(); else { msg.textContent = res?.error || 'Échec'; b.disabled = false; }
    };
    const n = document.createElement('span');
    n.textContent = `${tv.name.replace(/^TV /, '')} · code ${tv.code}`;
    li.append(n, b); list.append(li);
  }
  if (tvs.length) msg.textContent += ' (accepte ensuite à la télécommande)';
}
document.getElementById('tvClose').onclick = () => document.getElementById('tvDlg').close();

function updateTile(t, info) {
  const label = t.el.querySelector('.label');
  label.textContent = info.name;
  if (info.transport) {
    const via = document.createElement('span');
    via.className = 'via';
    via.textContent = `· ${info.platform === 'ios-airplay' ? 'AirPlay' : info.platform === 'android-adb' ? 'USB sans app' : info.platform === 'pc' ? `PC · ${LINK_NAMES[info.transport] || info.transport}` : (LINK_NAMES[info.transport] || info.transport)}`;
    label.appendChild(via);
  }
  t.relay = info.relay || null;
  if (t.relay) {
    const r = document.createElement('span');
    r.className = 'via';
    r.textContent = t.relay.state === 'on' ? `· 📺 ${t.relay.name}` : t.relay.state === 'connecting' ? `· 📺 ${t.relay.name} : autorise sur la télé…` : `· 📺 ${t.relay.error}`;
    label.appendChild(r);
  }
  const rb = t.el.querySelector('[data-act="relay"]');
  rb.textContent = t.relay && t.relay.state !== 'error' ? '📺 Arrêter' : '📺 Télé';
  t.el.dataset.transport = info.transport || '';
  t.el.dataset.name = info.name;
  t.rotation = info.rotation || 0;
  t.el.dataset.platform = info.platform;
  Mixer.rename(t.id, info.name);
  renderSourceBar();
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
  if (MAIN && t.id !== programId) { if (flags & FLAG_CONFIG) t.pendingConfig = data.slice(); return; } // pas affichee : on ne decode pas
  if (flags & FLAG_CONFIG) {
    const codec = codecFromConfig(data);
    // on compare les OCTETS du SPS/PPS (pas seulement le profil) : une rotation/resolution
    // differente garde le meme profil mais change le SPS.
    const same = t.config && t.config.length === data.length && t.config.every((b, i) => b === data[i]);
    t.config = data.slice();
    if (codec && (!same || !t.decoder || t.decoder.state !== 'configured')) {
      if (!t.decoder || t.decoder.state === 'closed') resetDecoder(t);
      // PC (1080p) : decodage materiel si dispo ; telephones : logiciel (latence la plus faible)
      t.decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: t.el.dataset.platform === 'pc' ? 'no-preference' : 'prefer-software' });
      t.codec = codec; t.gotKey = false;
    }
    return;
  }
  if (!t.decoder || t.decoder.state !== 'configured') return;
  const isKey = !!(flags & FLAG_KEY);
  if (isKey) t.gotKey = true;
  if (!t.gotKey) return;
  // on lache les images si le decodeur est en retard... sauf en AirPlay : l'iPhone n'envoie qu'une image cle,
  // toute image P perdue abimerait l'affichage (vert, bavures) jusqu'a la fin de la recopie
  if (t.decoder.decodeQueueSize > 30 && !isKey && !['ios-airplay', 'android-adb'].includes(t.el.dataset.platform)) return;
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

  if (MAIN) {
    // fenetre principale : uniquement la source principale, plein cadre
    addTile.hidden = true;
    grid.style.gridTemplateColumns = 'minmax(0, 1fr)'; grid.style.gridTemplateRows = 'minmax(0, 1fr)';
    for (const t of tiles.values()) { t.el.hidden = t.id !== programId; t.el.style.gridColumn = ''; t.el.style.gridRow = ''; }
    document.getElementById('empty').classList.toggle('hidden', programId !== null && tiles.has(programId));
    return;
  }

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
    for (const t of tiles.values()) { try { t.decoder?.close(); } catch {} t.el.remove(); Mixer.remove(t.id); }
    tiles.clear(); programId = null; renderSourceBar(); layout();
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      if (m.type === 'sessions') { for (const s of m.list) if (!tiles.has(s.id)) tiles.set(s.id, makeTile(s)); applyProgram(programId); }
      else if (m.type === 'add') { if (!tiles.has(m.session.id)) tiles.set(m.session.id, makeTile(m.session)); applyProgram(programId); }
      else if (m.type === 'program') applyProgram(m.id);
      else if (m.type === 'audio') { const t = tiles.get(m.id); Mixer.configure(m.id, t?.el.dataset.name || '', m.config); renderMixer(); }
      else if (m.type === 'update') { const t = tiles.get(m.session.id); if (t) updateTile(t, m.session); }
      else if (m.type === 'remove') { const t = tiles.get(m.id); Mixer.remove(m.id); if (t) { try { t.decoder?.close(); } catch {} t.el.remove(); tiles.delete(m.id); renderSourceBar(); layout(); renderMixer(); } }
      return;
    }
    const dv = new DataView(ev.data);
    const id = dv.getUint32(0), flags = dv.getUint8(4);
    if (flags & FLAG_AUDIO) { Mixer.push(id, new Uint8Array(ev.data, 5)); return; } // audio : jamais vers le decodeur video
    const t = tiles.get(id);
    if (t) onFrame(t, flags, new Uint8Array(ev.data, 5));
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
  if (usb.conflict) ul.append(el('li', { className: 'warn' }, el('span', { textContent: '⚠ ' + usb.conflict })));
  if (!usb.devices.length) { ul.append(el('li', {}, el('span', { textContent: 'Aucun téléphone branché avec le débogage USB.' }))); return; }
  for (const d of usb.devices) {
    const state = d.state === 'device' ? (d.reversed ? 'tunnel USB prêt' : 'préparation…')
      : d.state === 'unauthorized' ? 'accepte « Autoriser le débogage USB » sur le téléphone' : d.state;
    const direct = el('button', { type: 'button', textContent: d.mirroring ? 'Arrêter' : 'Afficher l’écran (sans app)', disabled: d.state !== 'device' });
    direct.dataset.act = 'mirror';
    const btn = el('button', { type: 'button', textContent: 'Via l’app (avec le son)', className: 'ghost', disabled: !(d.state === 'device' && d.reversed) });
    const msg = el('small', { textContent: d.mirrorError || '' });
    direct.onclick = async () => {
      direct.disabled = true; msg.textContent = d.mirroring ? 'arrêt…' : 'démarrage…';
      const r = await (await fetch(`/api/usb/mirror?serial=${encodeURIComponent(d.serial)}&on=${d.mirroring ? 0 : 1}`, { method: 'POST' })).json().catch(() => ({ ok: false }));
      if (!r.ok) msg.textContent = r.error || 'échec';
      else { d.mirroring = !d.mirroring; msg.textContent = ''; if (d.mirroring) $('info').close(); }
      direct.disabled = false;
      refreshInfo().catch(() => {});
    };
    btn.onclick = async () => {
      btn.disabled = true; msg.textContent = 'ouverture…';
      const r = await (await fetch(`/api/usb/launch?serial=${encodeURIComponent(d.serial)}`, { method: 'POST' })).json().catch(() => ({ ok: false }));
      msg.textContent = r.ok ? 'ouvert : appuie sur « Démarrer le partage »' : (r.error || 'échec');
      btn.disabled = false;
    };
    ul.append(el('li', {}, el('span', {}, d.model, ' ', el('small', { textContent: state })), msg, direct, btn));
  }
}

async function refreshInfo() {
  const i = await (await fetch('/api/info')).json();
  if (i.qrText !== lastQr) { $('qr').src = i.qr; lastQr = i.qrText; $('copyLink').dataset.uri = i.qrText; }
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
  renderDiscovery(i.discovery);
  for (const e of document.querySelectorAll('.pcCode')) e.textContent = i.discovery?.code || '…';
}

// --- "Verifier ce PC" : liste des manques, avec reparation / telechargement
let checking = false;
async function runChecks() {
  if (checking) return;
  checking = true; $('checkBtn').disabled = true; $('checkMsg').textContent = 'Vérification… (quelques secondes)';
  try {
    const r = await (await fetch('/api/diagnose')).json();
    renderChecks(r);
    const bad = r.checks.filter((c) => c.ok === false).length;
    $('checkMsg').textContent = !r.supported ? 'Disponible sous Windows uniquement.' : r.error || (bad ? `${bad} point(s) à corriger.` : 'Tout est prêt.');
  } catch { $('checkMsg').textContent = 'Vérification impossible.'; }
  checking = false; $('checkBtn').disabled = false;
}
function renderChecks(r) {
  const items = [];
  let group = '';
  for (const c of r.checks) {
    if (c.group !== group) { group = c.group; items.push(el('li', { className: 'group', textContent: group })); }
    const li = el('li', { className: c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'info' },
      el('span', { className: 'mark', textContent: c.ok === true ? '✓' : c.ok === false ? '✗' : '•' }),
      el('span', { className: 'what' }, el('strong', { textContent: c.label }), el('small', { textContent: c.detail || '' })));
    li.dataset.check = c.id;
    if (c.fix) {
      const b = el('button', { type: 'button', textContent: c.fix.label, className: 'small' });
      b.onclick = async () => {
        if (c.fix.confirm && !window.confirm(c.fix.confirm)) return;
        b.disabled = true; $('checkMsg').textContent = 'En cours… accepte la fenêtre Windows si elle apparaît.';
        const res = await (await fetch(`/api/fix?id=${encodeURIComponent(c.id)}`, { method: 'POST' })).json().catch(() => ({ ok: false }));
        const note = res.ok ? (res.note || 'Corrigé.') : (res.error || 'Échec');
        await runChecks();
        $('checkMsg').textContent = note;
      };
      li.append(b);
    }
    items.push(li);
  }
  $('checkList').replaceChildren(...items);
}
$('checkBtn').onclick = runChecks;
function showTab(name) {
  for (const o of document.querySelectorAll('.tabs button')) o.setAttribute('aria-selected', String(o.dataset.tab === name));
  for (const s of document.querySelectorAll('[data-pane]')) s.hidden = s.dataset.pane !== name;
  if (name === 'check') runChecks();
}
for (const b of document.querySelectorAll('[data-goto]')) b.onclick = () => showTab(b.dataset.goto);

// --- recherche par les autres PC du reseau (sans PIN, autorisation obligatoire)
function renderDiscovery(d) {
  if (!d) return;
  const b = $('discoBtn');
  b.setAttribute('aria-pressed', String(d.enabled));
  b.textContent = `Visible par les autres PC : ${d.enabled ? 'on' : 'off'}`;
  b.title = d.active ? '' : 'Port UDP 8767 indisponible : recherche impossible, utilise « Copier le lien »';
  $('discoCode').textContent = d.code;
}
$('discoBtn').onclick = async () => {
  const on = $('discoBtn').getAttribute('aria-pressed') !== 'true';
  const r = await (await fetch(`/api/discovery?on=${on ? 1 : 0}`, { method: 'POST' })).json().catch(() => null);
  if (r?.discovery) renderDiscovery(r.discovery);
};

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

for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => showTab(b.dataset.tab);

// lien d'appairage a coller dans « Partager cet ecran » sur un autre PC
$('copyLink').onclick = async () => {
  const b = $('copyLink');
  try { await navigator.clipboard.writeText(b.dataset.uri || ''); b.textContent = 'Lien copié ✓'; }
  catch { prompt('Copie ce lien :', b.dataset.uri || ''); }
  setTimeout(() => { b.textContent = 'Copier le lien (autre PC)'; }, 2000);
};
$('mainBtn').onclick = () => window.open('/?view=main', 'castapp-main');
$('shareBtn').hidden = !IS_ELECTRON;
$('shareBtn').onclick = () => window.open('/share.html', 'castapp-share');
if (MAIN) {
  const e = $('empty');
  e.innerHTML = '<p>Aucune source sur l\'écran principal.<br><small>Choisis-en une dans CastApp (bouton « Principal ») ou touches 1-9. Double-clic / F = plein écran.</small></p>';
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
// --- panneau "Son" : volume general, mode, et une ligne par ecran (vu-metre, ecouter seul, muet, volume)
const mixDlg = document.getElementById('mixer');
function renderMixer() {
  // icone haut-parleur sur les tuiles qui ont du son
  for (const t of tiles.values()) {
    const b = t.el.querySelector('[data-act="mute"]');
    const has = Mixer.has(t.id), muted = Mixer.device(t.el.dataset.name).muted;
    b.hidden = !has; b.textContent = muted ? '🔇' : '🔊';
    t.el.classList.toggle('muted', has && !Mixer.audible(t.id));
  }
  if (!mixDlg?.open) return;
  const p = Mixer.prefs;
  $('mixMaster').value = String(Math.round(p.master * 100));
  for (const r of document.querySelectorAll('input[name="mixMode"]')) r.checked = r.value === p.mode;
  $('mixFollow').checked = p.follow;
  const rows = [...tiles.values()].map((t) => {
    const name = t.el.dataset.name, d = Mixer.device(name), has = Mixer.has(t.id);
    const vol = el('input', { type: 'range', min: 0, max: 150, value: Math.round(d.vol * 100), disabled: !has, title: 'Volume de cet écran' });
    vol.oninput = () => Mixer.setVolume(name, vol.value / 100);
    const solo = el('button', { type: 'button', textContent: 'Écouter seul', disabled: !has, className: 'small ghost' + (p.mode === 'solo' && Mixer.audible(t.id) ? ' on' : '') });
    solo.dataset.act = 'solo';
    solo.onclick = () => Mixer.solo(p.mode === 'solo' && p.solo === name ? null : name);
    const mute = el('button', { type: 'button', textContent: d.muted ? '🔇' : '🔊', disabled: !has, className: 'small ghost', title: 'Muet' });
    mute.dataset.act = 'mute';
    mute.onclick = () => Mixer.setMuted(name, !d.muted);
    const meter = el('span', { className: 'meter' }, el('i'));
    meter.dataset.id = t.id;
    const li = el('li', { className: has ? '' : 'nosound' }, el('span', { className: 'name', textContent: name }),
      has ? meter : el('small', { textContent: 'pas de son' }), mute, solo, vol);
    li.dataset.name = name;
    return li;
  });
  $('mixList').replaceChildren(...(rows.length ? rows : [el('li', {}, el('small', { textContent: 'Aucun écran connecté.' }))]));
}
Mixer.onChange(renderMixer);
function animateMeters() {
  if (!mixDlg?.open) return;
  for (const m of document.querySelectorAll('#mixList .meter')) {
    const lvl = Mixer.level(Number(m.dataset.id));
    m.firstChild.style.width = `${Math.min(100, Math.round(Math.sqrt(lvl) * 140))}%`;
  }
  requestAnimationFrame(animateMeters);
}
if (mixDlg) {
  $('mixBtn').hidden = MAIN;
  $('mixBtn').onclick = () => { if (mixDlg.open) mixDlg.close(); else { mixDlg.show(); renderMixer(); animateMeters(); } };
  $('mixClose').onclick = () => mixDlg.close();
  $('mixMaster').oninput = (e) => Mixer.setMaster(e.target.value / 100);
  for (const r of document.querySelectorAll('input[name="mixMode"]')) r.onchange = () => Mixer.setMode(r.value);
  $('mixFollow').onchange = (e) => Mixer.setFollow(e.target.checked);
}

window.__castapp = { tiles, setFocus, sendProgram, mixer: Mixer, get focusId() { return focusId; }, get programId() { return programId; } };
layout();
connect();
