'use strict';
// Relais : renvoie l'ecran d'un telephone (USB, Wi-Fi, AirPlay...) vers une tele CastApp TV du reseau.
// Le PC se comporte comme un emetteur (src/sender.js) : certificat de la tele epingle (empreinte recue par la
// recherche reseau), aucune image n'est decodee ni re-encodee. La tele demande l'autorisation a la telecommande.
const { connectSender } = require('./sender');
const { discoverHubs } = require('./discovery');

const ERROR_SHOWN_MS = 8000;

function createRelays({ getSession, onChange, discoveryPort, selfFingerprint, extraTargets = [] }) {
  const relays = new Map(); // id de session -> { name, state: 'connecting'|'on'|'error', error, conn, waitKey }
  let known = new Map();    // empreinte -> tele trouvee a la derniere recherche

  const change = (id) => { try { onChange(id); } catch { /* ignore */ } };

  /** Teles CastApp TV du reseau : [{name, host, port, fingerprint, code}] */
  async function findTvs() {
    const list = await discoverHubs({ port: discoveryPort, timeoutMs: 1500, extraTargets });
    known = new Map(list.filter((h) => h.kind === 'tv' && h.fingerprint !== selfFingerprint).map((h) => [h.fingerprint, h]));
    return [...known.values()];
  }

  function stop(id) {
    const r = relays.get(id);
    if (!r) return false;
    relays.delete(id);
    r.conn?.close();
    clearTimeout(r.timer);
    change(id);
    return true;
  }

  /** Vers la tele d'empreinte fp (trouvee par findTvs). Renvoie {ok, error?} sans attendre l'autorisation. */
  function start(id, fp) {
    const session = getSession(id);
    const tv = known.get(String(fp || '').toLowerCase());
    if (!session) return { ok: false, error: 'Écran introuvable' };
    if (!tv) return { ok: false, error: 'Télé introuvable : relance la recherche' };
    if (relays.has(id)) return { ok: false, error: 'Cet écran est déjà envoyé vers une télé' };
    const r = { name: tv.name.replace(/^TV /, ''), state: 'connecting', error: null, conn: null, waitKey: true, timer: null };
    relays.set(id, r);
    const fail = (reason) => {
      if (relays.get(id) !== r) return;
      r.state = 'error'; r.error = reason; r.conn = null;
      r.timer = setTimeout(() => { if (relays.get(id) === r) { relays.delete(id); change(id); } }, ERROR_SHOWN_MS);
      change(id);
    };
    r.conn = connectSender({ hosts: [tv.host], port: tv.port, fingerprint: tv.fingerprint, pin: '' }, {
      name: session.name, width: session.width || 1280, height: session.height || 720, openTimeoutMs: 5000,
      onAccepted: () => {
        if (relays.get(id) !== r) return;
        r.state = 'on';
        if (session.audio) r.conn.audioConfig(session.audio);
        if (session.config) r.conn.send(1, session.config);
        if (session.replay) { session.replay((flags, data) => r.conn.send(flags, data)); r.waitKey = false; }
        else if (!session.requestKeyframe()) { if (session.key) r.conn.send(2, session.key); r.waitKey = !session.key; }
        change(id);
      },
      onKeyframe: () => getSession(id)?.requestKeyframe(),
      onClose: (reason) => {
        if (relays.get(id) !== r) return;
        if (r.state === 'on') { relays.delete(id); change(id); } else fail(reason || 'Connexion impossible');
      },
    });
    change(id);
    return { ok: true };
  }

  return {
    findTvs, start, stop,
    info(id) { const r = relays.get(id); return r ? { name: r.name, state: r.state, error: r.error } : null; },
    // --- copies des flux de la session vers la tele
    video(session, flags, payload) {
      const r = relays.get(session.id);
      if (!r || r.state !== 'on') return;
      if (r.waitKey && !(flags & 3)) return;   // apres une perte : on attend la prochaine image cle
      if (flags & 2) r.waitKey = false;
      if (!r.conn.send(flags, payload) && !(flags & 3)) { r.waitKey = true; session.requestKeyframe(); }
    },
    audioConfig(session, cfg) { const r = relays.get(session.id); if (r?.state === 'on') r.conn.audioConfig(cfg); },
    audio(session, payload) { const r = relays.get(session.id); if (r?.state === 'on') r.conn.send(4, payload); },
    resize(session) {
      const r = relays.get(session.id);
      if (r?.state === 'on') r.conn.sendJson({ type: 'resize', width: session.width, height: session.height });
    },
    drop(session) { stop(session.id); },
    closeAll() { for (const id of [...relays.keys()]) stop(id); },
  };
}

module.exports = { createRelays };
