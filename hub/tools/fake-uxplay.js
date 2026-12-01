'use strict';
// Faux UxPlay pour les tests (aucun iPhone) : memes arguments et memes lignes de log que UxPlay 1.74.
//  -v                      -> "UxPlay version 1.74; ..."
//  -p n                    -> ecoute TCP n et s'y connecte lui-meme (comme la connexion de l'iPhone)
//  -vrtp "... port=N"      -> envoie du H.264 en RTP (ffmpeg) a 127.0.0.1:N pendant FAKE_SECONDS (defaut 6)
// Fin du flux -> fermeture de la connexion TCP (iPhone qui arrete la recopie). FAKE_UXPLAY_CRASH=1 : plante aussitot.
const net = require('net');
const { spawn } = require('child_process');

const args = process.argv.slice(2);
const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
if (args.includes('-v')) { console.log('UxPlay version 1.74; for help, use option "-h"'); process.exit(0); }
if (process.env.FAKE_UXPLAY_CRASH) { console.log('*** ERROR: fake crash (port deja utilise)'); process.exit(1); }

const port = Number(get('-p'));
const rtpPort = Number(/port=(\d+)/.exec(get('-vrtp') || '')?.[1]);
const seconds = Number(process.env.FAKE_SECONDS || 6);
console.log(`UxPlay 1.74: An Open-Source AirPlay mirroring and audio-streaming server.`);
console.log(`using network ports UDP ${port} ${port + 1} ${port + 2} TCP ${port} ${port + 1} ${port + 2}`);

const conns = [];
const srv = net.createServer((c) => { conns.push(c); c.on('error', () => {}); });
srv.listen(port, '127.0.0.1', () => {
  const client = net.connect(port, '127.0.0.1');
  client.on('error', () => {});
  conns.push(client);
  setTimeout(() => {
    console.log('connection request from Faux iPhone (iPhone15,2) with deviceID = 11:22:33:44:55:66\n');
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=480x854:rate=30', '-t', String(seconds),
      '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-preset', 'ultrafast',
      '-g', '30', '-x264-params', 'repeat-headers=1', '-f', 'rtp', '-payload_type', '96', `rtp://127.0.0.1:${rtpPort}?pkt_size=1200`],
    { stdio: ['ignore', 'ignore', 'inherit'] });
    ff.on('exit', () => { for (const c of conns) c.destroy(); }); // l'iPhone arrete la recopie
  }, 300);
});
