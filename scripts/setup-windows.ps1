# CastApp - pull, installe l'app Android (USB), lance l'app Windows.
# Usage (PowerShell) :  powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1
# Prerequis : git, Node.js >= 18, adb (Android platform-tools) ; telephone en USB avec debogage USB active.
# Option -AirPlay : installe en plus UxPlay (recepteur "Recopie de l'ecran" pour iPhone sans app)
#   via MSYS2 (C:\msys64) : paquets GStreamer + compilation d'UxPlay -> C:\msys64\ucrt64\bin\uxplay.exe
#   Usage : powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -AirPlay
param([switch]$AirPlay)
$ErrorActionPreference = 'Stop'
$repo   = 'https://github.com/sergi242/castapp.git'
$branch = 'claude/wizardly-newton-fh3wz1'
$dir    = Join-Path $HOME 'castapp'

function Need($cmd, $hint) { if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd introuvable. $hint" } }
Need git  'Installe Git for Windows.'
Need node 'Installe Node.js 18+ (https://nodejs.org).'

# 1. pull
if (Test-Path (Join-Path $dir '.git')) {
  git -C $dir fetch origin $branch
  git -C $dir checkout $branch
  git -C $dir pull origin $branch
} else {
  git clone --branch $branch $repo $dir
}

# 2. APK Android : telecharge celui de la CI (gh) sinon compile en local (JDK 17 + SDK Android requis)
$apk = Join-Path $dir 'android\app\build\outputs\apk\debug\app-debug.apk'
if (Get-Command gh -ErrorAction SilentlyContinue) {
  try {
    $tmp = Join-Path $env:TEMP 'castapp-apk'
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    gh run download --repo sergi242/castapp --name castapp-android-apk --dir $tmp
    $apk = Join-Path $tmp 'app-debug.apk'
  } catch { Write-Host 'gh: telechargement impossible, compilation locale.' }
}
if (-not (Test-Path $apk)) {
  Push-Location (Join-Path $dir 'android'); .\gradlew.bat assembleDebug; Pop-Location
  $apk = Join-Path $dir 'android\app\build\outputs\apk\debug\app-debug.apk'
}

# 3. installer sur le telephone
if (Get-Command adb -ErrorAction SilentlyContinue) {
  adb devices
  adb install -r $apk
  if ($LASTEXITCODE -ne 0) { Write-Host "adb install a echoue (telephone non autorise ?). APK : $apk" }
} else { Write-Host "adb introuvable : copie $apk sur le telephone et installe-le a la main." }

# 3b. (option) UxPlay pour la recopie AirPlay : MSYS2 UCRT64 + GStreamer + compilation (UxPlay >= 1.73 requis)
if ($AirPlay) {
  $msys = 'C:\msys64'
  $bash = Join-Path $msys 'usr\bin\bash.exe'
  if (-not (Test-Path $bash)) {
    Need winget 'Installe MSYS2 a la main : https://www.msys2.org (dossier C:\msys64).'
    winget install --id MSYS2.MSYS2 -e --accept-package-agreements --accept-source-agreements
  }
  if (-not (Test-Path $bash)) { throw "MSYS2 introuvable dans $msys." }
  $env:MSYSTEM = 'UCRT64'; $env:CHERE_INVOKING = '1'
  # 1er passage : mise a jour du noyau MSYS2 (peut demander de relancer le script)
  & $bash -lc 'pacman -Syu --noconfirm'
  $pkgs = 'git mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-ninja mingw-w64-ucrt-x86_64-libplist ' +
          'mingw-w64-ucrt-x86_64-gstreamer mingw-w64-ucrt-x86_64-gst-plugins-base mingw-w64-ucrt-x86_64-gst-plugins-good ' +
          'mingw-w64-ucrt-x86_64-gst-plugins-bad mingw-w64-ucrt-x86_64-gst-libav'
  & $bash -lc "pacman -S --needed --noconfirm $pkgs"
  if ($LASTEXITCODE -ne 0) { throw 'pacman a echoue (relance le script).' }
  # meme version que la CI + correctif du plantage apres l'appairage par code (-pin)
  $patch = (Join-Path $dir 'hub\tools\uxplay-pin-digest-fix.patch') -replace '\\','/'
  & $bash -lc "set -e; cd ~; if [ ! -d UxPlay ]; then git clone https://github.com/FDH2/UxPlay; fi; cd UxPlay; git fetch origin; git checkout -f dcbeb072d537521037d9a3f99e9ce00cf0a93b71; git apply --ignore-whitespace '$patch'; mkdir -p build; cd build; cmake .. -G Ninja; ninja; cmake --install . --prefix `$HOME/../../ucrt64"
  if ($LASTEXITCODE -ne 0) { throw 'Compilation UxPlay echouee (voir https://github.com/FDH2/UxPlay#building-uxplay-on-microsoft-windows-using-msys2-with-the-mingw-64-compiler).' }
  $ux = Join-Path $msys 'ucrt64\bin\uxplay.exe'
  & $ux -v
  Write-Host "UxPlay installe : $ux"
  Write-Host 'Pare-feu : accepte la fenetre au 1er lancement (reseaux prives), ou en PowerShell ADMINISTRATEUR :'
  Write-Host "  New-NetFirewallRule -DisplayName 'UxPlay (CastApp)' -Direction Inbound -Program '$ux' -Action Allow -Profile Private -Protocol Any"
  Write-Host 'Puis dans CastApp : bouton "Recopie AirPlay" en haut.'
}

# 4. lancer l'app Windows (pare-feu : autorise les reseaux prives a la 1re ouverture)
Push-Location (Join-Path $dir 'hub')
npm install
npm run app
Pop-Location
