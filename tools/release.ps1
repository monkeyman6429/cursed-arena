# Cursed Arena release: bump version +0.1, push to GitHub Pages, build the Quest APK,
# install it on a connected headset and copy it to Downloads.
#   powershell -ExecutionPolicy Bypass -File tools\release.ps1            # bump and release
#   powershell -ExecutionPolicy Bypass -File tools\release.ps1 -NoBump    # rebuild current version
param([switch]$NoBump, [switch]$NoInstall)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$node = Join-Path $env:LOCALAPPDATA 'Programs\node-v26.14.0-win-x64'
$jdk = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs\Java') -Directory | Where-Object Name -like 'jdk-17*' | Select-Object -First 1).FullName
$sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$root = Join-Path $env:LOCALAPPDATA 'CursedArena'
$env:JAVA_HOME = $jdk; $env:ANDROID_HOME = $sdk
$env:Path = "$node;$jdk\bin;$env:ProgramFiles\Git\cmd;$env:LOCALAPPDATA\Programs\GitHubCLI\Program Files\GitHub CLI;$env:Path"
$env:BW_CORE = "$node\node_modules\@meta-quest\bubblewrap-cli\node_modules\@meta-quest\bubblewrap-core"

# 1. Version: +0.1 per update (1.0 -> 1.1 -> ...), versionCode = versionName x 10.
$vf = Join-Path $repo 'version.json'
$v = Get-Content $vf -Raw | ConvertFrom-Json
if (-not $NoBump) {
  $code = [int]$v.versionCode + 1
  $v.versionCode = $code
  $v.versionName = ('{0:0.0}' -f ($code / 10)).Replace(',', '.')
  ($v | ConvertTo-Json) | Set-Content -Encoding utf8 $vf
}
$name = $v.versionName
Write-Host "== Cursed Arena v$name (code $($v.versionCode))"

# 2. Publish the web build (the APK loads it from GitHub Pages).
Push-Location $repo
git add -A
git diff --cached --quiet
if ($LASTEXITCODE -ne 0) { git commit -q -m "Release v$name"; git push -q }
Pop-Location

# 3. Regenerate the Quest wrapper with the new version and build + sign it.
node (Join-Path $PSScriptRoot 'gen-twa.js') "$root\twa" 'https://monkeyman6429.github.io/cursed-arena/manifest.webmanifest' $name "$root\signing\cursedarena.keystore" "$root\signing\passwords.json"
$p = Get-Content "$root\signing\passwords.json" | ConvertFrom-Json
$env:BUBBLEWRAP_KEYSTORE_PASSWORD = $p.keystorePassword; $env:BUBBLEWRAP_KEY_PASSWORD = $p.keyPassword
Push-Location "$root\twa"
bubblewrap build --skipPwaValidation
if ($LASTEXITCODE -ne 0) { throw 'bubblewrap build failed' }
Pop-Location
$apk = Join-Path $root "CursedArena-$name.apk"
Copy-Item "$root\twa\app-release-signed.apk" $apk -Force

# 4. Share copy in Downloads, then install on the headset if one is connected.
$dl = Join-Path $env:USERPROFILE 'Downloads'
Copy-Item $apk $dl -Force
Write-Host "Copied to $dl\CursedArena-$name.apk"
if (-not $NoInstall) {
  $adb = Join-Path $sdk 'platform-tools\adb.exe'
  $dev = & $adb devices | Select-String "`tdevice$"
  if ($dev) { & $adb install -r $apk } else { Write-Host 'No headset connected: skipped install.' }
}
