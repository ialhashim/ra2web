# Builds a self-contained copy of the host: unzip it on a Windows PC that has the game, start ra2web.cmd.
#   powershell -ExecutionPolicy Bypass -File host\package.ps1 [-Version 0.1.0]
# Needs what a source checkout needs (see README.md): the patched ddraw.dll and audiocap.exe built,
# server\node_modules installed, ffmpeg and PyInstaller on this machine, cloudflared and livekit in .tools.
param([string]$Version = '0.1.0')
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$name = "ra2web-$Version-win64"
$out = Join-Path $root "dist\$name"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
$bin = Join-Path $out 'bin'
New-Item -ItemType Directory -Force $bin, (Join-Path $out 'maps') | Out-Null

function Need($path, $what) { if (-not (Test-Path $path)) { throw "$what is missing: $path" }; $path }
function RealPath($cmd) { $i = Get-Item (Get-Command $cmd).Source; if ($i.Target) { [string]$i.Target } else { $i.FullName } }

# programs
Copy-Item (RealPath node) (Join-Path $bin 'node.exe')
Copy-Item (RealPath ffmpeg) (Join-Path $bin 'ffmpeg.exe')
Copy-Item (Need (Join-Path $root '.build\cnc-ddraw\bin\Release\ddraw.dll') 'The patched ddraw.dll (host\build-ddraw.ps1)') $bin
Copy-Item (Need (Join-Path $root 'host\audiocap\target\release\audiocap.exe') 'audiocap.exe (cargo build --release in host\audiocap)') $bin
# the input injector as one program, so the PC needs no Python
$work = Join-Path $root '.build\pyinstaller'
python -m PyInstaller --onefile --noconfirm --clean --name ra2web-input --distpath $bin --workpath $work --specpath $work (Join-Path $root 'host\input.py') | Out-Null
Need (Join-Path $bin 'ra2web-input.exe') 'The packed input injector' | Out-Null

# the host itself
Copy-Item -Recurse (Join-Path $root 'web') $out
New-Item -ItemType Directory -Force (Join-Path $out 'server') | Out-Null
Copy-Item (Join-Path $root 'server\*.mjs'), (Join-Path $root 'server\package.json'), (Join-Path $root 'server\package-lock.json') (Join-Path $out 'server')
Push-Location (Join-Path $out 'server'); npm ci --omit=dev --no-audit --no-fund | Out-Null; Pop-Location
if ($LASTEXITCODE) { throw 'npm ci failed' }

# internet link and voice chat
foreach ($t in 'cloudflared\cloudflared.exe', 'livekit\livekit-server.exe', 'livekit\LICENSE') {
    $src = Need (Join-Path $root ".tools\$t") $t
    $dst = Join-Path $out ".tools\$t"
    New-Item -ItemType Directory -Force (Split-Path $dst) | Out-Null
    Copy-Item $src $dst
}

Copy-Item (Join-Path $root 'README.md'), (Join-Path $root 'THIRD-PARTY.md') $out
Set-Content -Encoding ascii (Join-Path $out 'ra2web.cmd') @'
@echo off
rem Starts the ra2web host and opens its page. Close this window to stop the host and its games.
cd /d "%~dp0"
set RA2WEB_OPEN=1
bin\node.exe server\server.mjs
pause
'@
Set-Content -Encoding ascii (Join-Path $out 'ra2web.json') @'
{
  "gameDir": "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Command & Conquer Red Alert II"
}
'@
Set-Content -Encoding ascii (Join-Path $out 'maps\README.txt') 'Put your own map files (.map, .yrm, .mpr) here. They show up in the map list of "New match".'

$zip = Join-Path $root "dist\$name.zip"
if (Test-Path $zip) { Remove-Item $zip }
& "$env:SystemRoot\System32\tar.exe" -a -c -f $zip -C (Join-Path $root 'dist') $name   # Windows' own tar writes zip; one from Git would not
if ($LASTEXITCODE) { throw 'zip failed' }
"{0}  ({1:N0} MB)" -f $zip, ((Get-Item $zip).Length / 1MB)
