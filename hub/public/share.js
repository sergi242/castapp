'use strict';
// Fenetre "Partager cet ecran" (Electron) : capture -> H.264 (WebCodecs) -> main process -> WSS epingle vers l'autre PC.
const $ = (id) => document.getElementById(id);
const api = window.castappShare;
let target = null, sourceId = null, stream = null, encoder = null, reader = null, running = false;
let profile = { maxSize: 1920, bitrate: 6_000_000, fps: 30 };
let accepted = false, forceKey = false, lastKeyAt = 0, lastFrameAt = 0, ts0 = null;
let canvas = null, ctx = null, encW = 0, encH = 0;

function setState(text, on) { const s = $('state'); s.textContent = text; s.className = 'pill ' + (on ? 'on' : 'off'); }
function setMsg(t) { $('msg').textContent = t || ''; }

try { $('uri').value = localStorage.getItem('castapp.share.uri') || ''; } catch { /* stockage indisponible */ }
try { $('withAudio').checked = localStorage.getItem('castapp.share.audio') === '1'; } catch { /* ignore */ }
$('muteLocal').disabled = !$('withAudio').checked;
$('withAudio').onchange = () => {
  $('muteLocal').disabled = !$('withAudio').checked;
  try { localStorage.setItem('castapp.share.audio', $('withAudio').checked ? '1' : '0'); } catch { /* ignore */ }
};
let audioEncoder = null, audioReader = null, audioAnnounced = false;

// son du PC -> Opus (20 ms) -> main process -> autre PC
async function pumpAudio() {
  const track = stream.getAudioTracks()[0];
  if (!track) return;
  audioReader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let fmt = '';
  while (running) {
    const { value: data, done } = await audioReader.read();
    if (done) break;
    try {
      if (!accepted) continue;
      const channels = Math.min(2, data.numberOfChannels), sampleRate = data.sampleRate;
      if (!audioEncoder || audioEncoder.state === 'closed' || fmt !== `${sampleRate}x${channels}`) {
        fmt = `${sampleRate}x${channels}`; audioAnnounced = false;
        audioEncoder = new AudioEncoder({
          output: (chunk) => { const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); api.send(4, b); },
          error: (e) => console.warn('audio', e),
        });
        audioEncoder.configure({ codec: 'opus', sampleRate, numberOfChannels: channels, bitrate: 128_000 });
      }
      if (!audioAnnounced) { api.audioConfig({ codec: 'opus', sampleRate: 48000, channels }); audioAnnounced = true; }
      if (audioEncoder.encodeQueueSize < 20) audioEncoder.encode(data);
    } finally { data.close(); }
  }
}

// PC trouves sur le reseau
async function scan() {
  const box = $('hubs');
  box.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'Recherche…' }));
  $('rescan').disabled = true;
  const list = await api.discover().catch(() => []);
  $('rescan').disabled = false;
  box.replaceChildren();
  if (!list.length) {
    box.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: "Aucun PC trouvé. Ouvre CastApp sur l'autre PC (même réseau, pare-feu autorisé), puis « Rechercher »." }));
    target = null; return;
  }
  let prev = null;
  try { prev = localStorage.getItem('castapp.share.fp'); } catch { /* ignore */ }
  for (const h of list) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'hub'; b.setAttribute('aria-pressed', 'false');
    const name = document.createElement('strong'); name.textContent = h.name;
    const meta = document.createElement('small'); meta.textContent = `${h.host} · code ${h.code}`;
    b.append(name, meta);
    b.onclick = () => { target = h; for (const o of box.children) o.setAttribute('aria-pressed', String(o === b)); };
    box.append(b);
    if (h.fingerprint === prev || list.length === 1) b.click();
  }
}

async function loadSources() {
  const list = await api.sources();
  const box = $('sources');
  box.replaceChildren();
  for (const s of list) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'source'; b.title = s.name;
    b.setAttribute('aria-pressed', 'false');
    const img = document.createElement('img'); img.src = s.thumb; img.alt = '';
    const cap = document.createElement('span'); cap.textContent = s.screen ? `🖥 ${s.name}` : s.name;
    b.append(img, cap);
    b.onclick = () => { sourceId = s.id; for (const o of box.children) o.setAttribute('aria-pressed', String(o === b)); };
    box.append(b);
  }
  const first = box.querySelector('.source');
  if (first) first.click();
}

