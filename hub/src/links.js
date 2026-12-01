'use strict';
// Classement des liaisons reseau : Wi-Fi/LAN, USB (partage de connexion USB ou tunnel ADB), Bluetooth (PAN).
// Le canal reste le meme (WSS epingle + PIN) ; seul le debit video change selon la liaison.
const os = require('os');
const { execFile } = require('child_process');

// Profils video envoyes au telephone dans le message "accepted".
const PROFILES = {
  usb: { maxSize: 1920, bitrate: 8_000_000, fps: 60 },
  wifi: { maxSize: 1280, bitrate: 4_000_000, fps: 30 },
  bluetooth: { maxSize: 720, bitrate: 700_000, fps: 15 }, // PAN Bluetooth : ~1-2 Mbit/s utiles
};

const VIRTUAL = /(vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|veth|br-|tailscale|zerotier|loopback|tun|tap|utun)/i;
const BT = /(bluetooth|bnep|\bpan\d*\b)/i;
const USB = /(remote ndis|rndis|usb|apple mobile device ethernet|iphone)/i;

// Windows : le nom d'interface ("Ethernet 3") ne dit pas si c'est un telephone en USB ;
// la description de l'adaptateur oui ("Remote NDIS based Internet Sharing Device").
let descriptions = new Map(); // nom -> description
let lastScan = 0;
function refreshDescriptions() {
  if (process.platform !== 'win32' || Date.now() - lastScan < 5000) return;
  lastScan = Date.now();
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-NetAdapter | Select-Object Name,InterfaceDescription | ConvertTo-Json -Compress'],
  { windowsHide: true, timeout: 8000 }, (err, out) => {
    if (err) return;
    try {
      const list = [].concat(JSON.parse(out) || []);
      descriptions = new Map(list.map((a) => [a.Name, a.InterfaceDescription || '']));
    } catch { /* ignore */ }
  });
}

function classify(name) {
  const desc = descriptions.get(name) || '';
  const s = `${name} ${desc}`;
  if (BT.test(s)) return 'bluetooth';
  if (USB.test(s)) return 'usb';
  return 'wifi';
}

const isPrivate = (ip) => {
  const a = ip.split('.').map(Number);
  return a[0] === 10 || (a[0] === 192 && a[1] === 168) || (a[0] === 172 && a[1] >= 16 && a[1] <= 31);
};

/** Liaisons candidates pour les telephones : [{ ip, transport, iface }] (Wi-Fi d'abord, Bluetooth en dernier). */
function links() {
  refreshDescriptions();
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL.test(name) && !BT.test(name)) continue;
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal || !isPrivate(i.address)) continue;
      out.push({ ip: i.address, transport: classify(name), iface: name });
    }
  }
  const rank = { usb: 0, wifi: 1, bluetooth: 2 };
  out.sort((x, y) => rank[x.transport] - rank[y.transport]
    || (y.ip.startsWith('192.168.') ? 1 : 0) - (x.ip.startsWith('192.168.') ? 1 : 0));
  return out;
}

/** Liaison par laquelle une connexion est arrivee (adresse locale de la socket). Loopback = tunnel ADB. */
function transportForLocalAddress(addr) {
  const ip = String(addr || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return 'usb';
  return links().find((l) => l.ip === ip)?.transport || 'wifi';
}

refreshDescriptions();

module.exports = { PROFILES, links, transportForLocalAddress };
