'use strict';
// "Verifier ce PC" : detecte ce qui manque pour connecter un telephone (pare-feu, pilotes iPhone,
// composants Apple, adb, partage de connexion) et propose une reparation ou un telechargement.
// Rien n'est modifie sans un clic de l'utilisateur ; les changements systeme passent par la fenetre
// de controle de compte Windows (UAC).
const path = require('path');
const { execFile } = require('child_process');
const { DISCOVERY_PORT } = require('./discovery');

const APPLE_STORE_ID = '9NP83LWLPZ9K'; // "Appareils Apple" (Microsoft Store), identifiant verifie avec winget search
const RULE_HUB = 'CastApp (reseau local)';
const RULE_UX = 'CastApp UxPlay (reseau local)';

const ps = (script, timeout = 30000) => new Promise((resolve) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
});
const q = (s) => `'${String(s).replace(/'/g, "''")}'`; // chaine PowerShell

/** instantane de l'etat du PC (lecture seule) */
async function snapshot(programs) {
  const list = programs.filter(Boolean).map(q).join(',');
  const script = `
$ErrorActionPreference='SilentlyContinue'; $ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$usb=@(Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -match '^USB\\\\VID_05AC&PID_12[0-9A-F]{2}\\\\' } | ForEach-Object {
  @{ name=$_.FriendlyName; provider=(Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_DriverProvider').Data; inf=(Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_DriverInfPath').Data } })
$svc=@(Get-Service | Where-Object { $_.Name -match 'Apple Mobile Device' -or $_.DisplayName -match 'Apple Mobile Device' } | ForEach-Object { @{ name=$_.DisplayName; running=($_.Status -eq 'Running') } })
$ad=@(Get-NetAdapter | Where-Object Status -eq 'Up' | ForEach-Object { $a=$_; $ip=(Get-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 | Select-Object -First 1).IPAddress
  @{ name=$a.Name; desc=$a.InterfaceDescription; ip=$ip; profile=[string](Get-NetConnectionProfile -InterfaceIndex $a.ifIndex).NetworkCategory } })
# « Appareils Apple » / iTunes du Microsoft Store : aucun service Windows, seulement un paquet et des processus
$appx=@(Get-AppxPackage -Name 'AppleInc.*' | Where-Object { $_.Name -match 'AppleDevices|iTunes' } | ForEach-Object { $_.Name })
$procs=@(Get-Process -Name 'AppleMobileDevice*' | ForEach-Object { $_.Name } | Sort-Object -Unique)
$progs=@(${list || "''"})
$rules=@(Get-NetFirewallApplicationFilter | Where-Object { $progs -contains $_.Program } | ForEach-Object { $f=$_; $r=$f | Get-NetFirewallRule
  @{ program=$f.Program; name=$r.DisplayName; action=[string]$r.Action; profile=[string]$r.Profile; enabled=([string]$r.Enabled -eq 'True'); direction=[string]$r.Direction } })
ConvertTo-Json -Compress -Depth 4 -InputObject @{ usb=$usb; services=$svc; appx=$appx; processes=$procs; adapters=$ad; rules=$rules }
`;
  const r = await ps(script);
  try { return JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { return null; }
}

const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []);
const norm = (p) => String(p || '').toLowerCase();

/** une regle d'autorisation entrante couvre-t-elle tous les profils des cartes actives ? */
function firewallState(rules, program, profiles) {
  const mine = arr(rules).filter((r) => norm(r.program) === norm(program) && r.enabled && r.direction === 'Inbound');
  const covers = (r, p) => /any/i.test(r.profile) || norm(r.profile).includes(norm(p));
  const blocked = profiles.filter((p) => mine.some((r) => r.action === 'Block' && covers(r, p)));
  const missing = profiles.filter((p) => !mine.some((r) => r.action === 'Allow' && covers(r, p)));
  return { ok: !blocked.length && !missing.length, blocked, missing };
}

/**
 * Fonction pure : instantane -> liste de controles
 * [{id, group, ok (true | false | null = info), label, detail, fix?: {label, confirm?}}]
 */
