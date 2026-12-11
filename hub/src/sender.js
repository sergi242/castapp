'use strict';
// Emetteur PC : envoie l'ecran de CE PC vers un AUTRE hub CastApp (meme protocole que les telephones).
// Meme securite que les apps : certificat epingle (verifie AVANT l'envoi du PIN) + PIN + confirmation sur le PC cible.
const crypto = require('crypto');
const os = require('os');
const WebSocket = require('ws');

/** castapp://pair?h=ip1,ip2&t=w,u&p=8765&fp=<hex64>&pin=123456 -> {hosts, port, fingerprint, pin} */
function parsePairUri(text) {
  let u;
  try { u = new URL(String(text).trim()); } catch { return null; }
  if (u.protocol !== 'castapp:' || u.hostname !== 'pair') return null;
  const q = (k) => u.searchParams.get(k);
  const fp = (q('fp') || '').toLowerCase();
  const hosts = (q('h') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const pin = q('pin') || '';
  if (!/^[0-9a-f]{64}$/.test(fp) || !hosts.length || !pin) return null;
  return { hosts, port: Number(q('p')) || 8765, fingerprint: fp, pin };
}

/**
 * Se connecte au premier hub joignable. Evenements : onAccepted(profile), onKeyframe(), onClose(reason).
 * Retourne { send(flags, data), close() }.
 */
function connectSender(pair, { name = os.hostname(), width = 1920, height = 1080, onAccepted, onKeyframe, onClose, openTimeoutMs = 5000 } = {}) {
  let ws = null, idx = 0, accepted = false, closed = false;
  const finish = (reason) => { if (closed) return; closed = true; onClose?.(reason); };

  const tryNext = (lastReason) => {
    if (closed) return;
    if (idx >= pair.hosts.length) return finish(lastReason || 'PC introuvable');
    const host = pair.hosts[idx++];
    const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host; // IPv6
    const sock = new WebSocket(`wss://${h}:${pair.port}/ingest`, { rejectUnauthorized: false, handshakeTimeout: openTimeoutMs, maxPayload: 64 * 1024 });
    ws = sock;
    let pinned = false, rejected = null;
    sock.on('upgrade', (res) => {
      const raw = res.socket.getPeerCertificate()?.raw;
      pinned = !!raw && crypto.createHash('sha256').update(raw).digest('hex') === pair.fingerprint;
      if (!pinned) sock.terminate();
    });
    sock.on('open', () => {
      if (!pinned) return sock.terminate();
      sock.send(JSON.stringify({ type: 'hello', name: String(name).slice(0, 40), platform: 'pc', width, height, pin: pair.pin }));
    });
    sock.on('message', (m, isBin) => {
      if (isBin) return;
      let msg; try { msg = JSON.parse(m.toString()); } catch { return; }
      if (msg.type === 'accepted') { accepted = true; onAccepted?.(msg.profile || {}); }
      else if (msg.type === 'keyframe') onKeyframe?.();
      else if (msg.type === 'rejected') rejected = msg.reason || 'Refusé';
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (ws !== sock) return;
      if (accepted) return finish('Connexion terminée');
      if (rejected) return finish(rejected);           // PIN faux / refuse : inutile d'essayer les autres adresses
      tryNext(pinned ? 'Connexion perdue' : 'PC introuvable ou certificat différent');
    });
  };
  tryNext();

  return {
    get accepted() { return accepted; },
    /** format du son, a envoyer avant le premier bloc audio : {codec, sampleRate, channels} */
    audioConfig(cfg) {
      if (!accepted || !ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify({ type: 'audio-config', codec: cfg.codec, sampleRate: cfg.sampleRate, channels: cfg.channels }));
      return true;
    },
    /** message texte (ex. {type:'resize', width, height}) */
    sendJson(obj) {
      if (!accepted || !ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify(obj));
      return true;
    },
    /** flags : 1 = CONFIG (SPS/PPS), 2 = image cle (H.264 Annex-B) ; 4 = trame audio */
    send(flags, data) {
      if (!accepted || !ws || ws.readyState !== 1) return false;
      if (!(flags & 3) && ws.bufferedAmount > 2_000_000) return false; // reseau lent : on saute images non-cle et son
      ws.send(Buffer.concat([Buffer.from([flags]), Buffer.from(data)]), { binary: true });
      return true;
    },
    close() { closed = true; try { ws?.close(1000); } catch { /* ignore */ } },
  };
}

/** Separe un acces unit Annex-B en { config: SPS+PPS (ou null), frame: le reste } */
function splitAnnexB(buf) {
  const b = Buffer.from(buf);
  const starts = [];
  for (let i = 0; i + 2 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) { starts.push(i + 3); i += 2; }
  }
  const sc = Buffer.from([0, 0, 0, 1]);
  const cfg = [], rest = [];
  starts.forEach((s, k) => {
    let end = k + 1 < starts.length ? starts[k + 1] - 3 : b.length;
    while (end > s && b[end - 1] === 0) end--; // zero de tete du start code suivant
    const nal = b.subarray(s, end);
    const t = nal[0] & 0x1f;
    if (t === 7 || t === 8) cfg.push(sc, nal);
    else if (t !== 9) rest.push(sc, nal);
  });
  return { config: cfg.length ? Buffer.concat(cfg) : null, frame: rest.length ? Buffer.concat(rest) : null };
}

module.exports = { parsePairUri, connectSender, splitAnnexB };
