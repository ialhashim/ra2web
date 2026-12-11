// ra2web host. Runs on the PC that owns the game.
//
//   Game video, game audio, input : one WebSocket per browser. Video is hardware-encoded H.264,
//                        audio is Opus (both via ffmpeg), decoded in the browser with WebCodecs.
//                        Only seats that someone is watching are captured and encoded.
//   Voice and webcams  : LiveKit room (WebRTC). LiveKit Cloud when livekit-cloud.json exists
//                        ({ "url": "wss://...", "apiKey": "...", "apiSecret": "..." }), otherwise a
//                        local livekit-server that only works on the LAN.
//   Internet           : optional Cloudflare quick tunnel (.tools/cloudflared/cloudflared.exe).
//   Joining            : 4-digit session code -> signed identity + LiveKit token.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import nodeDataChannel from 'node-datachannel';
import { createMatches } from './match.mjs';
import { AccessToken } from 'livekit-server-sdk';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A packaged copy (host/package.ps1) brings its own programs in "bin": node, ffmpeg, the input
// injector, the audio capture and the patched ddraw.dll. From source they come from the machine.
const BIN = path.join(ROOT, 'bin');
if (fs.existsSync(BIN)) process.env.PATH = `${BIN};${process.env.PATH}`;
const packaged = (name, other) => (fs.existsSync(path.join(BIN, name)) ? path.join(BIN, name) : other);
// ra2web.json next to the folders: { "gameDir": "..." } and anything else that would be an RA2WEB_ variable
let config = {}; try { config = JSON.parse(fs.readFileSync(path.join(ROOT, 'ra2web.json'), 'utf8')) || {}; } catch { /* none */ }
const PORT = Number(process.env.PORT || config.port || 8787);
const LK_PORT = Number(process.env.LK_PORT || 7880);
const FPS = Number(process.env.RA2WEB_FPS || 60);
const BITRATE = process.env.RA2WEB_BITRATE || '5M';
const KEY_SECONDS = Number(process.env.RA2WEB_KEYFRAME_SECONDS || 2);
const AI_GRACE = Number(process.env.RA2WEB_AI_GRACE_SECONDS || 10) * 1000; // how long a seat may stand empty before the computer plays it
const AUDIO_BITRATE = process.env.RA2WEB_AUDIO_BITRATE || '96k';
const rand = (n, alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789') =>
  Array.from(crypto.randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');

// ---- session (kept out of git). The join code is replaced once it is older than RA2WEB_CODE_HOURS
// (checked at start, and hourly while nobody is connected), so a leaked invite link stops working.
// Players who already joined keep their signed identity and get back in without the new code;
// delete the file to shut everyone out. ----
const CODE_HOURS = Number(process.env.RA2WEB_CODE_HOURS || 24);
const newCode = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');
const SESSION_FILE = path.join(ROOT, '.session.json');
let session;
try { session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { session = null; }
if (!session || !/^\d{4}$/.test(session.code)) {
  session = { apiKey: 'API' + rand(12), apiSecret: crypto.randomBytes(32).toString('base64url'), code: newCode(), created: Date.now() };
  fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
}
function rotateCodeIfOld() {
  if (session.created && Date.now() - session.created < CODE_HOURS * 3600_000) return false;
  if (session.created) { session.code = newCode(); console.log(`session code expired - new code ${session.code}`); }
  session.created = Date.now(); // files from before codes expired start their clock now
  fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
  return true;
}
rotateCodeIfOld();
const ROOM = 'ra2web';
const sign = (identity) => crypto.createHmac('sha256', session.apiSecret).update(identity).digest('base64url');
const pub = (identity) => (identity ? 'u-' + sign(identity).slice(0, 16).toLowerCase().replace(/[^a-z0-9]/g, 'x') : null); // what other players see; cannot be turned back into the identity
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ---- pick the best available H.264 encoder once ----
// Each viewer picks a video bitrate (settings in the viewer); viewers of a seat that picked the same
// one share an encoder. Tight rate-control window (about 100 ms of bitrate): during big movement -
// scrolling the map, explosions - the encoder lowers quality for those frames instead of sending
// large ones, so motion stays smooth and latency flat.
const QUALITIES = [1000, 2000, 3000, 5000, 8000, 12000, 20000]; // kbit/s
const DEFAULT_Q = QUALITIES.includes(parseFloat(BITRATE) * 1000) ? parseFloat(BITRATE) * 1000 : 5000;
const ENCODERS = (kbps) => {
  const br = `${kbps}k`, vbv = String(kbps * 100);
  return {
    h264_amf: ['-pix_fmt', 'nv12', '-c:v', 'h264_amf', '-usage', 'ultralowlatency', '-quality', 'speed', '-rc', 'vbr_latency', '-b:v', br, '-maxrate', br, '-bufsize', vbv, '-enforce_hrd', '1', '-header_insertion_mode', 'idr', '-forced_idr', '1'],
    // bgr0 as it comes from the game: the graphics card converts the colours, not ffmpeg on the CPU
    h264_nvenc: ['-pix_fmt', 'bgr0', '-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-rc', 'cbr', '-b:v', br, '-maxrate', br, '-bufsize', vbv, '-forced-idr', '1'],
    h264_qsv: ['-pix_fmt', 'nv12', '-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', br, '-maxrate', br, '-bufsize', vbv],
    libx264: ['-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-x264-params', 'repeat-headers=1', '-b:v', br, '-maxrate', br, '-bufsize', vbv],
  };
};
function pickEncoder() {
  const want = process.env.RA2WEB_ENCODER;
  for (const name of want ? [want] : Object.keys(ENCODERS(DEFAULT_Q))) {
    try {
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30', '-t', '0.5',
        ...ENCODERS(DEFAULT_Q)[name], '-f', 'null', '-'], { stdio: 'ignore', timeout: 20000 });
      return name;
    } catch { /* try next */ }
  }
  return 'libx264';
}
const ENCODER = pickEncoder();

// ---- LiveKit (voice, webcams) ----
const children = new Set();
let lkCloud = null;
try { lkCloud = JSON.parse(fs.readFileSync(path.join(ROOT, 'livekit-cloud.json'), 'utf8')); } catch { /* not configured */ }
if (lkCloud && !(lkCloud.url && lkCloud.apiKey && lkCloud.apiSecret)) { console.error('livekit-cloud.json needs url, apiKey and apiSecret; ignoring it'); lkCloud = null; }
const lkKey = lkCloud ? lkCloud.apiKey : session.apiKey, lkSecret = lkCloud ? lkCloud.apiSecret : session.apiSecret;
if (!lkCloud) {
  const lkDir = path.join(ROOT, '.tools', 'livekit');
  const lkYaml = path.join(lkDir, 'livekit.yaml');
  fs.writeFileSync(lkYaml, [
    `port: ${LK_PORT}`, 'rtc:', `  tcp_port: ${LK_PORT + 1}`, `  udp_port: ${LK_PORT + 2}`,
    `  use_external_ip: ${process.env.RA2WEB_EXTERNAL_IP === '1'}`,
    'logging:', '  level: error', 'keys:', `  ${session.apiKey}: ${session.apiSecret}`, '',
  ].join('\n'));
  const lk = spawn(path.join(lkDir, 'livekit-server.exe'), ['--config', lkYaml], { stdio: ['ignore', 'ignore', 'inherit'] });
  lk.on('exit', (c) => console.log('livekit-server exited', c));
  children.add(lk);
}
const stopAll = (code) => { for (const c of children) { try { c.kill(); } catch {} } process.exit(code === 1 ? 1 : 0); };
process.on('SIGINT', stopAll); process.on('SIGTERM', stopAll);
// A helper process failing (ffmpeg, the injector, cloudflared) must never take the whole session down.
process.on('uncaughtException', (e) => {
  // A second host on the same PC cannot work (the page's address is taken) and must not linger half-started.
  if (e?.code === 'EADDRINUSE' && e.port === PORT) {
    console.error(`
ra2web is already running on this PC (port ${PORT} is in use).
Use the host that is open: http://localhost:${PORT}/  - or close it first, then start again.`);
    return stopAll(1);
  }
  console.error('host error (continuing):', e);
});

// ---- internet: Cloudflare quick tunnel. Started detached and reused by the next host start when it
// is still running; watched, and restarted (with a new address) if it dies. ----
let publicUrl = '';
const CLOUDFLARED = path.join(ROOT, '.tools', 'cloudflared', 'cloudflared.exe');
function startTunnel() {
  if (process.env.RA2WEB_TUNNEL === '0' || !fs.existsSync(CLOUDFLARED)) return;
  const stateFile = path.join(path.dirname(CLOUDFLARED), 'tunnel.json'), logFile = path.join(path.dirname(CLOUDFLARED), 'tunnel.log');
  // alive = that process id exists AND is cloudflared (ids get reused by unrelated programs)
  const alive = (pid) => { try { return /cloudflared/i.test(execFileSync('tasklist', ['/FI', `PID eq ${Number(pid)}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' })); } catch { return false; } };
  const announce = (url, pid) => {
    publicUrl = url; console.log(`public link: ${publicUrl}/?code=${session.code}`); broadcastState();
    // asked without waiting: a check that blocks this process holds up the video of every seat for its ~100 ms
    const watch = setInterval(() => execFile('tasklist', ['/FI', `PID eq ${Number(pid)}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }, (err, out) => {
      if (!err && /cloudflared/i.test(out)) return;
      clearInterval(watch); publicUrl = ''; console.log('tunnel stopped - starting a new one'); broadcastState(); startTunnel();
    }), 10_000);
  };
  let saved = null; try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* none */ }
  if (saved && saved.port === PORT && saved.url && alive(saved.pid)) return announce(saved.url, saved.pid);
  fs.writeFileSync(logFile, '');
  const log = fs.openSync(logFile, 'a');
  const t = spawn(CLOUDFLARED, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { detached: true, windowsHide: true, stdio: ['ignore', log, log] });
  t.on('error', (e) => console.error('tunnel:', e.message));
  t.unref(); fs.closeSync(log);
  const started = Date.now();
  const poll = setInterval(() => {
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(fs.readFileSync(logFile, 'utf8'));
    if (m) { clearInterval(poll); fs.writeFileSync(stateFile, JSON.stringify({ pid: t.pid, port: PORT, url: m[0] })); announce(m[0], t.pid); }
    else if (Date.now() - started > 5000 && !alive(t.pid)) { clearInterval(poll); console.log('tunnel failed to start - retrying in 15 s'); setTimeout(startTunnel, 15_000); }
  }, 500);
}

async function lkToken(identity, name, grants) {
  const at = new AccessToken(lkKey, lkSecret, { identity, name, ttl: '12h' });
  at.addGrant({ room: ROOM, roomJoin: true, ...grants });
  return at.toJwt();
}

// ---- input injector (posts to the patched cnc-ddraw; never touches the host's real mouse). It also
// reports each game's current cursor shape: the game's own cursor is hidden in the picture and the
// browsers draw it themselves. Restarted automatically if it ever exits. ----
let injector = null;
const inject = (o) => { if (injector && injector.stdin.writable) injector.stdin.write(JSON.stringify(o) + '\n'); };
const trackCursors = () => inject({ t: 'track', hwnds: [...seats.values()].map((s) => s.info.hwnd) });
const asks = new Map(); let askId = 0; // questions to the injector that get an answer line back
function askInjector(o) {
  return new Promise((resolve) => {
    const id = ++askId, done = (r) => { clearTimeout(timer); asks.delete(id); resolve(r); };
    const timer = setTimeout(() => done({ ok: false, err: 'no answer' }), 15000);
    asks.set(id, done); inject({ ...o, id });
  });
}
function startInjector() {
  const exe = packaged('ra2web-input.exe', '');
  const p = exe ? spawn(exe, ['remote'], { stdio: ['pipe', 'pipe', 'inherit'] }) : spawn('python', ['-I', path.join(ROOT, 'host', 'input.py'), 'remote'], { stdio: ['pipe', 'pipe', 'inherit'] });
  injector = p; children.add(p);
  let out = '', gone = false;
  const again = (why) => { if (gone) return; gone = true; children.delete(p); if (injector === p) injector = null; console.error(`input injector stopped (${why}) - restarting`); setTimeout(startInjector, 1500); };
  p.on('error', (e) => again(e.message)); p.on('exit', (c) => again(`exit ${c}`)); p.stdin.on('error', () => {});
  p.stdout.on('data', (d) => {
    out += d; let i;
    while ((i = out.indexOf('\n')) >= 0) {
      let e; try { e = JSON.parse(out.slice(0, i)); } catch { e = null; } out = out.slice(i + 1);
      if (e && e.id && asks.has(e.id)) asks.get(e.id)(e);
      else if (e) for (const s of seats.values()) if (s.info.hwnd === e.hwnd) { s.cur.f = e.f; s.curDirty = true; }
    }
  });
  trackCursors();
}

// ---- seats ----
const seats = new Map();   // seat number -> Seat
const clients = new Set(); // { ws, identity, name, watch, needKey }
const names = new Map();   // identity -> display name
const releaseTimers = new Map();
// Who plays which seat is remembered across game-window hiccups and host restarts, so people get
// their seat back without doing anything.
const OWNERS_FILE = path.join(ROOT, '.state.json');
let owners = {}; try { owners = JSON.parse(fs.readFileSync(OWNERS_FILE, 'utf8')).owners || {}; } catch { /* first run */ }
const saveOwners = () => { try { fs.writeFileSync(OWNERS_FILE, JSON.stringify({ owners })); } catch {} };
// What each person set in their browser (volume, quality, the last match setup, ...), by name. The
// public link changes with every host start and a browser keeps its settings per address, so the
// host keeps a copy and hands it back when the person joins.
const PREFS_FILE = path.join(ROOT, '.prefs.json'), PREF_KEYS = ['vol', 'muted', 'q', 'scale', 'pplOff', 'people', 'stats', 'setup'];
let prefs = {}; try { prefs = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')) || {}; } catch { /* first run */ }
let prefsTimer = null;
const prefKey = (name) => String(name || '').trim().toLowerCase();
function setPref(name, k, v) {
  if (!PREF_KEYS.includes(k) || typeof v !== 'string' || v.length > 8000 || !prefKey(name)) return;
  (prefs[prefKey(name)] ||= {})[k] = v;
  clearTimeout(prefsTimer); prefsTimer = setTimeout(() => { try { fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs)); } catch {} }, 1000);
}
const connected = (identity) => [...clients].some((c) => c.identity === identity);
function holdSeatFor(identity, ms) { // release the seat unless its player (re)connects in time
  clearTimeout(releaseTimers.get(identity));
  releaseTimers.set(identity, setTimeout(() => {
    releaseTimers.delete(identity);
    for (const s of seats.values()) if (s.controller === identity) s.setController(null);
    for (const n of Object.keys(owners)) if (owners[n] === identity) delete owners[n];
    saveOwners(); broadcastState();
  }, ms));
}
// Bytes a viewer may have queued before frames are skipped: about 0.75 s of their chosen bitrate, so a
// slow link falls behind by at most that instead of drifting seconds late. Looser right after a (re)start.
const backlogLimit = (c) => (Date.now() < c.lenientUntil ? 4_000_000 : Math.max(200_000, c.q * 1000 / 8 * 0.75));
const AUDIOCAP = packaged('audiocap.exe', path.join(ROOT, 'host', 'audiocap', 'target', 'release', 'audiocap.exe'));
const AUD = Buffer.from([0, 0, 1, 9]);
const findAud = (b, from) => { const i = b.indexOf(AUD, from); return i < 0 ? -1 : i > 0 && b[i - 1] === 0 ? i - 1 : i; };
// 'key' | 'delta' | null (no picture data, e.g. a lone delimiter when encoder and filter both add one)
function frameType(au) {
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      const t = au[i + 3] & 0x1f;
      if (t === 5 || t === 7) return 'key';
      if (t === 1) return 'delta';
      i += 3;
    }
  }
  return null;
}

