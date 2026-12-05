# Builds cnc-ddraw 7.1.0.1 (the version shipped with the CnCNet client) with the ra2web
# remote-input patch, and drops the result into each seat folder (never into the Steam install).
param([string]$SeatsDir = (Join-Path $PSScriptRoot "..\.seats"))
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$src = Join-Path $root '.build\cnc-ddraw'
if (-not (Test-Path $src)) {
    git clone -q https://github.com/FunkyFr3sh/cnc-ddraw.git $src
    git -C $src checkout -q 39f1472
    git -C $src apply (Join-Path $PSScriptRoot 'ddraw-remote-input.patch')
}
$ms = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -requires Microsoft.Component.MSBuild -find 'MSBuild\**\Bin\MSBuild.exe' | Select-Object -First 1
& $ms (Join-Path $src 'cnc-ddraw.sln') /nologo /v:minimal /m /p:Configuration=Release /p:Platform=x86
if ($LASTEXITCODE) { throw "build failed" }
$dll = Get-ChildItem $src -Recurse -Filter ddraw.dll | Sort-Object LastWriteTime -Descending | Select-Object -First 1
foreach ($seat in Get-ChildItem ([IO.Path]::GetFullPath($SeatsDir)) -Directory) {
    $dst = Join-Path $seat.FullName 'ddraw.dll'
    Remove-Item -LiteralPath $dst -Force -ErrorAction SilentlyContinue   # drop the hardlink first
    Copy-Item -LiteralPath $dll.FullName -Destination $dst
    "installed patched ddraw.dll -> $dst"
}
