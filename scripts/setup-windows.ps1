# CastApp - pull, installe l'app Android (USB), lance l'app Windows.
# Usage (PowerShell) :  powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1
# Prerequis : git, Node.js >= 18, adb (Android platform-tools) ; telephone en USB avec debogage USB active.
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

# 4. lancer l'app Windows (pare-feu : autorise les reseaux prives a la 1re ouverture)
Push-Location (Join-Path $dir 'hub')
npm install
npm run app
Pop-Location