const videoPipe = (pid) => { try { return fs.readdirSync('\\\\.\\pipe\\').includes(`ra2web-video-${pid}`) ? `\\\\.\\pipe\\ra2web-video-${pid}` : null; } catch { return null; } };
// One encoder for one seat at one bitrate; runs only while someone is watching it.
class VideoStream {
  constructor(seat, kbps) { this.seat = seat; this.kbps = kbps; this.ff = null; this.buf = Buffer.alloc(0); this.gop = []; this.stopTimer = null; }
  watchers() { return this.seat.watchers().filter((c) => c.q === this.kbps); }
  sync() {
    if (this.watchers().length) { clearTimeout(this.stopTimer); this.stopTimer = null; if (!this.ff) this.start(); }
    else if (this.ff && !this.stopTimer) this.stopTimer = setTimeout(() => { this.stopTimer = null; if (!this.watchers().length) this.stop(); }, 5000);
  }
  start() {
    const { hwnd, w, h, seat, pid } = this.seat.info;
    // The picture comes straight from the game: the patched ddraw.dll offers its frames on a pipe
    // (see remote_video in the cnc-ddraw patch), so the game's window does not have to be on the
    // screen. A game without that pipe (an older ddraw.dll) is filmed through its window instead.
    const direct = videoPipe(pid);
    const source = direct
      ? ['-f', 'rawvideo', '-pixel_format', 'bgr0', '-video_size', `${w}x${h}`, '-framerate', String(FPS), '-i', direct]
      : ['-f', 'lavfi', '-i', `gfxcapture=hwnd=${hwnd}:capture_cursor=0:max_framerate=${FPS}`, '-vf', `hwdownload,format=bgra,scale=${w}:${h}:flags=fast_bilinear`];
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...source,
      ...ENCODERS(this.kbps)[ENCODER], '-g', String(FPS * KEY_SECONDS), '-bf', '0',
      // A self-contained keyframe every couple of seconds, so viewers can start or recover anywhere. Forced
      // explicitly because some hardware encoders ignore -g in their low-latency modes.
      '-force_key_frames', `expr:gte(t,n_forced*${KEY_SECONDS})`,
      '-bsf:v', 'h264_metadata=aud=insert', '-f', 'h264', '-flush_packets', '1', 'pipe:1'], { stdio: ['ignore', 'pipe', 'inherit'] });
    this.ff = ff; children.add(ff); this.buf = Buffer.alloc(0); this.gop = [];
    // filming the window only until the game offers its own picture (it starts doing so a moment after its window appears)
    if (!direct) { const again = setInterval(() => { if (this.ff !== ff) return clearInterval(again); if (videoPipe(pid)) { clearInterval(again); ff.kill(); } }, 2000); }
    ff.stdout.on('data', (d) => this.onVideo(d));
    const ended = (wait) => { children.delete(ff); if (this.ff === ff) { this.ff = null; setTimeout(() => seats.get(seat) === this.seat && this.sync(), wait); } };
    ff.on('exit', () => ended(1000)); ff.on('error', (e) => { console.error('ffmpeg:', e.message); ended(10_000); });
    console.log(`seat${seat}: video on (${ENCODER}, ${w}x${h}, ${this.kbps} kbit/s${direct ? '' : ', filming the window'})`);
  }
  stop() { clearTimeout(this.stopTimer); this.stopTimer = null; const ff = this.ff; this.ff = null; this.gop = []; if (ff) { ff.kill(); console.log(`seat${this.seat.info.seat}: video off (${this.kbps} kbit/s)`); } }
  onVideo(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    let start = findAud(this.buf, 0);
    if (start < 0) return;
    for (;;) {
      const next = findAud(this.buf, start + 4);
      if (next < 0) break;
      this.emit(this.buf.subarray(start, next));
      start = next;
    }
    this.buf = Buffer.from(this.buf.subarray(start));
  }
  emit(au) {
    const type = frameType(au);
    if (!type) return;
    const key = type === 'key';
    const head = Buffer.alloc(9); head[0] = key ? 1 : 0; head.writeDoubleLE(Date.now(), 1);
    const msg = Buffer.concat([head, au]);
    if (key) this.gop = [];
    this.gop.push(msg); // kept so a new watcher starts instantly instead of waiting for the next keyframe
    for (const c of this.watchers()) {
      if (c.fast.readyState !== 1) continue;
      if (c.needKey) { if (!key) continue; c.needKey = false; }
      if (c.fast.bufferedAmount > backlogLimit(c)) { c.needKey = true; continue; } // slow link: skip ahead to the next keyframe
      c.fast.send(msg, { binary: true });
    }
  }
  sendGop(c) { c.needKey = !this.gop.length; c.lenientUntil = Date.now() + 4000; if (c.fast.readyState === 1) for (const m of this.gop) c.fast.send(m, { binary: true }); }
}

