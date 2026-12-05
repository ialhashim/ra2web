# Builds isolated per-seat game folders so several game instances can run side by side.
# Big/binary files are hardlinked (no extra disk, originals untouched), configs are copied,
# read-only asset folders are junctioned. Nothing is written into the Steam install.
param(
    [string]$GameDir = "C:\Program Files (x86)\Steam\steamapps\common\Command & Conquer Red Alert II",
    [string]$SeatsDir = (Join-Path $PSScriptRoot "..\.seats"),
    [int]$Seats = 2,
    [int]$FirstSeat = 1,   # number of the first seat folder; a second match can run beside the first (e.g. -FirstSeat 3)
    [int]$Width = 1280,
    [int]$Height = 720,
    [int]$BasePort = 51234,
    [int]$AIPlayers = 0,
    [int]$GameSpeed = 1,   # 0 = fastest ... 6 = slowest. 1 is the usual online speed; -Test uses 0
    [switch]$Test,         # test match: fastest speed, which makes stream lag easy to see
    [int]$Seed = (Get-Random -Minimum 1 -Maximum 2000000000)
)
$ErrorActionPreference = 'Stop'
if ($Test -and -not $PSBoundParameters.ContainsKey('GameSpeed')) { $GameSpeed = 0 }
$SeatsDir = [IO.Path]::GetFullPath($SeatsDir)
New-Item -ItemType Directory -Force $SeatsDir | Out-Null

$copyExt  = '.ini', '.txt', '.log', '.config', ''
$skipLike = '*.sav', '*.doc', 'unins*', '*.lnk', 'syringe.log', 'spawn.ini', 'steam_*'
$junction = 'Resources', 'INI', 'Maps', 'Taunts', 'RMCache'
$realDirs = 'debug', 'Saved Games', 'Screenshots'

function Set-IniValue([string[]]$lines, [string]$section, [string]$key, [string]$value) {
    $out = New-Object System.Collections.Generic.List[string]
    $in = $false; $done = $false
    foreach ($l in $lines) {
        if ($l -match '^\[(.+)\]\s*$') {
            if ($in -and -not $done) { $out.Add("$key=$value"); $done = $true }
            $in = ($Matches[1] -eq $section)
        } elseif ($in -and $l -match "^\s*$([regex]::Escape($key))\s*=") {
            if (-not $done) { $out.Add("$key=$value"); $done = $true }
            continue
        }
        $out.Add($l)
    }
    if (-not $done) { if (-not $in) { $out.Add("[$section]") }; $out.Add("$key=$value") }
    return $out.ToArray()
}

