'use strict';
// Certificat TLS auto-signe, genere une fois et conserve. Le telephone "epingle" son empreinte
// SHA-256 (transmise par le QR code d'appairage) : pas d'autorite de certification necessaire,
// et un faux serveur sur le reseau ne peut pas se faire passer pour le hub.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const selfsigned = require('selfsigned');

async function loadOrCreateCert(dir, ips = []) {
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, 'hub-key.pem');
  const certFile = path.join(dir, 'hub-cert.pem');
  if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    const altNames = [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map((ip) => ({ type: 7, ip }))];
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'CastApp Hub' }], {
      keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 10 * 365 * 864e5),
      extensions: [{ name: 'subjectAltName', altNames }],
    });
    fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
    fs.writeFileSync(certFile, pems.cert);
  }
  const key = fs.readFileSync(keyFile, 'utf8');
  const cert = fs.readFileSync(certFile, 'utf8');
  const fingerprint = new crypto.X509Certificate(cert).fingerprint256.replace(/:/g, '').toLowerCase();
  return { key, cert, fingerprint };
}
module.exports = { loadOrCreateCert };