class Seat {
  constructor(info) { this.info = info; this.controller = null; this.streams = new Map(); this.audioStop = null; this.audio = null; this.request = null; this.requestAt = 0; this.declined = new Map(); this.cur = { f: 0, x: 0, y: 0 }; this.curDirty = false; this.held = { keys: new Set(), btns: new Set() };
    this.ai = null; this.autoAI = false; this.aiNow = false; this.aiBusy = false; this.aiOff = false; this.aiFails = 0; this.aiRetry = 0; this.idleSince = 0; }
  // ---- computer player. A seat somebody has played is never left standing: when its player is gone
  // (disconnected, or let go of the seat) for AI_GRACE, the game's own computer player takes the house
  // over, and hands it back the moment a person takes the seat - the same player returning, or a
  // friend who joins mid-game. The switch is made inside every game of the match on the same frame
  // (see WM_REMOTE_AI in the cnc-ddraw patch), so the match stays in sync.
  //   ai      what the game says: true = computer has the house (null = not known yet)
  //   autoAI  computer should play whenever nobody is at the seat
  attended() { return !!this.controller && connected(this.controller); }
  async syncAI() {
    if (this.aiBusy || this.aiOff) return;
    const now = Date.now(), here = () => seats.get(this.info.seat) === this;
    if (now < this.aiRetry) return;
    if (this.attended()) this.idleSince = 0; else if (!this.idleSince) this.idleSince = now;
    this.aiBusy = true;
    try {
      if (this.ai === null) { // first look, also after a host restart: the game knows who has the house
        const r = await askInjector({ t: 'probe', hwnd: this.info.hwnd });
        if (!here()) return;
        if (!r.ok) { this.aiRetry = now + 5000; return; } // still loading
        this.ai = !!r.ai; if (r.ai) { this.autoAI = true; this.aiNow = true; } // the computer keeps the house across a host restart, without a pause
        broadcastState();
      }
      const want = !this.attended() && this.autoAI && (this.aiNow || now - this.idleSince >= AI_GRACE);
      if (want === this.ai) return;
      const all = [...seats.values()].filter((o) => o.info.match === this.info.match).map((o) => o.info.hwnd);
      // The switch must reach every game of the match, or they fall out of sync. While the match is
      // starting, some of its games may not be found yet or not be running yet: wait for all of them.
      if (all.length < this.info.players) { this.aiRetry = now + 3000; return; }
      const r = await askInjector({ t: 'ai', hwnd: this.info.hwnd, all, on: want });
      if (!here()) return;
      if (r.wait) { this.aiRetry = Date.now() + 3000; return; }
      if (typeof r.ai === 'boolean') this.ai = r.ai;
      if (r.ok) { this.aiFails = 0; console.log(`seat${this.info.seat}: ${this.ai ? 'computer player took over' : 'back in human hands'} (house ${r.house}, frame ${r.at ?? r.frame})`); }
      else {
        this.aiRetry = Date.now() + 15000;
        if (r.defeated || ++this.aiFails >= 3) this.aiOff = true; // house is out of the game, or these games cannot do it
        console.error(`seat${this.info.seat}: computer player switch failed (${r.defeated ? 'house defeated' : r.err})${this.aiOff ? ' - giving up for this game' : ''}`);
      }
      broadcastState();
    } finally { this.aiBusy = false; }
  }
  // Every change of player goes through here: whatever the previous player was holding down is let go
  // first, otherwise the game keeps scrolling or dragging with nobody at the controls.
  setController(identity) {
    if (this.controller === identity) return;
    this.releaseInput(); this.controller = identity; this.request = null;
    if (identity) { this.autoAI = true; this.aiNow = false; } // played once: the computer covers for them from now on
    setTimeout(() => this.syncAI(), 0);
    if (identity) owners[this.info.seat] = identity; else delete owners[this.info.seat];
    saveOwners();
  }
  input(e) {
    if (e.t === 'key' && Number.isInteger(e.vk)) e.down ? this.held.keys.add(e.vk & 0xff) : this.held.keys.delete(e.vk & 0xff);
    if (e.t === 'down') this.held.btns.add(e.b || 0); if (e.t === 'up') this.held.btns.delete(e.b || 0);
    if (Number.isFinite(e.x) && Number.isFinite(e.y)) { this.cur.x = e.x; this.cur.y = e.y; this.curDirty = true; }
    inject({ hwnd: this.info.hwnd, t: e.t, x: e.x, y: e.y, b: e.b, vk: e.vk, down: e.down, ch: typeof e.ch === 'string' && [...e.ch].length === 1 ? e.ch : undefined });
  }
  releaseInput() {
    for (const vk of this.held.keys) inject({ hwnd: this.info.hwnd, t: 'key', vk, down: false });
    for (const b of this.held.btns) inject({ hwnd: this.info.hwnd, t: 'up', b, x: this.cur.x, y: this.cur.y });
    this.held.keys.clear(); this.held.btns.clear();
  }
  watchers() { return [...clients].filter((c) => c.watch === this.info.seat); }
  syncVideo() {
    const ws = this.watchers();
    for (const c of ws) if (!this.streams.has(c.q)) this.streams.set(c.q, new VideoStream(this, c.q));
    for (const v of this.streams.values()) v.sync();
    if (ws.length) { clearTimeout(this.audioStop); this.audioStop = null; if (!this.audio) this.startAudio(); }
    else if (this.audio && !this.audioStop) this.audioStop = setTimeout(() => { this.audioStop = null; if (!this.watchers().length) this.stopAudio(); }, 5000);
  }
  stopVideo() { for (const v of this.streams.values()) v.stop(); }
  sendGop(c) { this.streams.get(c.q)?.sendGop(c); }

