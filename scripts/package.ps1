# Builds the release app and installs shortcuts. Run:  powershell -ExecutionPolicy Bypass -File scripts\package.ps1
# Everything big stays on D: (the repo's drive). Only the two tiny .lnk files land on C: (Desktop and Start menu).
param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Temp files from the Rust linker and Node go to D: while this script runs.
$tmp = Join-Path $root '.build-tmp'
New-Item -ItemType Directory -Force $tmp | Out-Null
$env:TEMP = $tmp; $env:TMP = $tmp
if (-not $env:CARGO_HOME) { throw 'CARGO_HOME is not set. Refusing to build: Rust would use the C: drive.' }
if ($env:CARGO_HOME -notmatch '^[Dd]:') { throw "CARGO_HOME is $env:CARGO_HOME, not on D:. Refusing to build." }
$env:npm_config_cache = Join-Path $root '.npm-cache'

$appDir = Join-Path $root 'app'
$exe = Join-Path $appDir 'VoiceADE.exe'

if (-not $SkipBuild) {
    # --no-bundle: skip installer tools, which would download to C:. The app runs from this folder anyway.
    npm run tauri -- build --no-bundle
    if ($LASTEXITCODE -ne 0) { throw 'tauri build failed' }
}
# Copy the fresh build into app\. A running app locks its exe, so ask the user to quit it first.
$built = Join-Path $root 'src-tauri\target\release\t3-voice-sidecar.exe'
New-Item -ItemType Directory -Force $appDir | Out-Null
if ((Test-Path $built) -and (-not (Test-Path $exe) -or (Get-Item $built).LastWriteTime -gt (Get-Item $exe).LastWriteTime)) {
    if (Get-Process -Name VoiceADE -ErrorAction SilentlyContinue) { throw 'VoiceADE is running. Quit it (gear, Quit app), then run this script again with -SkipBuild.' }
    Copy-Item $built $exe -Force
}
if (-not (Test-Path $exe)) { throw "$exe not found. Run without -SkipBuild." }

$shell = New-Object -ComObject WScript.Shell
$links = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'VoiceADE.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'VoiceADE.lnk')
)
foreach ($path in $links) {
    $link = $shell.CreateShortcut($path)
    $link.TargetPath = $exe
    $link.WorkingDirectory = $root
    $link.IconLocation = "$exe,0"
    $link.Description = 'Talk to T3 Code with your voice'
    $link.Save()
    Write-Host "shortcut: $path"
}
Write-Host "app: $exe"
