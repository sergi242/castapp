'use strict';
// Mixeur audio du dashboard : un son par ecran (volume, muet, "ecouter seul"), volume general,
// mode "un seul a la fois" et option "le son suit l'ecran agrandi / principal".
// Chaine par ecran : source -> GainNode (volume) -> AnalyserNode (vu-metre) -> gain general -> haut-parleurs.
// Formats recus du hub : PCM 16 bits (AirPlay) ou trames opus / AAC (apps, PC) decodees par WebCodecs.
/* global AudioDecoder, EncodedAudioChunk */
const Mixer = (() => {
  const PREFS_KEY = 'castapp.mixer';
  const TARGET = 0.12;   // latence visee (s) : petit tampon contre les a-coups du reseau
  const MAX_AHEAD = 0.6; // au-dela, on jette pour rattraper le direct
  let prefs = { master: 1, mode: 'all', follow: false, solo: null, dev: {} };
  try { prefs = { ...prefs, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') }; } catch { /* ignore */ }
  const save = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* ignore */ } };

  let ctx = null, master = null;
  let enabled = true;           // fenetre "Ecran principal" : pas de son (sinon double)
  let selectedId = () => null;  // ecran agrandi / principal (option "le son suit")
  const tracks = new Map();     // id tuile -> piste
  let onChange = () => {};

  function ensureCtx() {
    if (!enabled) return null;
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      master = ctx.createGain(); master.gain.value = prefs.master; master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  // politique d'autoplay des navigateurs : on reprend au 1er clic si besoin
  document.addEventListener('pointerdown', () => { if (ctx?.state === 'suspended') ctx.resume().catch(() => {}); }, true);

  const devPrefs = (name) => (prefs.dev[name] ||= { vol: 1, muted: false });

  function audible(tr) {
    const p = devPrefs(tr.name);
    if (p.muted) return false;
    if (prefs.follow) { const sel = selectedId(); return sel === null || sel === tr.id; }
    if (prefs.mode === 'solo') return prefs.solo === tr.name || (!prefs.solo && [...tracks.values()][0] === tr);
    return true;
  }
  function applyGains() {
    if (!ctx) return;
    for (const tr of tracks.values()) tr.gain.gain.setTargetAtTime(audible(tr) ? devPrefs(tr.name).vol : 0, ctx.currentTime, 0.03);
    master.gain.setTargetAtTime(prefs.master, ctx.currentTime, 0.03);
    onChange();
  }

  function b64(s) { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

  function schedule(tr, buffer) {
    const now = ctx.currentTime;
    if (tr.playAt < now + 0.02) tr.playAt = now + TARGET;           // en retard / debut : on repart a "maintenant + tampon"
    if (tr.playAt - now > MAX_AHEAD) { tr.dropped++; return; }        // trop d'avance accumulee : on rattrape
    const src = ctx.createBufferSource();
    src.buffer = buffer; src.connect(tr.gain); src.start(tr.playAt);
    tr.playAt += buffer.duration; tr.chunks++;
  }

  function pcmToBuffer(tr, data) {
    const { channels, sampleRate, codec } = tr.config;
    const frames = Math.floor(data.byteLength / (2 * channels));
    if (!frames) return null;
    const dv = new DataView(data.buffer, data.byteOffset, frames * 2 * channels);
    const le = codec === 'pcm-s16le';
    const buf = ctx.createBuffer(channels, frames, sampleRate);
    for (let c = 0; c < channels; c++) {
      const out = buf.getChannelData(c);
      for (let i = 0; i < frames; i++) out[i] = dv.getInt16((i * channels + c) * 2, le) / 32768;
    }
    return buf;
  }

  function makeDecoder(tr) {
    const { codec, sampleRate, channels, description } = tr.config;
    if (typeof AudioDecoder === 'undefined') { console.warn('AudioDecoder indisponible'); return null; }
    const dec = new AudioDecoder({
      output: (ad) => {
        try {
          const buf = ctx.createBuffer(ad.numberOfChannels, ad.numberOfFrames, ad.sampleRate);
          for (let c = 0; c < ad.numberOfChannels; c++) {
            const plane = new Float32Array(ad.numberOfFrames);
            ad.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
            buf.copyToChannel(plane, c);
          }
          schedule(tr, buf);
        } finally { ad.close(); }
      },
      error: (e) => { console.warn('audio', tr.id, e); tr.decoder = null; },
    });
    dec.configure({ codec: codec === 'opus' ? 'opus' : 'mp4a.40.2', sampleRate, numberOfChannels: channels, ...(description ? { description: b64(description) } : {}) });
    return dec;
  }

  function dispose(tr) {
    try { tr.decoder?.close(); } catch { /* ignore */ }
    try { tr.gain.disconnect(); tr.analyser.disconnect(); } catch { /* ignore */ }
  }

  return {
    get ctx() { return ctx; },
    get prefs() { return prefs; },
    tracks,
    setEnabled(v) { enabled = v; },
    setSelectedProvider(fn) { selectedId = fn; },
    onChange(fn) { onChange = fn; },
    /** format audio d'un ecran (message "audio" du hub) */
    configure(id, name, config) {
      if (!ensureCtx()) return;
      const old = tracks.get(id);
      if (old) dispose(old);
      const tr = { id, name, config, playAt: 0, chunks: 0, dropped: 0, ts: 0, decoder: null };
      tr.gain = ctx.createGain(); tr.gain.gain.value = 0;
      tr.analyser = ctx.createAnalyser(); tr.analyser.fftSize = 1024;
      tr.gain.connect(tr.analyser); tr.analyser.connect(master);
      if (config.codec === 'opus' || config.codec === 'aac') tr.decoder = makeDecoder(tr);
      tracks.set(id, tr);
      applyGains();
    },
    rename(id, name) { const tr = tracks.get(id); if (tr && tr.name !== name) { tr.name = name; applyGains(); } },
    /** un bloc audio recu du hub */
    push(id, data) {
      const tr = tracks.get(id);
      if (!tr || !ctx) return;
      if (tr.decoder) {
        if (tr.decoder.state !== 'configured' || tr.decoder.decodeQueueSize > 50) return;
        tr.ts += 20000;
        try { tr.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: tr.ts, data })); } catch (e) { console.warn('audio decode', e); }
        return;
      }
      if (tr.config.codec.startsWith('pcm')) { const b = pcmToBuffer(tr, data); if (b) schedule(tr, b); }
    },
    remove(id) { const tr = tracks.get(id); if (tr) { dispose(tr); tracks.delete(id); onChange(); } },
    has(id) { return tracks.has(id); },
    /** niveau RMS 0..1 apres le volume de l'ecran (ce qui part vers les haut-parleurs) */
    level(id) {
      const tr = tracks.get(id);
      if (!tr) return 0;
      const a = new Float32Array(tr.analyser.fftSize);
      tr.analyser.getFloatTimeDomainData(a);
      let s = 0; for (const v of a) s += v * v;
      return Math.sqrt(s / a.length);
    },
    audible(id) { const tr = tracks.get(id); return !!tr && audible(tr); },
    device(name) { return devPrefs(name); },
    setVolume(name, vol) { devPrefs(name).vol = Math.max(0, Math.min(1.5, vol)); save(); applyGains(); },
    setMuted(name, muted) { devPrefs(name).muted = !!muted; save(); applyGains(); },
    /** "ecouter seul" : passe en mode un seul et choisit cet ecran (null = tous) */
    solo(name) { prefs.mode = name ? 'solo' : 'all'; prefs.solo = name; save(); applyGains(); },
    setMode(mode) { prefs.mode = mode === 'solo' ? 'solo' : 'all'; save(); applyGains(); },
    setFollow(v) { prefs.follow = !!v; save(); applyGains(); },
    setMaster(v) { prefs.master = Math.max(0, Math.min(1.5, v)); save(); applyGains(); },
    refresh: applyGains,
  };
})();