  // -- game audio: per-process loopback -> Opus -> same WebSocket as the video --
  startAudio() {
    if (!fs.existsSync(AUDIOCAP)) return;
    const cap = spawn(AUDIOCAP, [String(this.info.pid)], { stdio: ['ignore', 'pipe', 'inherit'] });
    const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0',
      '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
      '-c:a', 'libopus', '-b:a', AUDIO_BITRATE, '-application', 'lowdelay', '-frame_duration', '20',
      '-page_duration', '1', '-flush_packets', '1', '-f', 'ogg', 'pipe:1'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const audio = { cap, enc }; this.audio = audio; children.add(cap); children.add(enc);
    cap.on('error', (e) => { console.error('audiocap:', e.message); done(); }); enc.on('error', (e) => { console.error('ffmpeg (audio):', e.message); done(); });
    cap.stdout.pipe(enc.stdin); enc.stdin.on('error', () => {});
    // Ogg pages -> Opus packets (a packet ends at the first segment shorter than 255 bytes)
    let buf = Buffer.alloc(0), parts = [];
    enc.stdout.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      for (;;) {
        if (buf.length < 27) break;
        if (buf.readUInt32BE(0) !== 0x4f676753) { const i = buf.indexOf('OggS'); buf = i < 0 ? Buffer.alloc(0) : buf.subarray(i); continue; }
        const n = buf[26]; if (buf.length < 27 + n) break;
        let body = 0; for (let i = 0; i < n; i++) body += buf[27 + i];
        if (buf.length < 27 + n + body) break;
        let off = 27 + n;
        for (let i = 0; i < n; i++) {
          const len = buf[27 + i]; parts.push(buf.subarray(off, off + len)); off += len;
          if (len < 255) { this.emitAudio(Buffer.concat(parts)); parts = []; }
        }
        buf = buf.subarray(off);
      }
    });
    const done = () => { children.delete(cap); children.delete(enc); try { cap.kill(); enc.kill(); } catch {}
      if (this.audio === audio) { this.audio = null; setTimeout(() => seats.get(this.info.seat) === this && this.syncVideo(), 2000); } };
    cap.on('exit', done); enc.on('exit', done);
  }
  emitAudio(pkt) {
    if (!pkt.length || pkt.subarray(0, 4).toString('latin1') === 'Opus') return; // stream headers
    const head = Buffer.alloc(9); head[0] = 2; head.writeDoubleLE(Date.now(), 1);
    const msg = Buffer.concat([head, pkt]);
    for (const c of this.watchers()) if (c.fast.readyState === 1 && c.fast.bufferedAmount < 1_500_000) c.fast.send(msg, { binary: true });
  }
  stopAudio() { const a = this.audio; this.audio = null; if (a) { try { a.cap.kill(); a.enc.kill(); } catch {} } }
  close() { clearTimeout(this.audioStop); this.releaseInput(); this.stopVideo(); this.stopAudio(); }
}