function evaluate(snap, env) {
  const out = [];
  const add = (group, id, ok, label, detail, fix) => out.push({ id, group, ok, label, detail, ...(fix ? { fix } : {}) });
  const adapters = arr(snap.adapters).filter((a) => a.ip && !/vmware|virtualbox|hyper-v|vethernet|wsl|nord|openvpn|wireguard|loopback/i.test(`${a.name} ${a.desc}`));
  const real = adapters.filter((a) => !String(a.ip).startsWith('169.254.'));
  const profiles = [...new Set(real.map((a) => (a.profile === 'DomainAuthenticated' ? 'Domain' : a.profile || 'Public')))];
  if (!profiles.length) profiles.push('Public');

  // ---- commun
  add('Réseau', 'network', real.length > 0, real.length ? 'Réseau détecté' : 'Aucun réseau utilisable',
    real.map((a) => `${a.name} ${a.ip}`).join(' · ') || 'Connecte le Wi-Fi, ou active le partage de connexion sur le téléphone.');
  if (env.hubExe) {
    const f = firewallState(snap.rules, env.hubExe, profiles);
    add('Réseau', 'firewall-hub', f.ok, f.ok ? 'Pare-feu : les téléphones peuvent joindre CastApp' : 'Pare-feu : les téléphones sont bloqués',
      f.ok ? '' : `${f.blocked.length ? 'Une règle bloque CastApp' : 'Aucune règle d’autorisation'} (profil ${[...f.blocked, ...f.missing].join(', ')}).`,
      f.ok ? null : { label: 'Autoriser (réseau local)' });
  }
  if (env.uxplay) {
    const f = firewallState(snap.rules, env.uxplay, profiles);
    add('Réseau', 'firewall-airplay', f.ok, f.ok ? 'Pare-feu : recopie AirPlay autorisée' : 'Pare-feu : la recopie AirPlay est bloquée',
      f.ok ? '' : `Profil ${[...new Set([...f.blocked, ...f.missing])].join(', ')} non autorisé pour uxplay.exe.`,
      f.ok ? null : { label: 'Autoriser (réseau local)' });
  }

  // ---- iPhone par cable
  const iphone = arr(snap.usb)[0];
  const appleSvc = arr(snap.services);
  const appleNet = adapters.find((a) => /apple mobile device ethernet/i.test(a.desc));
  add('iPhone (câble)', 'iphone-plugged', iphone ? true : null, iphone ? 'iPhone branché' : 'Aucun iPhone branché', iphone ? iphone.name : 'Branche le câble et touche « Se fier » sur l’iPhone.');
  const foreign = iphone && iphone.provider && !/apple|microsoft/i.test(iphone.provider);
  if (foreign) {
    add('iPhone (câble)', 'iphone-driver', false, 'Pilote iPhone remplacé par un autre logiciel',
      `Pilote « ${iphone.provider} » (${iphone.inf}), souvent installé par un logiciel de recopie (ex. iPhoneMirror). Tant qu’il est là, le partage de connexion USB ne peut pas fonctionner.`,
      /^oem\d+\.inf$/i.test(iphone.inf || '') ? {
        label: 'Retirer ce pilote',
        confirm: `Retirer le pilote « ${iphone.provider} » (${iphone.inf}) ?\n\nLe logiciel qui l’a installé (ex. iPhoneMirror) ne pourra plus utiliser l’iPhone en USB tant qu’il ne l’aura pas réinstallé. Débranche puis rebranche l’iPhone ensuite.`,
      } : null);
  }
  // trois installations possibles : iTunes classique (service), « Appareils Apple » du Store (paquet + processus),
  // et dans tous les cas la carte reseau « Apple Mobile Device Ethernet » prouve que le pilote fonctionne
  const appleRunning = appleSvc.some((x) => x.running) || arr(snap.processes).length > 0 || !!appleNet;
  const appleOk = appleRunning || appleSvc.length > 0 || arr(snap.appx).length > 0;
  const appleDetail = !appleOk ? 'Installe « Appareils Apple » (gratuit, Microsoft Store), puis rebranche l’iPhone.'
    : appleRunning ? ''
      : appleSvc.length ? 'Le service Apple est arrêté : redémarre le PC.' : 'Ouvre « Appareils Apple » une fois, iPhone branché.';
  add('iPhone (câble)', 'apple-support', appleOk, appleOk ? 'Composants Apple installés' : 'Composants Apple manquants', appleDetail,
    appleOk ? null : {
      label: 'Télécharger et installer',
      confirm: 'Télécharger « Appareils Apple » (éditeur : Apple Inc., gratuit) depuis le Microsoft Store et accepter ses conditions d’utilisation ?',
    });
  const tetherOk = appleNet && !String(appleNet.ip).startsWith('169.254.');
  add('iPhone (câble)', 'iphone-tether', tetherOk ? true : (iphone ? false : null), tetherOk ? 'Partage de connexion iPhone actif' : 'Partage de connexion iPhone non détecté',
    tetherOk ? `${appleNet.ip} · Le câble ne montre pas l’écran tout seul. Sur l’iPhone : Centre de contrôle → « Recopie de l’écran » → CastApp-1 (sans app ; pas encore confirmé par câble), ou l’app CastApp iOS → « Trouver le PC » (seulement si elle est installée, via TestFlight).` : 'Sur l’iPhone : Réglages → Partage de connexion → « Autoriser d’autres utilisateurs ».' + (foreign || !appleSvc.length ? ' Corrige d’abord les points ci-dessus.' : ''));

  // ---- Android par cable
  const rndis = adapters.find((a) => /rndis|remote ndis/i.test(a.desc));
  add('Android (câble)', 'android-tether', rndis ? true : null, rndis ? 'Partage de connexion USB Android actif' : 'Pas de partage de connexion Android',
    rndis ? rndis.ip : 'Sur le téléphone : Partage de connexion → Partage via USB. Puis, dans l’app : « Trouver le PC ».');
  add('Android (câble)', 'adb', env.adb ? true : false, env.adb ? 'adb présent (lancement automatique possible)' : 'adb manquant',
    env.adb ? '' : 'Android SDK Platform-Tools permet de lancer l’app depuis le PC (débogage USB activé).',
    env.adb ? null : { label: 'Télécharger et installer' });

  add('AirPlay', 'airplay', env.uxplay ? true : false, env.uxplay ? 'Récepteur AirPlay présent' : 'Récepteur AirPlay absent', env.uxplay ? '' : 'Réinstalle CastApp (UxPlay est inclus dans l’installeur).');
  return out;
}

