# Third-party programs in a release zip

A release bundles these programs unchanged, except cnc-ddraw, which is built with this project's patch.
Each stays under its own licence.

| File | Project | Licence |
|---|---|---|
| `bin/node.exe` | [Node.js](https://nodejs.org) | MIT and others, see nodejs.org |
| `bin/ffmpeg.exe` | [FFmpeg](https://ffmpeg.org), BtbN GPL build | GPL v3 |
| `bin/ddraw.dll` | [cnc-ddraw](https://github.com/FunkyFr3sh/cnc-ddraw) 7.1.0.1 with `host/ddraw-remote-input.patch` | MIT |
| `bin/ra2web-input.exe` | `host/input.py` packed with [PyInstaller](https://pyinstaller.org) (includes the Python runtime) | PSF licence; PyInstaller bootloader exception |
| `.tools/cloudflared/cloudflared.exe` | [cloudflared](https://github.com/cloudflare/cloudflared) | Apache 2.0 |
| `.tools/livekit/livekit-server.exe` | [LiveKit server](https://github.com/livekit/livekit) | Apache 2.0 |
| `server/node_modules/` | npm packages listed in `server/package-lock.json` | see each package |

The game itself is not included and is needed on the host PC.