// Rescan game windows so seats that are launched, closed or relaunched are picked up without a host restart.
const SCAN_PS = `
Add-Type -Namespace U -Name W -MemberDefinition '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; } [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd); [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x, y; } [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags); [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i); [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);'
[void][U.W]::SetProcessDPIAware()
$park = PARK_GAMES
SCAN_PASS
$pipes = if ($park) { [IO.Directory]::GetFiles('\\\\.\\pipe\\') | ForEach-Object { $_.Substring(9) } } else { @() }
Get-Process gamemd-spawn -ErrorAction SilentlyContinue | ForEach-Object {
  if ([U.W]::IsIconic($_.MainWindowHandle)) { [void][U.W]::ShowWindowAsync($_.MainWindowHandle, 4) } # a minimised window cannot be captured: restore it without stealing focus
  $r = New-Object U.W+RECT; [void][U.W]::GetClientRect($_.MainWindowHandle, [ref]$r)
  if ($park -and $r.r -gt 100 -and $pipes -contains "ra2web-video-$($_.Id)") {
    # A game that hands over its picture itself needs no place on the screen: off the desktop it goes,
    # and off the taskbar (a "tool window" has no button there).
    $w = New-Object U.W+RECT; [void][U.W]::GetWindowRect($_.MainWindowHandle, [ref]$w)
    if ($w.l -ne -32000) {
      $h = $_.MainWindowHandle; $ex = [U.W]::GetWindowLong($h, -20)
      [void][U.W]::ShowWindow($h, 0); [void][U.W]::SetWindowLong($h, -20, ($ex -bor 0x80) -band (-bnot 0x40000))
      [void][U.W]::SetWindowPos($h, [IntPtr]1, -32000, -32000, 0, 0, 0x0011); [void][U.W]::ShowWindow($h, 4)
    }
  }
  '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.Id, [int64]$_.MainWindowHandle, $r.r, $r.b, $_.Path, ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() }`;
// One long-lived PowerShell does the scanning (a new process every few seconds cost a CPU spike each
// time). It prints one batch of lines per pass, ended by a line saying END.
function scanSeats() {
  const script = SCAN_PS.replace('PARK_GAMES', process.env.RA2WEB_SHOW_GAMES === '1' ? '$false' : '$true').replace('SCAN_PASS', 'while ($true) {') + "\n'END'; [Console]::Out.Flush(); Start-Sleep -Seconds 3 }";
  const p = spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  children.add(p);
  let out = '', gone = false;
  const again = () => { if (gone) return; gone = true; children.delete(p); setTimeout(scanSeats, 3000); };
  p.on('error', again); p.on('exit', again);
  p.stdout.on('data', (d) => {
    out += d; let i;
    while ((i = out.indexOf('END')) >= 0) { const batch = out.slice(0, i); out = out.slice(i + 3); seatsFound(batch); }
  });
}
// Games launched together share the Seed in their spawn.ini: that is "the same match".
function spawnValue(exe, key, none) { try { return new RegExp(`^${key}=(.*)$`, 'm').exec(fs.readFileSync(path.join(path.dirname(exe), 'spawn.ini'), 'utf8'))[1].trim(); } catch { return none; } }
function matchOf(exe) { return spawnValue(exe, 'Seed', 'unknown'); }
// End of a match. Every game then shows the same score screen and would sit on it until somebody
// presses Continue - also the games nobody is looking at. So the lowest seat of the match keeps its
// score screen and the other games are closed: everybody's browser falls back to the seat that is
// left, and all look at the one score screen together. The game says in its log when it gets there.
function scoreScreenUp(info) {
  try {
    const file = path.join(info.dir, 'debug', 'debug.log'), st = fs.statSync(file);
    if (st.mtimeMs < info.started) return false; // still the log of the game before this one
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(Math.min(st.size, 32768));
    try { fs.readSync(fd, buf, 0, buf.length, st.size - buf.length); } finally { fs.closeSync(fd); }
    return buf.includes('ready to proceed to score screen');
  } catch { return false; }
}
function matchesOver() {
  for (const s of seats.values()) {
    if (s.over || !s.info.dir || !scoreScreenUp(s.info)) continue;
    const all = [...seats.values()].filter((o) => o.info.match === s.info.match).sort((a, b) => a.info.seat - b.info.seat);
    console.log(`match over: score screen stays on seat${all[0].info.seat}`);
    for (const o of all) {
      o.over = true; o.aiOff = true; // nothing left for a computer player to do
      if (o !== all[0]) try { process.kill(o.info.pid); } catch {}
    }
  }
}
function seatsFound(out) {
  {
    {
      const found = new Map();
      for (const line of out.split(/\r?\n/)) {
        const [pid, hwnd, w, h, exe, started] = line.split('|');
        const m = exe && /seat(\d+)/i.exec(exe);
        if (!m || !Number(hwnd)) continue;
        const old = seats.get(m[1]);
        if (Number(w) > 100) found.set(m[1], { seat: m[1], pid: +pid, hwnd: +hwnd, w: +w & ~1, h: +h & ~1, started: +started || 0, match: matchOf(exe), players: +spawnValue(exe, 'PlayerCount', 0) || 0, dir: path.dirname(exe) });
        else if (old && old.info.pid === +pid) found.set(m[1], old.info); // minimised for a moment: same game, keep the seat as it is
      }
      let changed = false;
      for (const [n, s] of seats) if (found.get(n)?.pid !== s.info.pid) { s.close(); seats.delete(n); changed = true; console.log(`seat${n}: game closed`); } // also a relaunch between two looks: a new game is a new seat
      for (const [n, info] of found) {
        const s = seats.get(n);
        if (!s) {
          const ns = new Seat(info); seats.set(n, ns); changed = true;
          if (matches.current?.loaded !== null && matches.current && matches.seatPlan(+n)?.computer && owners[n]) { delete owners[n]; saveOwners(); } // the computer had this seat at the checkpoint: it starts with it, a person takes over from there
          const owner = owners[n]; // give the seat back to whoever was playing it
          if (owner && ![...seats.values()].some((o) => o.controller === owner)) { ns.controller = owner; ns.autoAI = true; if (!connected(owner) && !releaseTimers.has(owner)) holdSeatFor(owner, 90_000); }
          if (matches.seatPlan(+n)?.computer && !ns.controller) { ns.autoAI = true; ns.aiNow = true; } // set up as a computer seat
          ns.syncVideo(); console.log(`seat${n}: found (pid ${info.pid}, ${info.w}x${info.h})`);
        }
        else if (s.info.hwnd !== info.hwnd || s.info.w !== info.w || s.info.h !== info.h) { s.info = info; s.stopVideo(); s.stopAudio(); s.syncVideo(); changed = true; }
      }
      if (!matches.current?.paused) matchesOver();
      if (!found.size) matches.gamesGone();
      if (changed) { broadcastState(); trackCursors(); }
    }
  }
}