// avcC (description du decodeur) -> SPS/PPS en Annex-B (si l'encodeur ne les met pas dans le flux)
function avccToAnnexB(desc) {
  const d = new Uint8Array(desc instanceof ArrayBuffer ? desc : desc.buffer.slice(desc.byteOffset, desc.byteOffset + desc.byteLength));
  const out = []; let p = 5;
  const nSps = d[p++] & 0x1f;
  for (let i = 0; i < nSps; i++) { const n = (d[p] << 8) | d[p + 1]; p += 2; out.push(0, 0, 0, 1, ...d.subarray(p, p + n)); p += n; }
  const nPps = d[p++];
  for (let i = 0; i < nPps; i++) { const n = (d[p] << 8) | d[p + 1]; p += 2; out.push(0, 0, 0, 1, ...d.subarray(p, p + n)); p += n; }
  return new Uint8Array(out);
}

// separe SPS/PPS (types 7/8) du reste ; renvoie {config, frame} (copies par blocs, pas octet par octet)
function split(buf) {
  const starts = [];
  for (let i = 0; i + 2 < buf.length; i++) if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) { starts.push(i + 3); i += 2; }
  const cfg = [], rest = [];
  starts.forEach((st, k) => {
    let end = k + 1 < starts.length ? starts[k + 1] - 3 : buf.length;
    while (end > st && buf[end - 1] === 0) end--;
    const nal = buf.subarray(st, end), t = nal[0] & 0x1f;
    if (t === 7 || t === 8) cfg.push(nal); else if (t !== 9) rest.push(nal);
  });
  const join = (nals) => {
    if (!nals.length) return null;
    const out = new Uint8Array(nals.reduce((n, x) => n + 4 + x.length, 0));
    let o = 0;
    for (const x of nals) { out.set(START, o); out.set(x, o + 4); o += 4 + x.length; }
    return out;
  };
  return { config: join(cfg), frame: join(rest) };
}
const START = new Uint8Array([0, 0, 0, 1]);

async function makeEncoder(w, h) {
  try { await encoder?.flush(); encoder?.close(); } catch { /* ignore */ }
  const s = Math.min(1, profile.maxSize / Math.max(w, h));
  encW = Math.max(2, Math.round(w * s / 2) * 2); encH = Math.max(2, Math.round(h * s / 2) * 2);
  // reduction via canvas seulement si la capture est plus grande que le profil (sinon : zero copie)
  const needScale = encW !== w || encH !== h;
  canvas = needScale ? new OffscreenCanvas(encW, encH) : { width: encW, height: encH };
  ctx = needScale ? canvas.getContext('2d') : null;
  const base = { width: encW, height: encH, bitrate: profile.bitrate, bitrateMode: 'constant', framerate: profile.fps, latencyMode: 'realtime', avc: { format: 'annexb' } };
  let config = null;
  outer: for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
    for (const codec of ['avc1.42E033', 'avc1.42E028', 'avc1.42E01F']) {
      const c = { ...base, codec, hardwareAcceleration };
      if ((await VideoEncoder.isConfigSupported(c).catch(() => ({}))).supported) { config = c; break outer; }
    }
  }
  if (!config) throw new Error('H.264 non supporté pour ' + encW + '×' + encH);
  encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
      const key = chunk.type === 'key';
      let { config: cfg, frame } = key ? split(data) : { config: null, frame: data };
      if (key && !cfg && meta?.decoderConfig?.description) cfg = avccToAnnexB(meta.decoderConfig.description);
      if (cfg) api.send(1, cfg);
      if (frame) api.send(key ? 2 : 0, frame);
    },
    error: (e) => { setMsg('Encodeur : ' + e.message); stop(); },
  });
  encoder.configure(config);
  forceKey = true;
}

