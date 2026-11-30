'use strict';
// Dashboard CastApp : une tuile <canvas> par appareil, decodage H.264 via WebCodecs.
const FLAG_CONFIG = 1, FLAG_KEY = 2;
const grid = document.getElementById('grid');
const tiles = new Map(); // id -> tile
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
  el.innerHTML = '<canvas width="2" height="2"></canvas><div class="wait">Connexion…</div><div class="label"></div><button class="kick" type="button">Déconnecter</button>';
  const canvas = el.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const t = { id: info.id, el, canvas, ctx, decoder: null, codec: null, config: null, gotKey: false, ts: 0, frames: 0 };
  el.addEventListener('click', (e) => {
    if (e.target.classList.contains('kick')) { ws.send(JSON.stringify({ type: 'kick', id: t.id })); return; }
    if (document.fullscreenElement === el) document.exitFullscreen(); else el.requestFullscreen?.();
  });
  grid.appendChild(el);
  updateTile(t, info);
  return t;
}

function updateTile(t, info) {
  t.el.querySelector('.label').textContent = `${info.platform === 'ios' ? '' : info.platform === 'android' ? '' : ''}${info.name}`;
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
    if (codec && !same) {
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
  document.getElementById('empty').classList.toggle('hidden', n > 0);
  document.getElementById('count').textContent = `${n} écran${n > 1 ? 's' : ''}`;
  const cols = Math.ceil(Math.sqrt(n || 1));
  const rows = Math.ceil((n || 1) / cols);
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
document.getElementById('infoBtn').onclick = async () => {
  const i = await (await fetch('/api/info')).json();
  document.getElementById('qr').src = i.qr;
  document.getElementById('pin').textContent = i.pin;
  document.getElementById('addr').textContent = i.ips.map((ip) => `${ip}:${i.port}`).join('  ') || 'localhost:' + i.port;
  dlg.showModal();
};

if (!('VideoDecoder' in window)) document.getElementById('empty').innerHTML = '<p>Ce navigateur ne supporte pas WebCodecs. Utilise Chrome/Edge/Chromium récent.</p>';
// expose pour les tests
window.__castapp = { tiles };
layout();
connect();