function stateMsg() {
  const people = [...new Map([...clients].map((c) => [c.identity, { id: pub(c.identity), name: c.name }])).values()];
  return JSON.stringify({ t: 'state', now: Date.now(), people, match: matches.state(), invite: publicUrl ? `${publicUrl}/?code=${session.code}` : '', seats: [...seats.values()].sort((a, b) => a.info.seat - b.info.seat).map((s) => ({
    seat: s.info.seat, w: s.info.w, h: s.info.h, started: s.info.started, controller: pub(s.controller), controllerName: names.get(s.controller) || null, watchers: s.watchers().length,
    ai: s.ai === true, defeated: !!s.defeated, auto: s.autoAI, aiOff: s.aiOff, away: !!s.controller && !connected(s.controller) })) });
}
function broadcastState() { const m = stateMsg(); for (const c of clients) if (c.ws.readyState === 1) c.ws.send(m); }

// Cursor shape and position, at most 30 times a second. The player only needs the shape (their own
// pointer gives the position); spectators also get where the player is pointing.
const curMsg = (s) => JSON.stringify({ t: 'cur', seat: s.info.seat, ...s.cur });
setInterval(() => {
  for (const s of seats.values()) {
    if (!s.curDirty) continue; s.curDirty = false;
    const m = curMsg(s);
    for (const c of s.watchers()) if (c.fast.readyState === 1) c.fast.send(m);
  }
}, 33);

// ---- matches: set up in the browser, started by this process, with checkpoints and pause (match.mjs) ----
const GAME_DIR = process.env.RA2WEB_GAME_DIR || config.gameDir || 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Command & Conquer Red Alert II';
if (!fs.existsSync(path.join(GAME_DIR, 'gamemd-spawn.exe'))) console.error(`The game was not found in "${GAME_DIR}" (no gamemd-spawn.exe). Put its folder into ra2web.json as "gameDir"; until then no match can start.`);
const matches = createMatches({
  root: ROOT, gameDir: GAME_DIR, audioDevice: process.env.RA2WEB_AUDIO_DEVICE ?? config.audioDevice, onChange: () => broadcastState(),
  // pause: every game of the match is frozen at the same instant (and released the same way), so none of them misses the others
  aiSeats: () => [...seats.values()].filter((s) => s.ai).map((s) => +s.info.seat),
  // a setting changes in every game of the match on the same frame
  option: async (opt, value) => { const all = [...seats.values()].map((s) => s.info.hwnd); if (!all.length || all.length < (matches.current?.plan.seats || 0)) return { ok: false, wait: true }; return askInjector({ t: 'option', all, opt, value }); },
  // every game of a new match is found and has begun to run
  ready: async (n) => {
    if (seats.size < n) return false;
    for (const s of seats.values()) { if (s.aiBusy) return false; const r = await askInjector({ t: 'probe', hwnd: s.info.hwnd }); if (!r.ok || !(r.frame >= 45)) return false; }
    return true;
  },
  hold: async (name, n) => !!(await askInjector({ t: 'hold', name, n })).ok,
  save: async () => { const s = [...seats.values()].find((x) => !x.over && x.ai !== true); /* the game only takes orders from a house a person plays */ if (!s) return false; const r = await askInjector({ t: 'save', hwnd: s.info.hwnd }); return !!r.ok; },
  freeze: async (on) => { const pids = [...seats.values()].map((s) => s.info.pid); if (!pids.length) return false; const r = await askInjector({ t: 'freeze', pids, on }); return !!r.ok; },
});
// A seat nobody has taken stays in the match, so someone who joins late can still jump in. Each time
// a player is defeated the host looks again: once every computer player is beaten, the seats nobody
// took are closed out (the house is defeated in every game on the same frame), so the match can end
// instead of waiting for them.
let closingOut = false, beaten = { match: null, count: -1, due: false };
setInterval(async () => {
  const cur = matches.current;
  if (!cur || cur.paused || matches.busy || closingOut) return;
  const all = [...seats.values()];
  if (!all.length || all.length < cur.plan.seats || all.some((s) => s.over || s.aiBusy)) return;
  closingOut = true;
  try {
    if (beaten.match !== cur) beaten = { match: cur, count: 0, due: false }; // a new match, or one started again from a checkpoint
    const r = await askInjector({ t: 'houses', hwnd: all[0].info.hwnd });
    if (!r.ok || matches.current !== cur) return;
    for (const s of all) { // which seat is out of the match: for "no peeking", and shown in the browser
      if (s.house === undefined) { const p = await askInjector({ t: 'probe', hwnd: s.info.hwnd }); if (p.ok) s.house = p.house; }
      const out = !!r.houses.find((h) => h.i === s.house)?.defeated;
      if (out !== !!s.defeated) { s.defeated = out; enforcePeek(); broadcastState(); }
    }
    const count = r.houses.filter((h) => h.defeated).length;
    if (count > beaten.count) beaten.due = true; // someone was defeated since the last look
    beaten.count = count;
    if (!beaten.due) return;
    const free = all.filter((s) => !s.controller && s.ai === false && !owners[s.info.seat]);
    if (!free.length || free.length === all.length || r.houses.some((h) => !h.human && !h.defeated)) { beaten.due = false; return; } // nobody to close out, nobody playing at all, or a computer player is still in it
    let left = 0;
    for (const s of free) {
      const p = await askInjector({ t: 'probe', hwnd: s.info.hwnd });
      if (matches.current !== cur || s.controller) continue;
      if (!p.ok) { left++; continue; }
      if (p.defeated || p.ai) continue;
      const o = await askInjector({ t: 'option', all: all.map((x) => x.info.hwnd), opt: 11, value: p.house });
      if (o.ok) console.log(`seat${s.info.seat}: nobody took it and the computer players are beaten - closed out`); else left++;
    }
    beaten.due = left > 0; // a game that did not take it is asked again at the next look
  } finally { closingOut = false; }
}, 3000);

// "No peeking": while it is on, a person with a seat sees only that seat and those of their team,
// until their own player is defeated or the match is over. People without a seat watch what they like.
function mayWatch(identity, seat) {
  const cur = matches.current;
  if (!cur?.plan.noPeek) return true;
  const n = Object.keys(owners).find((k) => owners[k] === identity);
  const mine = [...seats.values()].find((s) => s.controller === identity) || (n && seats.get(n));
  if (!mine || mine.over || mine.defeated || String(mine.info.seat) === String(seat)) return true;
  const a = cur.plan.players[+mine.info.seat - 1]?.team, b = cur.plan.players[+seat - 1]?.team;
  return !!a && a === b;
}
function enforcePeek() { // whoever is watching a seat they may not see goes back to their own
  for (const c of clients) {
    if (!c.watch || mayWatch(c.identity, c.watch)) continue;
    const prev = seats.get(c.watch), own = [...seats.values()].find((s) => s.controller === c.identity);
    c.watch = own ? own.info.seat : null;
    prev?.syncVideo();
    if (own) { own.syncVideo(); own.sendGop(c); c.fast.send(curMsg(own)); }
  }
}

