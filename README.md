# ra2web

Play Red Alert 2: Yuri's Revenge with friends from a browser. One Windows PC (the host) owns the game
and runs one copy of it per player; everyone else opens a link, picks a seat and plays. Nothing is
installed on the players' side, and the game's own folder on the host is never changed.

## What it does

**Playing**
- Each player gets a seat: a live 60 fps picture of their own game, its sound, and mouse and keyboard
  control, in Chrome, Edge or Safari. Fullscreen passes Ctrl+number, Esc and the function keys to the game.
- Voice chat and webcams between players.
- A join link with a four-digit session code. Over the internet through a Cloudflare quick tunnel, with
  a direct browser-to-host connection when the network allows it; on the LAN without either.
- Hand a seat to someone else, ask for a seat, or watch any seat.
- Per player: video quality, picture scaling, volume. Remembered on the host by player name.

**Matches**
- Set up a match in the browser: map list with search and previews, game mode, sides, colours, start
  positions, teams and every option of the installed CnCNet client. Your own maps go into `maps/`.
- A new match waits at the start until someone presses "Start the match", so everyone can take a seat.
- Checkpoints about once a minute. "Go back to here" restarts every game from a checkpoint; earlier
  matches can be continued the same way.
- Pause for everyone.
- Settings that change while the match runs: game speed, computer difficulty, short game, MCV repacks,
  destroyable bridges, build by ally, crates.
- Each seat's game can have its own picture size (1024×768 to 1920×1080). Changing it saves the match
  and starts the games again from that save.
- "No peeking": players watch only their own seat and their team's until they are defeated.

**Computer players**
- A seat nobody is playing can be played by the computer, and handed back to a person at any time.
  The computer also takes over when a player leaves.
- Fixes for the game's own computer player: attack teams that wait forever in the base and units that
  were sent out and got lost are put back to work.
- Seats nobody ever took stay in the match for latecomers, and are closed out once every computer
  player is beaten so the match can end.

## Requirements (host PC)

- Windows 10 or 11, 64-bit, with a graphics card that can encode H.264 (AMD, NVIDIA or Intel).
- Red Alert 2: Yuri's Revenge with the CnCNet client files (the folder that contains
  `gamemd-spawn.exe`, `Syringe.exe`, `Resources\` and `INI\`).
- For game sound: an audio output device named "Steam Streaming Speakers" (installed by Steam's
  Remote Play), or another device named in `RA2WEB_AUDIO_DEVICE`. Without it every game plays on
  the host's own speakers at once (each seat's stream still has only its own game); the host
  window prints a warning when the device is missing.

Players only need a current browser.

## Setup from a release (no tools needed)

1. Download `ra2web-<version>-win64.zip` from the Releases page and unzip it anywhere.
2. Open `ra2web.json` and set `gameDir` to your game folder, if it is not the default Steam one.
3. Start `ra2web.cmd`. A browser tab opens on the host's own page; the window also prints the public
   link to send to friends.
4. In the page: the top-left button opens the match panel. Set up a match, take a seat, press
   "Start the match".

Closing the `ra2web.cmd` window stops the host and all its games.

## Setup from source

Needed on the host: Node.js 20 or newer, Python 3.10 or newer, ffmpeg on the PATH, Rust (for the audio
capture), Visual Studio Build Tools with the C++ workload (for the patched `ddraw.dll`), git.

```powershell
git clone https://github.com/ialhashim/ra2web.git
cd ra2web
cd server; npm install; cd ..
cd host\audiocap; cargo build --release; cd ..\..
powershell -ExecutionPolicy Bypass -File host\build-ddraw.ps1
```

Optional, each in its own folder under `.tools\`:
- `.tools\cloudflared\cloudflared.exe` for the public link (without it the host works on the LAN only).
- `.tools\livekit\livekit-server.exe` for voice and webcams on the LAN. For voice over the internet,
  put a LiveKit Cloud project into `livekit-cloud.json`: `{ "url": "wss://...", "apiKey": "...", "apiSecret": "..." }`.

Start the host:

```powershell
node server\server.mjs
```

It prints the local address with the session code, and the public link once the tunnel is up.

To build the release zip yourself: `powershell -ExecutionPolicy Bypass -File host\package.ps1 -Version 0.1.0`
(writes `dist\ra2web-0.1.0-win64.zip`).

## Settings

`ra2web.json` next to the folders (or the environment variable in brackets):

| Key | Meaning | Default |
|---|---|---|
| `gameDir` (`RA2WEB_GAME_DIR`) | the game folder | the Steam install |
| `port` (`PORT`) | port of the host's page | 8787 |
| `audioDevice` (`RA2WEB_AUDIO_DEVICE`) | the sound output device the games play on (part of its name); pick another unused one when a streaming program such as Sunshine listens to the default one | Steam Streaming Speakers |

Environment variables only:

| Variable | Meaning | Default |
|---|---|---|
| `RA2WEB_TUNNEL=0` | no public link | on when cloudflared is there |
| `RA2WEB_ENCODER` | ffmpeg H.264 encoder to use | picked automatically |
| `RA2WEB_BITRATE`, `RA2WEB_FPS` | default video bitrate and frame rate | `5M`, 60 |
| `RA2WEB_AI_GRACE_SECONDS` | how long an abandoned seat waits before the computer plays it | 10 |
| `RA2WEB_CODE_HOURS` | lifetime of a session code | 24 |
| `RA2WEB_SHOW_GAMES=1` | keep the game windows visible on the host | hidden |

## How it works

- `server/server.mjs` serves the page and holds one WebSocket per browser for video, sound and input.
  Only seats somebody is watching are captured and encoded (ffmpeg, hardware H.264, Opus).
- `server/match.mjs` does what the CnCNet client does before a game: it builds a private game folder
  per seat (hard links and copies under `.seats/`), writes `spawn.ini` and the map, starts the games,
  and keeps the checkpoints under `.checkpoints/`.
- `host/ddraw-remote-input.patch` is a patch for [cnc-ddraw](https://github.com/FunkyFr3sh/cnc-ddraw).
  Inside each game it hands out video frames, takes input, and carries out orders that must happen on
  the same frame in every game of a match (the computer taking a seat, a changed setting, a save).
- `host/input.py` delivers input and those orders to the game windows.
- `host/audiocap` captures the sound of one game process.
- `web/index.html` is the whole page.

Files the host writes, all next to the folders and none of them in git: `.seats/`, `.checkpoints/`,
`.session.json`, `.state.json`, `.prefs.json`, `.sizes.json`.

The seats' game folders share the game's files through hard links, which only work within one drive.
When the game is on another drive than ra2web, the host keeps them on the game's drive instead of in
`.seats/`: in `ra2web-seats` next to the game folder, or at the top of that drive. The host window
says so when it does. The game's own folder is not written to in either case.

## Limits

- Tested with up to eight seats on one PC; every seat is a full copy of the game running on the host.
- The game build is checked before a match starts: the host knows one build of `gamemd-spawn.exe`
  (the one shipped with the current CnCNet YR client) and refuses others.
- Options that are part of the map rules (AI modifier, crate frequency, "no Yuri" and the like) are
  fixed when a match starts.

Third-party programs shipped in a release are listed in `THIRD-PARTY.md`.
