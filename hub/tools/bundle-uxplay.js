'use strict';
// Prepare UxPlay + GStreamer pour l'installeur Windows (electron-builder extraResources -> resources\uxplay).
// Copie depuis une installation MSYS2 UCRT64 : uxplay.exe, les plugins GStreamer utiles et TOUTES les DLL
// dont ils dependent (fermeture calculee avec objdump -p). Resultat autonome : pas besoin de MSYS2 sur le PC.
//
// usage : node tools/bundle-uxplay.js [--msys C:\msys64\ucrt64] [--out build/uxplay]
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const root = path.resolve(get('--msys', 'C:\\msys64\\ucrt64'));
const out = path.resolve(__dirname, '..', get('--out', 'build/uxplay'));
const bin = path.join(root, 'bin');
const objdump = path.join(bin, 'objdump.exe');

// Elements utilises par UxPlay avec -vrtp (pipelines construits au demarrage) + rendus annexes (jpeg, HLS)
// appsrc queue h264parse/h265parse rtph264pay/rtph265pay udpsink, jpegdec videoconvert videoscale videoflip,
// autovideosink (d3d11/d3d12), decodebin/playbin, audio (desactive avec -a mais charge par l'init).
const PLUGINS = [
  'coreelements', 'app', 'videoparsersbad', 'rtp', 'udp', 'typefindfunctions', 'playback', 'autodetect',
  'd3d11', 'd3d12', 'videoconvertscale', 'videofilter', 'jpeg', 'libav', 'audioconvert', 'audioresample',
  'audioparsers', 'volume', 'level', 'wasapi', 'wasapi2', 'directsound', 'isomp4',
];

for (const p of [path.join(bin, 'uxplay.exe'), objdump]) if (!fs.existsSync(p)) { console.error(`introuvable : ${p} (installe MSYS2 + UxPlay : scripts\\setup-windows.ps1 -AirPlay)`); process.exit(1); }

fs.rmSync(out, { recursive: true, force: true });
const pluginOut = path.join(out, 'lib', 'gstreamer-1.0');
fs.mkdirSync(pluginOut, { recursive: true });

const copied = new Set();
const queue = [];
function copy(src, dst) {
  if (copied.has(dst.toLowerCase())) return;
  copied.add(dst.toLowerCase());
  fs.copyFileSync(src, dst);
  queue.push(dst);
}

copy(path.join(bin, 'uxplay.exe'), path.join(out, 'uxplay.exe'));
for (const p of PLUGINS) {
  const f = path.join(root, 'lib', 'gstreamer-1.0', `libgst${p}.dll`);
  if (fs.existsSync(f)) copy(f, path.join(pluginOut, path.basename(f)));
  else console.warn(`plugin absent (ignore) : ${p}`);
}

// fermeture des dependances : toute DLL presente dans ucrt64\bin est copiee a cote d'uxplay.exe
while (queue.length) {
  const f = queue.shift();
  const txt = execFileSync(objdump, ['-p', f], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  for (const m of txt.matchAll(/DLL Name: (.+)/g)) {
    const name = m[1].trim();
    const src = path.join(bin, name);
    if (fs.existsSync(src)) copy(src, path.join(out, name)); // sinon : DLL systeme Windows
  }
}

// licences : UxPlay est GPL-3, GStreamer LGPL ; on joint les textes et l'origine des sources
const lic = path.join(out, 'licenses');
fs.mkdirSync(lic, { recursive: true });
const uxSrc = get('--uxplay-src', path.join(path.dirname(root), 'home', process.env.USERNAME || '', 'UxPlay'));
for (const f of ['LICENSE', 'README.md']) if (fs.existsSync(path.join(uxSrc, f))) fs.copyFileSync(path.join(uxSrc, f), path.join(lic, `UxPlay-${f}`));
let rev = '';
try { rev = execFileSync('git', ['-C', uxSrc, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* ignore */ }
fs.writeFileSync(path.join(lic, 'SOURCES.txt'), [
  'CastApp embarque ces logiciels libres, non modifies :',
  `- UxPlay (GPL-3.0) : https://github.com/FDH2/UxPlay ${rev ? `(commit ${rev})` : ''}`,
  '- GStreamer et ses plugins (LGPL-2.1+) et leurs dependances : paquets MSYS2 UCRT64 (https://packages.msys2.org),',
  '  sources disponibles sur https://github.com/msys2/MINGW-packages',
  `Fichiers : ${[...copied].length} (${PLUGINS.length} plugins GStreamer).`,
  '',
].join('\n'));

const size = [...copied].reduce((s, f) => s + fs.statSync(f).size, 0);
console.log(`UxPlay embarque dans ${out} : ${copied.size} fichiers, ${(size / 1048576).toFixed(1)} Mo`);