async function matchCommand(c, e) {
  const tell = (o) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ t: 'matchResult', op: e.op, ...o })); };
  try {
    if (e.op === 'start') {
      console.log(`${c.name} starts a match`);
      for (const k of Object.keys(owners)) delete owners[k]; saveOwners(); // a new match: nobody has a seat yet (a checkpoint keeps them)
      await matches.start(e.settings);
    }
    else if (e.op === 'stop') { console.log(`${c.name} ends the match`); await matches.stop(); }
    else if (e.op === 'pause' || e.op === 'resume') await matches.pause(e.op === 'pause');
    else if (e.op === 'save') await matches.saveNow();
    else if (e.op === 'set') { console.log(`${c.name} changes a match setting`); await matches.setLive(String(e.id), e.value); }
    else if (e.op === 'size') { console.log(`${c.name} changes the picture size of seat ${Number(e.seat)}`); await matches.resize(Number(e.seat), Number(e.w), Number(e.h)); }
    else if (e.op === 'peek') { console.log(`${c.name} turns no peeking ${e.on ? 'on' : 'off'}`); matches.setPeek(!!e.on); enforcePeek(); }
    else if (e.op === 'rollback') { console.log(`${c.name} goes back to a checkpoint`); await matches.rollback(String(e.match || ''), Number(e.index)); }
    else return;
    tell({ ok: true });
  } catch (err) { tell({ ok: false, error: String(err.message || err) }); }
}

// ---- http ----
const attempts = new Map();
const files = {
  '/': ['web/index.html', 'text/html; charset=utf-8'],
  '/livekit-client.js': ['server/node_modules/livekit-client/dist/livekit-client.umd.js', 'text/javascript'],
};
// Only the tunnel, which connects from this machine, may say who the visitor is; a LAN client that
// sends the same header is ignored, so it cannot dodge the wrong-code limit.
const viaTunnel = (req) => !!req.headers['cf-connecting-ip'] && /^(::1|(::ffff:)?127\.)/.test(req.socket.remoteAddress || '');
const clientIp = (req) => (viaTunnel(req) ? req.headers['cf-connecting-ip'] : req.socket.remoteAddress);
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'POST' && url.pathname === '/api/join') {
    const ip = clientIp(req), now = Date.now();
    const recent = (attempts.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= 8) return json(429, { error: 'Too many attempts. Wait a minute.' });
    let body = ''; for await (const c of req) { body += c; if (body.length > 4096) return json(413, { error: 'too large' }); }
    let q; try { q = JSON.parse(body); } catch { return json(400, { error: 'bad request' }); }
    const cid = /^[a-z0-9]{8,32}$/.test(q.clientId || '') ? q.clientId : '';
    const known = cid && q.sig && safeEq(String(q.sig), sign(`p-${cid}`)); // joined before: stays in after the code changes
    if (!known && !safeEq(String(q.code || '').trim(), session.code)) {
      recent.push(now); attempts.set(ip, recent);
      return json(403, { error: 'Wrong session code.' });
    }
    const name = String(q.name || 'Player').slice(0, 24).trim() || 'Player';
    const identity = cid ? `p-${cid}` : `p-${rand(8).toLowerCase()}`;
    names.set(identity, name);
    const host = (req.headers.host || 'localhost').replace(/:\d+$/, '');
    // The local LiveKit server is only reachable on the LAN, not through the tunnel.
    const remote = viaTunnel(req);
    return json(200, {
      identity, name, sig: sign(identity), pub: pub(identity), code: session.code, prefs: prefs[prefKey(name)] || {},
      livekitUrl: lkCloud ? lkCloud.url : remote ? '' : `ws://${host}:${LK_PORT}`,
      livekitToken: await lkToken(pub(identity), name, { canPublish: true, canSubscribe: true }),
    });
  }
  if (req.method === 'GET' && (url.pathname === '/api/catalog' || url.pathname === '/api/preview')) {
    if (!safeEq(url.searchParams.get('sig') || '', sign(url.searchParams.get('id') || ''))) { res.writeHead(403); return res.end(); }
    try {
      if (url.pathname === '/api/catalog') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify(matches.publicCatalog())); }
      const file = matches.previewFile(url.searchParams.get('map') || '');
      if (!file) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
      return res.end(fs.readFileSync(file));
    } catch (err) { console.error('catalog:', err.message); res.writeHead(500); return res.end(); }
  }
  const cm = /^\/cursor\/(\d+)$/.exec(url.pathname); // cursor art dumped by the game itself (see ddraw patch)
  if (req.method === 'GET' && cm) {
    const id = url.searchParams.get('id') || '', file = path.join(matches.seatDir(cm[1]), 'ra2web-cursor.bin');
    if (!safeEq(url.searchParams.get('sig') || '', sign(id)) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(file));
  }
  const f = files[url.pathname];
  if (req.method === 'GET' && f) {
    res.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(ROOT, f[0])));
  }
  res.writeHead(404); res.end('not found');
});

// ---- websocket: video out, input + seat control in ----
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16384 });

