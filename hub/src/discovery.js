'use strict';
// Recherche des PC CastApp sur le reseau local (UDP broadcast, port 8767).
// Le hub repond avec son nom, son port TLS et l'empreinte de son certificat : l'emetteur epingle
// cette empreinte (comme avec le QR) et affiche un code de verification a comparer avec le PC principal.
const dgram = require('dgram');
const os = require('os');

const DISCOVERY_PORT = 8767;
const ASK = 'CASTAPP_DISCOVER 1';

/** code court lisible tire de l'empreinte (identique sur les deux PC) */
const verifyCode = (fp) => String(fp || '').slice(0, 8).toUpperCase().replace(/(.{4})/, '$1 ');

function createDiscoveryResponder({ port = DISCOVERY_PORT, info }) {
  let sock = null;
  return {
    start() {
      return new Promise((resolve) => {
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        sock.on('error', () => { try { sock?.close(); } catch { /* ignore */ } sock = null; resolve(false); });
        sock.on('message', (m, rinfo) => {
          if (m.length > 64 || m.toString() !== ASK) return;
          const i = info();
          if (!i) return; // recherche desactivee
          const reply = Buffer.from(JSON.stringify({ castapp: 1, ...i }));
          sock?.send(reply, rinfo.port, rinfo.address);
        });
        sock.bind(port, '0.0.0.0', () => resolve(true));
      });
    },
    stop() { try { sock?.close(); } catch { /* ignore */ } sock = null; },
  };
}

/** adresses de broadcast de chaque carte reseau IPv4 (hors loopback) */
function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, k) => (b | (~mask[k] & 255)) & 255).join('.'));
    }
  }
  return [...out];
}

/** Interroge le reseau ; renvoie [{kind ('pc' | 'tv'), name, host, port, fingerprint, code}] (un par PC, dedoublonne par empreinte). */
function discoverHubs({ port = DISCOVERY_PORT, timeoutMs = 1500, extraTargets = [] } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket('udp4');
    const done = () => { try { sock.close(); } catch { /* ignore */ } resolve([...found.values()]); };
    sock.on('error', done);
    sock.on('message', (m, rinfo) => {
      let r; try { r = JSON.parse(m.toString()); } catch { return; }
      if (r?.castapp !== 1 || !/^[0-9a-f]{64}$/.test(r.fp || '') || !Number(r.port)) return;
      const prev = found.get(r.fp);
      // prefere une vraie adresse reseau a 127.0.0.1 si le meme PC repond deux fois
      if (prev && !prev.host.startsWith('127.')) return;
      found.set(r.fp, { kind: r.kind === 'tv' ? 'tv' : 'pc', name: String(r.name || rinfo.address).slice(0, 60), host: rinfo.address, port: Number(r.port), fingerprint: r.fp, code: verifyCode(r.fp) });
    });
    sock.bind(0, () => {
      sock.setBroadcast(true);
      const msg = Buffer.from(ASK);
      for (const t of [...broadcastAddresses(), ...extraTargets]) sock.send(msg, port, t, () => {});
      setTimeout(done, timeoutMs);
    });
  });
}

module.exports = { DISCOVERY_PORT, createDiscoveryResponder, discoverHubs, verifyCode };
