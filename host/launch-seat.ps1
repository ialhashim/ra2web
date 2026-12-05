# Launches one seat's game instance through Syringe (same way the CnCNet client does).
param(
    [Parameter(Mandatory)][int]$Seat,
    [string]$SeatsDir = (Join-Path $PSScriptRoot "..\.seats"),
    # Output device the game plays into (name substring). Pick one nobody listens to, so the host PC
    # only hears the stream. Pass '' to use the default speakers.
    [string]$AudioDevice = 'Steam Streaming Speakers'
)
$ErrorActionPreference = 'Stop'
$dir = Join-Path ([IO.Path]::GetFullPath($SeatsDir)) "seat$Seat"
$env:CNC_DDRAW_REMOTE_INPUT = '1'   # only honoured by the patched ddraw.dll (build-ddraw.ps1); stock build ignores it
$env:CNC_DDRAW_DSOUND_DEVICE = $AudioDevice
$env:CNC_DDRAW_REMOTE_CURSOR = '1'   # hide the in-game cursor; the browser draws it instead
$env:CNC_DDRAW_REMOTE_VIDEO = '60'   # the game offers its picture on a pipe (60 a second): no window has to be filmed
$args_ = '-i=Ares.dll -i=CnCNet-Spawner.dll -i=Phobos.dll gamemd-spawn.exe --args="-SPAWN -LOG -CD"'
$p = Start-Process -FilePath (Join-Path $dir 'Syringe.exe') -ArgumentList $args_ -WorkingDirectory $dir -PassThru
"seat$Seat syringe pid $($p.Id)"