for ($n = $FirstSeat; $n -lt $FirstSeat + $Seats; $n++) {
    $seat = Join-Path $SeatsDir "seat$n"
    New-Item -ItemType Directory -Force $seat | Out-Null

    foreach ($f in Get-ChildItem -LiteralPath $GameDir -File) {
        if ($skipLike | Where-Object { $f.Name -like $_ }) { continue }
        $dst = Join-Path $seat $f.Name
        if ($copyExt -contains $f.Extension.ToLower()) {
            Copy-Item -LiteralPath $f.FullName -Destination $dst -Force
        } elseif (-not (Test-Path -LiteralPath $dst)) {
            try { New-Item -ItemType HardLink -Path $dst -Target $f.FullName | Out-Null }
            catch { Copy-Item -LiteralPath $f.FullName -Destination $dst -Force }
        }
    }
    # The installed spawner build has no SkipCreateAppMutex option, so apply the same jump the
    # newer open-source spawner does (0x6BBE56 -> 0x6BBEE3) to a private COPY of the exe.
    $exe = Join-Path $seat 'gamemd-spawn.exe'
    Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue   # drop hardlink, never patch the original
    $bytes = [IO.File]::ReadAllBytes((Join-Path $GameDir 'gamemd-spawn.exe'))
    $pe = [BitConverter]::ToInt32($bytes, 0x3C)
    $nsec = [BitConverter]::ToUInt16($bytes, $pe + 6)
    $sec = $pe + 24 + [BitConverter]::ToUInt16($bytes, $pe + 20)
    $rva = 0x6BBE56 - [BitConverter]::ToInt32($bytes, $pe + 52)
    $off = -1
    for ($i = 0; $i -lt $nsec; $i++) {
        $va = [BitConverter]::ToInt32($bytes, $sec + $i * 40 + 12)
        $rs = [BitConverter]::ToInt32($bytes, $sec + $i * 40 + 16)
        $rp = [BitConverter]::ToInt32($bytes, $sec + $i * 40 + 20)
        if ($rva -ge $va -and $rva -lt $va + $rs) { $off = $rp + $rva - $va }
    }
    $expect = 0x68, 0x14, 0x0F, 0x84, 0x00   # push offset mutexName
    if ($off -lt 0 -or (Compare-Object $bytes[$off..($off + 4)] $expect)) { throw "unexpected gamemd-spawn.exe build; not patching" }
    0xE9, 0x88, 0x00, 0x00, 0x00 | ForEach-Object -Begin { $j = 0 } -Process { $bytes[$off + $j] = $_; $j++ }
    # Right after that jump every game opens a second, shared mutex and waits up to 30 seconds to own
    # it. The second game on the PC gets it and keeps it, so the third and every later one sits out
    # the full 30 seconds before it starts. Wait 0 ms instead (0x6BBF13: push 30000 -> push 0).
    $wait = $off + (0x6BBF13 - 0x6BBE56)
    if (Compare-Object $bytes[$wait..($wait + 4)] (0x68, 0x30, 0x75, 0x00, 0x00)) { throw "unexpected gamemd-spawn.exe build; not patching" }
    $bytes[$wait + 1] = 0; $bytes[$wait + 2] = 0
    [IO.File]::WriteAllBytes($exe, $bytes)

    foreach ($d in $junction) {
        $src = Join-Path $GameDir $d; $dst = Join-Path $seat $d
        if ((Test-Path -LiteralPath $src) -and -not (Test-Path -LiteralPath $dst)) {
            New-Item -ItemType Junction -Path $dst -Target $src | Out-Null
        }
    }
    foreach ($d in $realDirs) { New-Item -ItemType Directory -Force (Join-Path $seat $d) | Out-Null }

    # --- spawn.ini: direct UDP peers on loopback, no tunnel ---
    $s = @(
        '[Settings]', "Name=Seat$n", 'Scenario=spawnmap.ini', 'UIGameMode=Standard', 'UIMapName=Spike',
        "PlayerCount=$Seats", "Side=$(($n - $FirstSeat) % 9)", 'IsSpectator=False', "Color=$($n - $FirstSeat)",
        "AIPlayers=$AIPlayers", "Seed=$Seed", 'AutoSurrender=False', 'FrameSendRate=2', 'Protocol=0',
        'GameID=1001', "Port=$($BasePort + $n)", 'ShortGame=True', 'MCVRedeploy=True', 'MultiEngineer=False',
        'AlliesAllowed=True', 'BridgeDestroy=True', 'BuildOffAlly=True', 'Ra2Mode=False', 'Crates=False',
        'AutoSaveInterval=1800', 'AutoSaveCount=5', 'ShowMPSaveGameButton=True', 'Credits=10000', 'UnitCount=0',
        "GameSpeed=$GameSpeed", 'Bases=Yes', 'FogOfWar=No', 'ReconnectTimeout=1400', 'Superweapons=True',
        'ContinueWithoutHumans=True', 'SkipScoreScreen=False', ''
    )
    $o = 1
    for ($m = $FirstSeat; $m -lt $FirstSeat + $Seats; $m++) {
        if ($m -eq $n) { continue }
        $s += "[Other$o]", "Name=Seat$m", "Side=$(($m - $FirstSeat) % 9)", 'IsSpectator=False', "Color=$($m - $FirstSeat)",
              'Ip=127.0.0.1', "Port=$($BasePort + $m)", ''
        $o++
    }
    Set-Content -LiteralPath (Join-Path $seat 'spawn.ini') -Value $s -Encoding ascii

    # --- video: windowed, fixed size, keep running when unfocused ---
    $dd = Get-Content -LiteralPath (Join-Path $seat 'ddraw.ini')
    $ddSet = [ordered]@{ windowed = 'true'; fullscreen = 'false'; width = '0'; height = '0'; border = 'true'
        posX = "$(40 + ($n - 1) * 60)"; posY = "$(40 + ($n - 1) * 60)"; savesettings = '0'; resizable = 'false'
        noactivateapp = 'true'; center_window = '0'; maxfps = '60' }
    foreach ($k in $ddSet.Keys) { $dd = Set-IniValue $dd 'ddraw' $k $ddSet[$k] }
    Set-Content -LiteralPath (Join-Path $seat 'ddraw.ini') -Value $dd -Encoding ascii

    $ra = Get-Content -LiteralPath (Join-Path $seat 'RA2MD.INI')
    $ra = Set-IniValue $ra 'Video' 'ScreenWidth' "$Width"
    $ra = Set-IniValue $ra 'Video' 'ScreenHeight' "$Height"
    $ra = Set-IniValue $ra 'Video' 'Video.Windowed' 'True'
    $ra = Set-IniValue $ra 'Debug' 'SkipCreateAppMutex' 'True'   # allow several instances at once
    Set-Content -LiteralPath (Join-Path $seat 'RA2MD.INI') -Value $ra -Encoding ascii

    "seat$n ready: $seat (udp $($BasePort + $n))"
}