/** commandes pare-feu : uniquement nos programmes, uniquement depuis le reseau local */
function firewallScript(name, program, rules) {
  const lines = [
    "$ErrorActionPreference='Stop'",
    // une regle "Bloquer" (fenetre Windows refusee) l'emporte sur toute autorisation : on retire celles de ce programme
    `Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -eq ${q(program)} } | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule`,
    `Get-NetFirewallRule -DisplayName ${q(name + '*')} -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
  ];
  for (const r of rules) {
    lines.push(`New-NetFirewallRule -DisplayName ${q(`${name} ${r.proto}`)} -Direction Inbound -Action Allow -Program ${q(program)} -Protocol ${r.proto}${r.ports ? ` -LocalPort ${r.ports}` : ''} -RemoteAddress LocalSubnet -Profile Any | Out-Null`);
  }
  return lines.join('\n');
}

/** execute un script avec elevation (fenetre UAC) */
async function elevated(script) {
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  const r = await ps(`try { $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { exit 1 }`, 180000);
  return r.ok;
}

function createDiagnostics({ port, hubExe, uxplay, adb }) {
  const env = () => ({ hubExe: hubExe(), uxplay: uxplay(), adb: adb() });
  let last = [];
  async function run() {
    if (process.platform !== 'win32') return { supported: false, checks: [] };
    const e = env();
    const snap = await snapshot([e.hubExe, e.uxplay]);
    if (!snap) return { supported: true, error: 'Lecture de l’état du PC impossible', checks: [] };
    last = evaluate(snap, e);
    last.snap = snap;
    return { supported: true, checks: [...last] };
  }
  /** applique la reparation d'un controle ; seulement un controle en echec issu du dernier diagnostic */
  async function fix(id) {
    const c = last.find((x) => x.id === id && x.fix);
    if (!c) return { ok: false, error: 'Rien à réparer (relance la vérification)' };
    const e = env();
    if (id === 'firewall-hub') {
      return { ok: await elevated(firewallScript(RULE_HUB, e.hubExe, [{ proto: 'TCP', ports: Number(port()) }, { proto: 'UDP', ports: DISCOVERY_PORT }])), error: 'Refusé ou échec' };
    }
    if (id === 'firewall-airplay') return { ok: await elevated(firewallScript(RULE_UX, e.uxplay, [{ proto: 'TCP' }, { proto: 'UDP' }])), error: 'Refusé ou échec' };
    if (id === 'iphone-driver') {
      const inf = last.snap && arr(last.snap.usb)[0]?.inf;
      if (!/^oem\d+\.inf$/i.test(inf || '')) return { ok: false, error: 'Pilote introuvable' };
      return { ok: await elevated(`pnputil /delete-driver ${inf} /uninstall /force; pnputil /scan-devices; exit 0`), error: 'Refusé ou échec', note: 'Débranche puis rebranche l’iPhone.' };
    }
    if (id === 'apple-support') {
      const done = await new Promise((resolve) => execFile('winget', ['install', '--id', APPLE_STORE_ID, '--source', 'msstore', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'],
        { windowsHide: true, timeout: 900000 }, (err) => resolve(!err)));
      if (done) return { ok: true, note: 'Installé. Rebranche l’iPhone, ouvre « Appareils Apple » une fois, puis « Revérifier ».' };
      // repli : ouvrir la fiche dans le Store (explorer.exe prenait cette adresse pour un dossier)
      const opened = await ps(`Start-Process ${q(`ms-windows-store://pdp/?ProductId=${APPLE_STORE_ID}`)}`);
      return opened.ok ? { ok: true, note: 'Le Microsoft Store s’ouvre : clique « Obtenir », puis « Revérifier ».' } : { ok: false, error: 'Ouvre le Microsoft Store et cherche « Appareils Apple ».' };
    }
    if (id === 'adb') {
      const r = await new Promise((resolve) => execFile('winget', ['install', '--id', 'Google.PlatformTools', '-e', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'],
        { windowsHide: true, timeout: 600000 }, (err) => resolve(!err)));
      return { ok: r, error: 'Téléchargement impossible (winget)', note: 'Installé. Ferme et relance CastApp.' };
    }
    return { ok: false, error: 'Réparation inconnue' };
  }
  return { run, fix };
}

module.exports = { createDiagnostics, evaluate, firewallState, firewallScript, APPLE_STORE_ID };