async function pump() {
  const track = stream.getVideoTracks()[0];
  reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  while (running) {
    const { value: frame, done } = await reader.read();
    if (done) break;
    try {
      const now = performance.now();
      if (!accepted || now - lastFrameAt < 1000 / profile.fps - 2) continue; // cadence du profil
      if (!encoder || encoder.state === 'closed' || !canvas || canvas.__src !== `${frame.displayWidth}x${frame.displayHeight}`) {
        await makeEncoder(frame.displayWidth, frame.displayHeight);
        canvas.__src = `${frame.displayWidth}x${frame.displayHeight}`;
      }
      if (encoder.encodeQueueSize > 4) continue; // en retard : on saute
      lastFrameAt = now;
      if (ts0 === null) ts0 = frame.timestamp;
      const key = forceKey || now - lastKeyAt > 2000;
      if (key) { forceKey = false; lastKeyAt = now; }
      if (ctx) {
        ctx.drawImage(frame, 0, 0, encW, encH);
        const scaled = new VideoFrame(canvas, { timestamp: frame.timestamp - ts0 });
        encoder.encode(scaled, { keyFrame: key });
        scaled.close();
      } else encoder.encode(frame, { keyFrame: key });
    } finally { frame.close(); }
  }
}

async function start() {
  const uri = $('uri').value.trim();
  const useLink = /^castapp:\/\/pair\?/.test(uri) && $('uri').closest('details').open;
  if (!target && !useLink) return setMsg('Choisis le PC qui affiche dans la liste (ou colle un lien).');
  if (!sourceId) return setMsg('Choisis un écran ou une fenêtre.');
  try { if (useLink) localStorage.setItem('castapp.share.uri', uri); else localStorage.setItem('castapp.share.fp', target.fingerprint); } catch { /* ignore */ }
  $('start').disabled = true; setMsg('Connexion…'); setState('connexion', false);
  accepted = false; ts0 = null;
  const audioMode = $('withAudio').checked ? ($('muteLocal').checked ? 'loopbackWithMute' : 'loopback') : null;
  audioAnnounced = false;
  const r = await api.start(useLink ? null : target, uri, sourceId, screen.width * devicePixelRatio, screen.height * devicePixelRatio, audioMode);
  if (!r.ok) { $('start').disabled = false; setState('arrêté', false); return setMsg(r.error || 'Échec'); }
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { max: 1920 }, height: { max: 1920 }, frameRate: { max: 30 } },
      // son du PC : sans gain automatique ni reduction de bruit (faits pour la voix, ils abiment la musique)
      audio: audioMode ? { autoGainControl: false, noiseSuppression: false } : false });
  } catch (e) { await api.stop(); $('start').disabled = false; setState('arrêté', false); return setMsg('Capture refusée : ' + e.message); }
  stream.getVideoTracks()[0].addEventListener('ended', () => stop());
  $('preview').srcObject = stream; $('preview').play().catch(() => {});
  running = true; $('stop').disabled = false;
  setMsg(useLink ? "En attente de l'autorisation sur l'autre PC…" : `Sur « ${target.name} », vérifie le code ${target.code} puis clique « Autoriser ».`);
  pump().catch((e) => { setMsg(e.message); stop(); });
  pumpAudio().catch((e) => console.warn('audio', e));
}

async function stop() {
  running = false; accepted = false;
  try { await reader?.cancel(); } catch { /* ignore */ }
  try { await audioReader?.cancel(); } catch { /* ignore */ }
  try { audioEncoder?.close(); } catch { /* ignore */ }
  audioEncoder = null; audioAnnounced = false;
  try { encoder?.close(); } catch { /* ignore */ }
  encoder = null; canvas = null;
  stream?.getTracks().forEach((t) => t.stop()); stream = null;
  $('preview').srcObject = null;
  await api.stop();
  $('start').disabled = false; $('stop').disabled = true;
  setState('arrêté', false);
}

api.on((ev) => {
  if (ev.type === 'accepted') {
    profile = { ...profile, ...ev.profile }; accepted = true; forceKey = true;
    // capture directement a la taille / cadence du profil (Bluetooth = 720 px)
    stream?.getVideoTracks()[0]?.applyConstraints({ width: { max: profile.maxSize }, height: { max: profile.maxSize }, frameRate: { max: profile.fps } }).catch(() => {});
    if (canvas) canvas.__src = null; // recree l'encodeur au bon profil
    audioAnnounced = false;
    setState('en direct', true); setMsg('Partage en cours.');
  } else if (ev.type === 'keyframe') forceKey = true;
  else if (ev.type === 'closed') { setMsg(ev.reason || 'Terminé'); stop(); }
});

$('start').onclick = start;
$('stop').onclick = () => { setMsg('Arrêté.'); stop(); };
if (!api) setMsg('Disponible uniquement dans l’application Windows CastApp.');
else {
  $('rescan').onclick = () => scan();
  scan();
  loadSources().catch((e) => setMsg(e.message));
}