// ---- direct link. Through the tunnel every picture and every click travels to the tunnel's data
// centre and back, which can be far away from both the host and the player. So each browser also
// opens a WebRTC data channel straight to this PC (the two find each other with STUN; the offer and
// answer go over the WebSocket). When it opens, everything that is sensitive to delay - video, audio,
// the cursor, input and the ping - uses it; the WebSocket keeps the seat bookkeeping and remains the
// fallback for players whose network does not allow a direct connection.
const STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const CHUNK = 60000; // a data channel message has a size limit: longer ones are sent in pieces (first byte 1 = more follows, 0 = last)
function fastLink(c) {
  return {
    get readyState() { return c.dc ? 1 : c.ws.readyState; },
    get bufferedAmount() { try { return c.dc ? c.dc.bufferedAmount() : c.ws.bufferedAmount; } catch { return 0; } },
    send(msg, opts) {
      if (!c.dc) return c.ws.send(msg, opts);
      try {
        if (typeof msg === 'string') return void c.dc.sendMessage(msg);
        for (let at = 0; at < msg.length || !at; at += CHUNK) {
          const last = at + CHUNK >= msg.length;
          c.dc.sendMessageBinary(Buffer.concat([Buffer.from([last ? 0 : 1]), msg.subarray(at, at + CHUNK)]));
          if (last) break;
        }
      } catch { dropDirect(c); }
    },
  };
}
function dropDirect(c) {
  const { dc, pc } = c; c.dc = null; c.pc = null;
  try { dc?.close(); } catch {} try { pc?.close(); } catch {}
  if (dc) { c.needKey = true; console.log(`${c.name}: direct link closed, back on the tunnel`); }
}
function directOffer(c, e, onMessage) {
  if (typeof e.sdp === 'string' && e.type === 'offer') {
    dropDirect(c);
    const pc = new nodeDataChannel.PeerConnection(`ra2web-${c.identity}`, { iceServers: STUN });
    c.pc = pc;
    const tell = (o) => { if (c.pc === pc && c.ws.readyState === 1) c.ws.send(JSON.stringify({ t: 'rtc', ...o })); };
    pc.onLocalDescription((sdp, type) => tell({ sdp, type }));
    pc.onLocalCandidate((candidate, mid) => tell({ candidate, mid }));
    pc.onStateChange((st) => { if (c.pc === pc && (st === 'failed' || st === 'closed' || st === 'disconnected')) dropDirect(c); });
    pc.onDataChannel((dc) => {
      const open = () => {
        if (c.pc !== pc || c.dc === dc) return;
        c.dc = dc; console.log(`${c.name}: direct link`);
        const s = seats.get(c.watch); if (s) { s.sendGop(c); c.fast.send(curMsg(s)); } // the picture starts over on the new link
      };
      dc.onOpen(open); dc.onClosed(() => { if (c.dc === dc) dropDirect(c); }); dc.onError(() => {});
      dc.onMessage((m) => { if (typeof m === 'string' && m.length <= 4096) onMessage(m); });
      if (dc.isOpen()) open();
    });
    try { pc.setRemoteDescription(e.sdp, 'offer'); } catch { dropDirect(c); }
  } else if (typeof e.candidate === 'string' && c.pc) {
    try { c.pc.addRemoteCandidate(e.candidate, typeof e.mid === 'string' ? e.mid : '0'); } catch {}
  }
}
wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const identity = q.get('id') || '';
  if (!/^p-[a-z0-9]{8,32}$/.test(identity) || !safeEq(q.get('sig') || '', sign(identity))) return ws.close(4001, 'join first');
  const c = { ws, identity, name: names.get(identity) || String(q.get('name') || 'Player').slice(0, 24), watch: null, q: DEFAULT_Q, needKey: true, lenientUntil: 0, pc: null, dc: null };
  c.fast = fastLink(c);
  names.set(identity, c.name);
  clients.add(c);
  clearTimeout(releaseTimers.get(identity)); releaseTimers.delete(identity);
  ws.send(stateMsg());

  ws.on('message', (data, isBinary) => { if (!isBinary) onMessage(data.toString(), ws); });
  const onMessage = (text, via) => { // via: the WebSocket, or nothing for the direct link
    let e; try { e = JSON.parse(text); } catch { return; }
    switch (e.t) {
      case 'ping': return (via || c.fast).send(JSON.stringify({ t: 'pong', id: e.id }));
      case 'rtc': return directOffer(c, e, (m) => onMessage(m, null));
      case 'match': return void matchCommand(c, e);
      case 'pref': return setPref(c.name, String(e.k), e.v);
      case 'watch': {
        const prev = seats.get(c.watch), next = mayWatch(identity, String(e.seat)) ? seats.get(String(e.seat)) : [...seats.values()].find((s) => s.controller === identity);
        c.watch = next ? next.info.seat : null;
        if (QUALITIES.includes(e.q)) c.q = e.q;
        prev?.syncVideo();
        if (next) { next.syncVideo(); next.sendGop(c); c.fast.send(curMsg(next)); }
        return broadcastState();
      }
      case 'claim': {
        const s = seats.get(String(e.seat));
        if (s && (!s.controller || s.controller === identity)) {
          for (const o of seats.values()) if (o.controller === identity && o !== s) o.setController(null); // one seat per person
          s.setController(identity);
        }
        return broadcastState();
      }
      case 'request': { // ask whoever is playing this seat to hand it over
        const s = seats.get(String(e.seat));
        if (!s || !s.controller || s.controller === identity) return;
        const now = Date.now(), fresh = s.request && s.requestAt > now - 22_000;
        const no = (why) => ws.send(JSON.stringify({ t: 'answered', seat: s.info.seat, given: false, why, name: names.get(s.controller) || 'The player' }));
        if (fresh && s.request !== identity) return no('busy');                 // someone else is already asking
        if ((s.declined.get(identity) || 0) > now - 30_000) return no('wait'); // was just told no: no popup spam
        if (fresh) return;                                                     // already asked
        s.request = identity; s.requestAt = now;
        const ask = JSON.stringify({ t: 'ask', seat: s.info.seat, from: pub(identity), name: c.name });
        for (const o of clients) if (o.identity === s.controller && o.ws.readyState === 1) o.ws.send(ask);
        return;
      }
      case 'answer': { // the current player accepts or declines a request
        const s = seats.get(String(e.seat));
        if (!s || s.controller !== identity || !s.request || pub(s.request) !== e.to) return;
        const to = s.request; s.request = null;
        const here = [...clients].filter((o) => o.identity === to && o.ws.readyState === 1);
        if (e.give && here.length) {
          for (const o of seats.values()) if (o.controller === to) o.setController(null);
          s.setController(to);
        }
        if (!e.give) s.declined.set(to, Date.now());
        const reply = JSON.stringify({ t: 'answered', seat: s.info.seat, given: !!(e.give && here.length), name: c.name });
        for (const o of here) o.ws.send(reply);
        return broadcastState();
      }
      case 'ai': { // let the computer play an empty seat, or stop it (anyone may, while nobody has the seat)
        const s = seats.get(String(e.seat));
        if (!s || s.controller || s.aiOff) return;
        s.autoAI = !!e.on; s.aiNow = !!e.on; s.aiRetry = 0; s.syncAI();
        return broadcastState();
      }
      case 'release':
        for (const s of seats.values()) if (s.controller === identity) { s.setController(null); s.aiNow = true; } // let go on purpose: the computer steps in at once
        return broadcastState();
      case 'idle': // the player's window lost focus: let go of anything held down
        for (const s of seats.values()) if (s.controller === identity) s.releaseInput();
        return;
      case 'move': case 'down': case 'up': case 'key': {
        const s = seats.get(c.watch);
        if (s && s.controller === identity) s.input(e);
      }
    }
  };
  ws.on('close', () => {
    clients.delete(c); dropDirect(c);
    seats.get(c.watch)?.syncVideo();
    if (!connected(identity)) {
      for (const s of seats.values()) if (s.controller === identity) s.releaseInput();
      holdSeatFor(identity, 30_000); // keep the seat for a moment so a reload or a network blip does not lose it
    }
    broadcastState();
  });
  ws.on('error', () => {});
});

server.listen(PORT, () => {
  console.log(`ra2web host: http://localhost:${PORT}/?code=${session.code}   (session code ${session.code}, encoder ${ENCODER})`);
  if (process.env.RA2WEB_OPEN === '1') execFile('cmd', ['/c', 'start', '', `http://localhost:${PORT}/?code=${session.code}`], () => {}); // the launcher of a packaged copy: show the page
});
startInjector();
scanSeats();
startTunnel();
setInterval(() => { if (!clients.size && rotateCodeIfOld()) broadcastState(); }, 3600_000);
setInterval(() => { if (!matches.current?.paused && !matches.busy) for (const s of seats.values()) s.syncAI(); }, 2000);
console.log(lkCloud ? `voice: LiveKit Cloud (${lkCloud.url})` : 'voice: local LiveKit (LAN only; add livekit-cloud.json for internet friends)');
