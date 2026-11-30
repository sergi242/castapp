'use strict';
// Lance N instances UxPlay (recepteur AirPlay) : chaque instance apparait comme un
// destination distincte dans "Recopie de l'ecran" de l'iPhone => plusieurs iPhone en parallele.
// Flags verifies avec `uxplay -h` : -n nom, -nh, -m mac (ID unique), -p port, -key fichier.
const { spawn, spawnSync } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

function startUxPlay(count, { prefix = 'CastApp-iPhone', basePort = 7000 } = {}) {
  if (spawnSync('uxplay', ['-v']).error) {
    console.log('UxPlay introuvable : iPhone desactive (voir README pour l\'installer).');
    return [];
  }
  const dir = path.join(os.homedir(), '.castapp');
  fs.mkdirSync(dir, { recursive: true });
  const procs = [];
  for (let k = 1; k <= count; k++) {
    const mac = `02:ca:57:00:00:${k.toString(16).padStart(2, '0')}`;
    const args = ['-n', `${prefix}-${k}`, '-nh', '-m', mac, '-p', String(basePort + k * 10),
      '-key', path.join(dir, `uxplay-${k}.pem`), '-reset', '0'];
    const p = spawn('uxplay', args, { stdio: ['ignore', 'inherit', 'inherit'] });
    p.on('exit', (c) => console.log(`UxPlay ${k} arrete (${c})`));
    procs.push(p);
    console.log(`UxPlay ${k} : "${prefix}-${k}" (ports ${basePort + k * 10}-${basePort + k * 10 + 2})`);
  }
  process.on('exit', () => procs.forEach((p) => p.kill()));
  return procs;
}
module.exports = { startUxPlay };
