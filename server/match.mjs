// Matches: what the CnCNet client does before a game, done by the host instead.
//   catalog()            maps, game modes, sides, colours and every game option of the installed client
//   start(settings)      builds one private game folder per seat, writes spawn.ini and the map, starts the games
//   stop()               closes the games
//   checkpoints          every autosave of the running match is copied aside; rollback() starts all seats
//                        again from one of them
//   pause()/resume()     freezes / releases all games of the match at once
// All games are started by this process, so they sit under it in the Task Manager tree.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

const SPEEDS = ['Fastest (no cap)', 'Faster (60 FPS)', 'Fast (30 FPS)', 'Medium (20 FPS)', 'Slow (15 FPS)', 'Slower (12 FPS)', 'Slowest (10 FPS)'];
const SPEED_FPS = [60, 60, 30, 20, 15, 12, 10];
const ALLY = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'];
const DIFFICULTY = ['Hard', 'Medium', 'Easy']; // spawn.ini HouseHandicaps: 0 is the hardest
const SAVE_EVERY = 60000;
// Settings that can change while a match runs: the game looks these up each time it needs them, and every
// game of the match changes them on the same frame (remote_option_apply in the cnc-ddraw patch). By spawn.ini key.
const LIVE = { ShortGame: 1, MCVRedeploy: 2, BuildOffAlly: 4, BridgeDestroy: 5, Crates: 7, GameSpeed: 9 }, LIVE_AI_LEVEL = 10;
const SIZES = [[1024, 768], [1280, 720], [1366, 768], [1600, 900], [1920, 1080]]; // what a seat's game can draw at
const KEEP_CHECKPOINTS = 10, KEEP_MATCHES = 6, KEEP_OLD = 2; // a finished match keeps only its last two checkpoints

// ---- ini files (the game's are Latin-1; order of sections and keys is kept) ----
function parseIni(text) {
  const ini = new Map(); let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === ';') continue;
    const s = /^\[([^\]]+)\]/.exec(line);
    if (s) { cur = ini.get(s[1]); if (!cur) ini.set(s[1], cur = new Map()); continue; }
    const eq = line.indexOf('=');
    if (cur && eq > 0) cur.set(line.slice(0, eq).trim(), line.slice(eq + 1).replace(/\s+;.*$/, '').trim());
  }
  return ini;
}
const readIni = (file) => { try { return parseIni(fs.readFileSync(file, 'latin1')); } catch { return new Map(); } };
const iniText = (ini) => [...ini].map(([name, keys]) => `[${name}]\r\n${[...keys].map(([k, v]) => `${k}=${v}`).join('\r\n')}\r\n`).join('\r\n');
const merge = (into, from) => { for (const [name, keys] of from) { let s = into.get(name); if (!s) into.set(name, s = new Map()); for (const [k, v] of keys) s.set(k, v); } };
const yes = (v) => /^(true|yes|1)$/i.test(String(v ?? ''));
// one key in a file that must otherwise stay byte for byte as it is (ddraw.ini, RA2MD.INI)
function setIniValue(lines, section, key, value) {
  const out = []; let inside = false, done = false;
  for (const l of lines) {
    const s = /^\[(.+)\]\s*$/.exec(l);
    if (s) { if (inside && !done) { out.push(`${key}=${value}`); done = true; } inside = s[1] === section; }
    else if (inside && new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`).test(l)) { if (!done) { out.push(`${key}=${value}`); done = true; } continue; }
    out.push(l);
  }
  if (!done) { if (!inside) out.push(`[${section}]`); out.push(`${key}=${value}`); }
  return out;
}

export function createMatches({ root, gameDir, audioDevice, log = console.log, onChange = () => {}, freeze = async () => false, save = async () => false, hold = async () => false, option = async () => ({ ok: false }), ready = async () => false, aiSeats = () => [], basePort = 51234, width = 1280, height = 720 }) {
  const OWN_SEATS = path.join(root, '.seats'), SAVES = path.join(root, '.checkpoints');
  const game = (...p) => path.join(gameDir, ...p);
  // A seat's game folder is made of hard links to the game's files, and a hard link cannot leave its drive:
  // with the game on another drive every seat would be a full copy of it (2 GB and a minute each). So the
  // seats are kept where a link to the game works: here, else next to the game folder, else at the top of
  // the game's drive. Only when none of these takes a link are they kept here as copies.
  let seatsAt = null;
  function seatsDir() {
    if (seatsAt) return seatsAt;
    const exe = game('gamemd-spawn.exe');
    if (!fs.existsSync(exe)) return OWN_SEATS; // no game yet: asked again when there is one
    const links = (dir) => {
      const made = !fs.existsSync(dir), test = path.join(dir, `.link-test-${process.pid}`);
      try { fs.mkdirSync(dir, { recursive: true }); fs.rmSync(test, { force: true }); fs.linkSync(exe, test); fs.rmSync(test, { force: true }); return true; }
      catch { if (made) try { fs.rmdirSync(dir); } catch { /* not ours to remove, or not there */ } return false; }
    };
    const elsewhere = [path.join(path.dirname(path.resolve(gameDir)), 'ra2web-seats'), path.join(path.parse(path.resolve(gameDir)).root, 'ra2web-seats')];
    seatsAt = [OWN_SEATS, ...elsewhere].find(links) || OWN_SEATS;
    if (seatsAt !== OWN_SEATS) log(`The game is on another drive, so the seats' game folders are kept on that drive: ${seatsAt}${fs.existsSync(OWN_SEATS) ? ` (the copies in ${OWN_SEATS} are no longer used and can be deleted)` : ''}`);
    else if (!links(OWN_SEATS)) log(`No folder was found where a seat can share the game's files, so every seat is a full copy of the game in ${OWN_SEATS}.`);
    return seatsAt;
  }
  const seatDir = (n) => path.join(seatsDir(), `seat${n}`);

  // The games play their sound on this output device (part of its name is enough), which is one nobody listens to.
  // A game that does not find it plays on the PC's default device instead: every game is then heard on the host's
  // speakers at once. Each seat's stream still carries only its own game. Asked at the start and before every match,
  // said once per change. An empty name means the default device is wanted.
  const AUDIO_DEVICE = audioDevice ?? 'Steam Streaming Speakers'; // "audioDevice" in ra2web.json, or RA2WEB_AUDIO_DEVICE
  let audioSaid = null;
  function checkAudio() {
    if (!AUDIO_DEVICE || process.platform !== 'win32') return Promise.resolve(true);
    // playback devices that are plugged in and enabled ("{0.0.0." in the id: output; "{0.0.1.": input)
    const ps = "Get-PnpDevice -Class AudioEndpoint -Status OK | Where-Object { $_.InstanceId -like '*{0.0.0.*' } | ForEach-Object { $_.FriendlyName }";
    return new Promise((done) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20000 }, (err, out) => {
      if (err) return done(true); // not known: say nothing
      const names = String(out).split(/\r?\n/).map((l) => l.trim()).filter(Boolean), found = names.some((l) => l.toLowerCase().includes(AUDIO_DEVICE.toLowerCase()));
      if (found !== audioSaid) {
        if (!found) log(`WARNING: no sound output device named "${AUDIO_DEVICE}" on this PC, so every game plays on the PC's own speakers, all of them at once. Each seat's stream still has only its own game. To fix: install Steam's "Steam Streaming Speakers" (Steam installs it when this PC first hosts a Remote Play session), or name another unused output device in RA2WEB_AUDIO_DEVICE. Output devices here: ${names.join('; ') || 'none'}.`);
        else if (audioSaid === false) log(`The sound output device "${AUDIO_DEVICE}" is there now; games started from here on play on it.`);
        audioSaid = found;
      }
      done(found);
    }));
  }
  checkAudio();
  let cat = null, current = null, busy = false, procs = [];
  // the picture size of each seat's game, kept across matches (a game takes it when it starts)
  const SIZE_FILE = path.join(root, '.sizes.json');
  let sizes = {}; try { sizes = JSON.parse(fs.readFileSync(SIZE_FILE, 'utf8')) || {}; } catch { /* none yet */ }
  const sizeOf = (n) => (SIZES.some(([w, h]) => w === sizes[n]?.[0] && h === sizes[n]?.[1]) ? sizes[n] : [width, height]);

  // ---- what can be chosen ----
  function catalog() {
    if (cat) return cat;
    const mp = readIni(game('INI', 'MPMaps.ini')), lobby = readIni(game('Resources', 'GameLobbyBase.ini')), opts = readIni(game('Resources', 'GameOptions.ini'));
    const modes = {};
    for (const name of (mp.get('GameModes') || new Map()).values()) {
      const m = mp.get(name) || new Map();
      modes[name] = { code: m.get('MapCodeIniName') || '', forced: Object.fromEntries(mp.get(m.get('ForcedOptions')) || []), spawn: Object.fromEntries(mp.get(m.get('ForcedSpawnIniOptions')) || []) };
    }
    const maps = [];
    for (const id of (mp.get('MultiMaps') || new Map()).values()) {
      const m = mp.get(id);
      if (!m || !fs.existsSync(game(`${id}.map`))) continue;
      const starts = [];
      for (let i = 0; i < 8 && m.has(`Waypoint${i}`); i++) { const w = +m.get(`Waypoint${i}`); starts.push({ x: w % 1000, y: Math.floor(w / 1000) }); }
      const nums = (k) => (m.get(k) || '').split(',').map(Number);
      maps.push({ id, name: m.get('Description') || path.basename(id), author: m.get('Author') || '', min: +m.get('MinPlayers') || 1, max: Math.min(8, +m.get("MaxPlayers") || 8, starts.length || 8),
        modes: (m.get('GameModes') || '').split(',').map((x) => x.trim()).filter((x) => modes[x]), starts, size: nums('Size'), local: nums('LocalSize'), preview: fs.existsSync(game(`${id}.png`)) });
    }
    // maps of your own: any map file put into the project's "maps" folder
    let own = []; try { own = fs.readdirSync(path.join(root, 'maps')).filter((f) => /\.(map|yrm|mpr)$/i.test(f)); } catch { /* no such folder */ }
    for (const file of own) {
      try {
        const m = readIni(path.join(root, 'maps', file)), starts = [], nums = (k) => (m.get('Map')?.get(k) || '').split(',').map(Number);
        for (let i = 0; i < 8 && m.get('Waypoints')?.has(String(i)); i++) { const w = +m.get('Waypoints').get(String(i)); starts.push({ x: w % 1000, y: Math.floor(w / 1000) }); }
        if (starts.length < 2) continue;
        const title = (m.get('Basic')?.get('Name') || file.replace(/\.\w+$/, '')).trim();
        maps.push({ id: `own:${file}`, name: `[${starts.length}] ${title}`, author: '', min: 2, max: starts.length, modes: ['Battle', 'Free For All', 'Team Alliance'].filter((x) => modes[x]), starts, size: nums('Size'), local: nums('LocalSize'), preview: false });
      } catch (e) { log(`maps/${file}: ${e.message}`); }
    }
    maps.sort((a, b) => a.name.localeCompare(b.name));
    const options = [];
    for (const [id, o] of lobby) {
      if (id === 'chkAutoSave') continue; // autosaves are the checkpoints: always on
      if (/^chk/.test(id) && (o.has('SpawnIniOption') || o.has('CustomIniPath')))
        options.push({ id, type: 'check', text: o.get('Text') || id.slice(3), def: yes(o.get('Checked')), spawn: o.get('SpawnIniOption') || '', on: o.get('EnabledSpawnIniValue'), off: o.get('DisabledSpawnIniValue'), ini: o.get('CustomIniPath') || '', reversed: yes(o.get('Reversed')) });
      else if (/^cmb/.test(id) && o.has('SpawnIniOption')) {
        const items = id === 'cmbGameSpeedCap' ? SPEEDS : (o.get('Items') || '').split(',');
        options.push({ id, type: 'choice', text: (o.get('OptionName') || id.slice(3)).replace(/:$/, ''), items, labels: o.has('ItemLabels') ? o.get('ItemLabels').split(',') : items,
          def: id === 'cmbGameSpeedCap' ? 1 : +o.get('DefaultIndex') || 0, mode: o.get('DataWriteMode') || 'String', spawn: o.get('SpawnIniOption') });
      }
    }
    // this host's own defaults: crates on and plenty of them, and the strongest computer players
    const prefer = (id, def) => { const o = options.find((x) => x.id === id); if (o && def !== -1) o.def = def; };
    prefer('chkCrates', true);
    prefer('cmbCratesModifier', (options.find((x) => x.id === 'cmbCratesModifier')?.items || []).findIndex((x) => /Extreme/i.test(x)));
    prefer('cmbAIModifier', (options.find((x) => x.id === 'cmbAIModifier')?.items || []).findIndex((x) => /Extreme AI\.ini$/i.test(x)));
    for (const o of options) if (LIVE[o.spawn] && !o.ini) o.live = LIVE[o.spawn];
    let sides = [];
    for (const s of opts.values()) if (s.has('Sides')) sides = s.get('Sides').split(',');
    const colors = [...(opts.get('MPColors') || [])].map(([name, v]) => { const [r, g, b, index] = v.split(',').map(Number); return { name, rgb: [r, g, b], index }; });
    cat = { maps, modes, options, sides, colors, difficulties: DIFFICULTY, forcedSpawn: Object.fromEntries(opts.get('ForcedSpawnIniOptions') || []) };
    return cat;
  }
  // what the browser needs of it
  function publicCatalog() {
    const c = catalog();
    return { maps: c.maps, modes: Object.keys(c.modes), forced: Object.fromEntries(Object.entries(c.modes).map(([k, v]) => [k, v.forced])),
      options: c.options.map(({ id, type, text, def, labels, live }) => ({ id, type, text, def, labels, live: !!live })), sides: c.sides, colors: c.colors, difficulties: c.difficulties,
      sizes: SIZES, last: recentMatches().map((r) => readJson(path.join(matchDir(r.id), 'match.json'))?.asked).find(Boolean) || null };
  }
  const mapFile = (id) => (id.startsWith('own:') ? path.join(root, 'maps', path.basename(id.slice(4))) : game(`${id}.map`));
  const previewFile = (id) => (catalog().maps.some((m) => m.id === id && m.preview) ? game(`${id}.png`) : null);

  // ---- settings from the browser -> a complete, checked plan ----
  function plan(q) {
    const c = catalog();
    const map = c.maps.find((m) => m.id === q?.map);
    if (!map) throw new Error('Pick a map.');
    const mode = map.modes.includes(q.mode) ? q.mode : map.modes[0];
    if (!mode) throw new Error('This map has no game mode.');
    const players = (Array.isArray(q.players) ? q.players : []).slice(0, 8).map((p) => ({
      kind: p?.kind === 'ai' ? 'ai' : 'seat', computer: !!p?.computer, side: Number.isInteger(p?.side) ? p.side : -1, color: Number.isInteger(p?.color) ? p.color : -1,
      start: Number.isInteger(p?.start) ? p.start : -1, team: Number.isInteger(p?.team) && p.team >= 1 && p.team <= 4 ? p.team : 0, difficulty: [0, 1, 2].includes(p?.difficulty) ? p.difficulty : 0 }));
    const size = SIZES.find(([w, h]) => `${w}x${h}` === q.size) || null; // one picture size for every seat of the match (none: each seat keeps its own)
    const asked = { map: map.id, mode, noPeek: !!q.noPeek, size: size ? size.join('x') : '', options: {}, players: players.map((p) => ({ ...p })) }; // as it was chosen ("random" still random), for the next setup
    const seats = players.filter((p) => p.kind === 'seat');
    if (!seats.length) throw new Error('A match needs at least one seat.');
    if (players.length < 2) throw new Error('A match needs at least two players.');
    if (players.length > map.max) throw new Error(`${map.name} has room for ${map.max} players.`);
    const pick = (free) => free.splice(Math.floor(Math.random() * free.length), 1)[0];
    const unique = (key, all) => {
      const used = new Set(), free = () => all.filter((x) => !used.has(x));
      for (const p of players) { if (!all.includes(p[key]) || used.has(p[key])) p[key] = -1; else used.add(p[key]); }
      for (const p of players) if (p[key] < 0) { p[key] = pick(free()); used.add(p[key]); }
    };
    unique('color', c.colors.map((x) => x.index));
    unique('start', map.starts.map((_, i) => i));
    for (const p of players) if (p.side < 0 || p.side >= c.sides.length) p.side = Math.floor(Math.random() * c.sides.length);
    const ordered = [...seats, ...players.filter((p) => p.kind === 'ai')]; // houses: the seats first, then the built-in computer players
    const options = {};
    for (const o of c.options) {
      let v = q.options?.[o.id];
      const forced = c.modes[mode].forced[o.id];
      if (forced !== undefined) v = o.type === 'check' ? yes(forced) : +forced;
      options[o.id] = o.type === 'check' ? (typeof v === 'boolean' ? v : o.def) : (Number.isInteger(v) && v >= 0 && v < o.items.length ? v : o.def);
      if (forced === undefined && q.options?.[o.id] !== undefined) asked.options[o.id] = options[o.id];
    }
    return { id: String(Math.floor(Math.random() * 2e9) + 1), map: map.id, mapName: map.name, mode, players: ordered, seats: seats.length, size, options, asked, live: {}, noPeek: !!q.noPeek, created: Date.now() };
  }

  // ---- files of a plan ----
  function spawnFiles(pl, load) {
    const c = catalog(), speed = pl.options.cmbGameSpeedCap ?? 1;
    const settings = new Map(Object.entries({
      Scenario: 'spawnmap.ini', UIGameMode: pl.mode, UIMapName: pl.mapName, PlayerCount: pl.seats, AIPlayers: pl.players.length - pl.seats, Seed: pl.id,
      AutoSurrender: 'False', GameID: 1001, ShortGame: 'True', MCVRedeploy: 'True', MultiEngineer: 'False', AlliesAllowed: 'True', BridgeDestroy: 'True', BuildOffAlly: 'True',
      Ra2Mode: 'False', Crates: 'False', Credits: 10000, UnitCount: 0, GameSpeed: 1 }));
    for (const [k, v] of Object.entries(c.forcedSpawn)) settings.set(k, v);
    for (const [k, v] of Object.entries(c.modes[pl.mode]?.spawn || {})) settings.set(k, v);
    const code = [];
    if (c.modes[pl.mode]?.code) code.push(path.join('INI', 'Map Code', c.modes[pl.mode].code));
    for (const o of c.options) {
      const v = pl.options[o.id];
      if (o.type === 'check') {
        const on = v !== o.reversed;
        if (o.spawn) settings.set(o.spawn, on ? o.on ?? 'True' : o.off ?? 'False');
        if (o.ini && on) code.push(o.ini);
      } else if (o.mode === 'MapCode') code.push(o.items[v]);
      else settings.set(o.spawn, o.mode === 'Index' ? v : o.mode === 'Boolean' ? (v > 0 ? 'True' : 'False') : o.items[v]);
    }
    // what this host needs, whatever the client's files say
    const fps = SPEED_FPS[speed] || 60;
    for (const [k, v] of Object.entries({ Bases: 'Yes', Superweapons: 'True', Protocol: 0, FrameSendRate: 2, ReconnectTimeout: 1400, ContinueWithoutHumans: 'True', SkipScoreScreen: 'False',
      AutoSaveInterval: fps * 60, AutoSaveCount: 5, ShowMPSaveGameButton: 'True' })) settings.set(k, v); // a checkpoint about once a minute
    if (load) { settings.set('LoadSaveGame', 'Yes'); settings.set('SaveGameName', load); }

    const map = readIni(mapFile(pl.map));
    for (const f of code) merge(map, readIni(game(f)));
    const mapText = iniText(map);

    const shared = new Map();
    const sec = (name) => { let s = shared.get(name); if (!s) shared.set(name, s = new Map()); return s; };
    pl.players.forEach((p, i) => {
      sec('SpawnLocations').set(`Multi${i + 1}`, p.start);
      if (p.kind === 'ai') { sec('HouseHandicaps').set(`Multi${i + 1}`, p.difficulty); sec('HouseCountries').set(`Multi${i + 1}`, p.side); sec('HouseColors').set(`Multi${i + 1}`, p.color); }
    });
    pl.players.forEach((p, i) => {
      if (!p.team) return;
      const allies = pl.players.map((o, j) => (j !== i && o.team === p.team ? j : -1)).filter((j) => j >= 0);
      allies.forEach((j, n) => sec(`Multi${i + 1}_Alliances`).set(`HouseAlly${ALLY[n]}`, j));
    });
    const spawns = [];
    for (let n = 1; n <= pl.seats; n++) {
      const me = pl.players[n - 1], ini = new Map();
      ini.set('Settings', new Map([['Name', `Seat${n}`], ['Side', me.side], ['IsSpectator', 'False'], ['Color', me.color], ['Port', basePort + n], ...settings]));
      let o = 1;
      for (let m = 1; m <= pl.seats; m++) {
        if (m === n) continue;
        const p = pl.players[m - 1];
        ini.set(`Other${o++}`, new Map([['Name', `Seat${m}`], ['Side', p.side], ['IsSpectator', 'False'], ['Color', p.color], ['Ip', '127.0.0.1'], ['Port', basePort + m]]));
      }
      merge(ini, shared);
      spawns.push(iniText(ini));
    }
    return { spawns, mapText };
  }

  // ---- one private game folder per seat: big files are hard links, settings are copies, the game's
  // own folder is never written to. (The same work as host/make-seats.ps1.) ----
  const COPY = new Set(['.ini', '.txt', '.log', '.config', '']), SKIP = [/\.sav$/i, /\.doc$/i, /^unins/i, /\.lnk$/i, /^syringe\.log$/i, /^spawn\.ini$/i, /^steam_/i];
  function patchedExe() {
    // private copy of the game exe that lets several games run at once (see make-seats.ps1 for the two patches)
    const b = fs.readFileSync(game('gamemd-spawn.exe'));
    const pe = b.readInt32LE(0x3C), nsec = b.readUInt16LE(pe + 6), sec = pe + 24 + b.readUInt16LE(pe + 20), rva = 0x6BBE56 - b.readInt32LE(pe + 52);
    let off = -1;
    for (let i = 0; i < nsec; i++) { const va = b.readInt32LE(sec + i * 40 + 12), rs = b.readInt32LE(sec + i * 40 + 16), rp = b.readInt32LE(sec + i * 40 + 20); if (rva >= va && rva < va + rs) off = rp + rva - va; }
    const wait = off + (0x6BBF13 - 0x6BBE56);
    if (off < 0 || !b.subarray(off, off + 5).equals(Buffer.from([0x68, 0x14, 0x0F, 0x84, 0x00])) || !b.subarray(wait, wait + 5).equals(Buffer.from([0x68, 0x30, 0x75, 0x00, 0x00])))
      throw new Error('This gamemd-spawn.exe is not the build the host knows; it was not changed.');
    Buffer.from([0xE9, 0x88, 0x00, 0x00, 0x00]).copy(b, off); b[wait + 1] = 0; b[wait + 2] = 0;
    return b;
  }
  function prepareSeat(n, exe) {
    const dir = seatDir(n);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(gameDir, { withFileTypes: true })) {
      if (!f.isFile() || SKIP.some((r) => r.test(f.name)) || /^gamemd-spawn\.exe$/i.test(f.name)) continue;
      const dst = path.join(dir, f.name);
      if (COPY.has(path.extname(f.name).toLowerCase())) fs.copyFileSync(game(f.name), dst);
      else if (!fs.existsSync(dst)) { try { fs.linkSync(game(f.name), dst); } catch { fs.copyFileSync(game(f.name), dst); } }
    }
    const exeFile = path.join(dir, 'gamemd-spawn.exe');
    let same = false; try { same = fs.readFileSync(exeFile).equals(exe); } catch {}
    if (!same) { fs.rmSync(exeFile, { force: true }); fs.writeFileSync(exeFile, exe); }
    for (const d of ['Resources', 'INI', 'Maps', 'Taunts', 'RMCache']) if (fs.existsSync(game(d)) && !fs.existsSync(path.join(dir, d))) fs.symlinkSync(game(d), path.join(dir, d), 'junction');
    for (const d of ['debug', 'Saved Games', 'Screenshots']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    const edit = (file, section, values) => {
      let lines = fs.readFileSync(path.join(dir, file), 'latin1').split(/\r?\n/);
      for (const [k, v] of Object.entries(values)) lines = setIniValue(lines, section, k, v);
      fs.writeFileSync(path.join(dir, file), lines.join('\r\n'), 'latin1');
    };
    edit('ddraw.ini', 'ddraw', { windowed: 'true', fullscreen: 'false', width: '0', height: '0', border: 'true', posX: String(40 + (n - 1) * 60), posY: String(40 + (n - 1) * 60),
      savesettings: '0', resizable: 'false', noactivateapp: 'true', center_window: '0', maxfps: '60',
      // The game fills the time between two frames by spinning, a whole core per game. With a tick limit cnc-ddraw
      // sleeps for part of that time instead. 120 leaves the game at its own 60 frames a second (60 slows it to 45).
      singlecpu: 'false', maxgameticks: '120' }); // "true" keeps every game's main thread on CPU 0, so all the games of a match share one core
    edit('RA2MD.INI', 'Video', { ScreenWidth: String(sizeOf(n)[0]), ScreenHeight: String(sizeOf(n)[1]), 'Video.Windowed': 'True' });
    edit('RA2MD.INI', 'Debug', { SkipCreateAppMutex: 'True' });
    const shipped = path.join(root, 'bin', 'ddraw.dll'); // a packaged copy brings it; from source it is built by host/build-ddraw.ps1
    const dll = fs.existsSync(shipped) ? shipped : path.join(root, '.build', 'cnc-ddraw', 'bin', 'Release', 'ddraw.dll');
    // The seat's ddraw.dll is a hard link to the game's own at this point: take the link away first, so the
    // game's file is never written through it (and a read-only one does not stop the seat with EPERM).
    if (fs.existsSync(dll)) { fs.rmSync(path.join(dir, 'ddraw.dll'), { force: true }); fs.copyFileSync(dll, path.join(dir, 'ddraw.dll')); }
    for (const f of fs.readdirSync(dir)) if (/^SYNC\d*\.TXT$/i.test(f) || f === 'ra2web-ai.log') fs.rmSync(path.join(dir, f), { force: true });
  }

  const taskkill = (args) => new Promise((done) => execFile('taskkill', args, () => done()));
  async function closeGames() {
    for (const p of procs) try { p.kill(); } catch {}
    procs = [];
    await taskkill(['/F', '/IM', 'gamemd-spawn.exe']); await taskkill(['/F', '/IM', 'Syringe.exe']);
    await new Promise((r) => setTimeout(r, 1500)); // the files of a game stay locked for a moment after it is gone
  }
  function launch(n, held) {
    const dir = seatDir(n);
    const env = { ...process.env, CNC_DDRAW_REMOTE_INPUT: '1', CNC_DDRAW_REMOTE_CURSOR: '1', CNC_DDRAW_REMOTE_VIDEO: '60', CNC_DDRAW_DSOUND_DEVICE: AUDIO_DEVICE };
    if (held) env.CNC_DDRAW_REMOTE_HOLD = held; else delete env.CNC_DDRAW_REMOTE_HOLD;
    const p = spawn(path.join(dir, 'Syringe.exe'), ['-i=Ares.dll', '-i=CnCNet-Spawner.dll', '-i=Phobos.dll', 'gamemd-spawn.exe', '--args="-SPAWN -LOG -CD"'],
      { cwd: dir, env, stdio: 'ignore', windowsVerbatimArguments: true });
    p.on('error', (e) => log(`seat${n}: could not start the game (${e.message})`));
    p.on('exit', () => { procs = procs.filter((x) => x !== p); });
    procs.push(p);
  }

  // ---- checkpoints ----
  const matchDir = (id) => path.join(SAVES, String(id).replace(/[^0-9]/g, ''));
  const readJson = (f, none) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return none; } };
  const cpName = (k) => `SVGM_${String(k).padStart(3, '0')}.NET`;
  function listCheckpoints(id) {
    const dir = matchDir(id), out = [];
    let names = []; try { names = fs.readdirSync(dir); } catch {}
    for (const f of names) { const m = /^cp(\d+)$/.exec(f); const meta = m && readJson(path.join(dir, f, 'meta.json')); if (meta) out.push({ index: +m[1], at: meta.at, minutes: meta.minutes, ai: meta.ai || [] }); }
    return out.sort((a, b) => a.index - b.index);
  }
  function recentMatches() {
    let ids = []; try { ids = fs.readdirSync(SAVES); } catch {}
    return ids.map((id) => readJson(path.join(SAVES, id, 'match.json'))).filter(Boolean).sort((a, b) => b.created - a.created)
      .map((pl) => ({ id: pl.id, mapName: pl.mapName, mode: pl.mode, seats: pl.seats, players: pl.players.length, created: pl.created, checkpoints: listCheckpoints(pl.id) }));
  }
  function prune() {
    const all = recentMatches();
    all.forEach((m, i) => {
      if (current && m.id === current.plan.id) return;
      if (i >= KEEP_MATCHES || !m.checkpoints.length) return fs.rmSync(matchDir(m.id), { recursive: true, force: true });
      for (const c of m.checkpoints.slice(0, -KEEP_OLD)) fs.rmSync(path.join(matchDir(m.id), `cp${c.index}`), { recursive: true, force: true });
    });
  }
  // Each game writes its own save at the same moment of the match; a checkpoint is complete when every seat has it.
  function collect() {
    if (!current || busy || current.paused) return;
    const pl = current.plan, saved = (n) => path.join(seatDir(n), 'Saved Games');
    let names = []; try { names = fs.readdirSync(saved(1)); } catch { return; }
    let changed = false;
    for (const f of names) {
      const m = /^SVGM_(\d+)\.NET$/i.exec(f); if (!m) continue;
      const k = +m[1], dst = path.join(matchDir(pl.id), `cp${k}`);
      if (k <= current.base || fs.existsSync(path.join(dst, 'meta.json'))) continue;
      const files = []; let ready = true;
      for (let n = 1; n <= pl.seats; n++) { try { const st = fs.statSync(path.join(saved(n), f)); if (Date.now() - st.mtimeMs < 2500) ready = false; files.push(path.join(saved(n), f)); } catch { ready = false; } }
      if (!ready) continue;
      try {
        fs.mkdirSync(dst, { recursive: true });
        files.forEach((src, i) => fs.copyFileSync(src, path.join(dst, `seat${i + 1}.NET`)));
        fs.writeFileSync(path.join(dst, 'meta.json'), JSON.stringify({ ai: aiSeats(), at: Date.now(), minutes: Math.round((current.minutes0 + (Date.now() - current.started - current.pausedMs) / 60000) * 10) / 10 }));
        changed = true;
      } catch (e) { log(`checkpoint ${k}: ${e.message}`); fs.rmSync(dst, { recursive: true, force: true }); continue; }
      // the seat folders keep only their newest save, or an hour of play fills the disk
      for (let n = 1; n <= pl.seats; n++) for (const g of fs.readdirSync(saved(n))) { const o = /^SVGM_(\d+)\.NET$/i.exec(g); if (o && +o[1] < k) fs.rmSync(path.join(saved(n), g), { force: true }); }
    }
    if (changed) {
      const all = listCheckpoints(pl.id);
      for (const c of all.slice(0, -KEEP_CHECKPOINTS)) fs.rmSync(path.join(matchDir(pl.id), `cp${c.index}`), { recursive: true, force: true });
      onChange();
    }
  }
  setInterval(collect, 3000).unref?.();
  // A match that was loaded from a checkpoint no longer saves by itself (the game only plans its timed
  // saves when a match starts fresh), so from then on the host asks for a save every minute of play.
  async function saveNow() {
    if (!current || busy || current.paused) throw new Error('No match is running.');
    if (Date.now() - current.started < 20000) throw new Error('The match is still starting.');
    current.asked = Date.now();
    if (!(await save())) throw new Error('The game did not take the save.');
  }
  setInterval(() => { if (current && !busy && !current.paused && current.loaded !== null && Date.now() - current.asked >= SAVE_EVERY) saveNow().catch(() => {}); }, 2000).unref?.();

  // ---- start, roll back, stop, pause ----
  async function run(pl, load) { // load: { index, minutes } of a checkpoint, or nothing for a new match
    if (busy) throw new Error('The host is already starting a match.');
    busy = true;
    try {
      checkAudio(); // not waited for: it only writes to the log
      const files = spawnFiles(pl, load ? cpName(load.index) : null);
      await closeGames();
      current = null; onChange();
      const exe = patchedExe();
      fs.mkdirSync(matchDir(pl.id), { recursive: true });
      fs.writeFileSync(path.join(matchDir(pl.id), 'match.json'), JSON.stringify(pl));
      if (load) for (const c of listCheckpoints(pl.id)) if (c.index > load.index) fs.rmSync(path.join(matchDir(pl.id), `cp${c.index}`), { recursive: true, force: true }); // what came after it never happened
      for (let n = 1; n <= pl.seats; n++) {
        prepareSeat(n, exe);
        const dir = seatDir(n), saved = path.join(dir, 'Saved Games');
        for (const f of fs.readdirSync(saved)) fs.rmSync(path.join(saved, f), { force: true });
        if (load) fs.copyFileSync(path.join(matchDir(pl.id), `cp${load.index}`, `seat${n}.NET`), path.join(saved, cpName(load.index)));
        fs.writeFileSync(path.join(dir, 'spawn.ini'), files.spawns[n - 1], 'latin1');
        fs.writeFileSync(path.join(dir, 'spawnmap.ini'), files.mapText, 'latin1');
      }
      current = { plan: pl, started: Date.now(), asked: Date.now(), ai: load ? load.ai || [] : null, paused: false, pausedAt: 0, pausedMs: 0, base: load ? load.index : -1, minutes0: load ? load.minutes || 0 : 0, loaded: load ? load.index : null,
        waiting: !load && pl.players.some((p) => p.kind === 'seat' && !p.computer), // a new match with seats for people: stop at the start until they are ready
        resend: load ? Object.keys(pl.live || {}) : [] }; // settings changed during the match: the games loaded from a checkpoint get them again
      // loading a checkpoint: the games wait when they have loaded and start together
      const held = load && pl.seats > 1 ? `ra2web-go-${Date.now()}` : '';
      if (held && !(await hold(held, pl.seats))) throw new Error('The host could not line the games up.');
      for (let n = 1; n <= pl.seats; n++) launch(n, held);
      log(load ? `match ${pl.id}: back to checkpoint ${load.index} (${pl.mapName}, ${pl.seats} seats)` : `match ${pl.id}: ${pl.mapName}, ${pl.mode}, ${pl.seats} seats + ${pl.players.length - pl.seats} built-in computer players`);
      prune();
    } finally { busy = false; onChange(); }
  }
  const start = (settings) => {
    if (!fs.existsSync(game('gamemd-spawn.exe'))) throw new Error(`The game was not found in "${gameDir}". Set "gameDir" in ra2web.json on the host.`);
    const pl = plan(settings);
    if (pl.size) { for (let n = 1; n <= pl.seats; n++) sizes[n] = pl.size; fs.writeFileSync(SIZE_FILE, JSON.stringify(sizes)); } // the games take it as they start; a seat can still change its own later
    return run(pl);
  };
  async function rollback(id, index) {
    const pl = readJson(path.join(matchDir(id), 'match.json'));
    const cp = pl && listCheckpoints(pl.id).find((c) => c.index === index);
    if (!cp) throw new Error('That checkpoint is no longer there.');
    await run(pl, cp);
  }
  async function stop() {
    if (busy) return;
    busy = true;
    try { await closeGames(); current = null; prune(); } finally { busy = false; onChange(); }
  }
  async function pause(on) {
    if (current && !on) current.waiting = false;
    if (!current || busy || current.paused === on) return;
    if (!(await freeze(on))) throw new Error(on ? 'The games could not be paused.' : 'The games could not be resumed.');
    if (!current) return;
    current.paused = on;
    if (on) current.pausedAt = Date.now(); else { current.pausedMs += Date.now() - current.pausedAt; current.asked += Date.now() - current.pausedAt; }
    log(on ? 'match paused' : 'match resumed');
    onChange();
  }
  // A new match stops as soon as all its games are in it, and waits there until someone says go.
  let lining = false;
  setInterval(async () => {
    if (!current || busy || lining || current.paused) return;
    const cur = current;
    lining = true;
    try {
      if (cur.waiting) { if (await ready(cur.plan.seats) && current === cur && cur.waiting) await pause(true); }
      else if (cur.resend.length) { // one at a time; a game that is not running yet is asked again later
        const key = cur.resend[0], r = await option(key === 'aiLevel' ? LIVE_AI_LEVEL : LIVE[key], cur.plan.live[key]);
        if (r.ok && current === cur) cur.resend.shift();
      }
    } catch { /* asked again in a moment */ } finally { lining = false; }
  }, 1000).unref?.();

  // ---- settings while the match runs ----
  const liveOptions = () => catalog().options.filter((o) => o.live && catalog().modes[current.plan.mode]?.forced[o.id] === undefined);
  async function setLive(id, value) {
    if (!current || busy) throw new Error('No match is running.');
    if (current.paused) throw new Error('Resume the match first.');
    const pl = current.plan; let key, num;
    if (id === 'aiLevel') { if (![0, 1, 2].includes(value)) throw new Error('No such difficulty.'); key = 'aiLevel'; num = value; }
    else {
      const o = liveOptions().find((x) => x.id === id);
      if (!o) throw new Error('This setting cannot change during a match.');
      if (o.type === 'check') { if (typeof value !== 'boolean') throw new Error('Bad value.'); num = value !== o.reversed ? 1 : 0; }
      else { if (!Number.isInteger(value) || value < 0 || value >= o.items.length) throw new Error('Bad value.'); num = value; }
      key = o.spawn;
    }
    const r = await option(key === 'aiLevel' ? LIVE_AI_LEVEL : LIVE[key], num);
    if (!r.ok) throw new Error(r.wait ? 'The games are still starting. Try again in a moment.' : 'The games did not take the change.');
    if (!current || current.plan !== pl) return;
    pl.live = { ...(pl.live || {}), [key]: num };
    if (id !== 'aiLevel') pl.options[id] = value; // a later start from a checkpoint is set up with it too
    fs.writeFileSync(path.join(matchDir(pl.id), 'match.json'), JSON.stringify(pl));
    log(`match setting ${key} = ${num}`);
    onChange();
  }
  // "No peeking": a player only watches their own seat and their team's (the host enforces it, see server.mjs)
  function setPeek(on) {
    if (!current) throw new Error('No match is running.');
    current.plan.noPeek = !!on;
    fs.writeFileSync(path.join(matchDir(current.plan.id), 'match.json'), JSON.stringify(current.plan));
    onChange();
  }
  // A game takes its picture size when it starts. So a new size for a seat of the running match is put
  // in place by saving the match now and starting every game again from that save.
  async function resize(seat, w, h) {
    setSize(seat, w, h);
    if (!current || seat > current.plan.seats) return;
    const pl = current.plan;
    if (current.waiting) return run(pl); // still at the start, nothing played yet: simply start again
    if (current.paused) throw new Error('The size is kept. Resume the match and pick it again to put it in place.');
    const before = Math.max(-1, ...listCheckpoints(pl.id).map((c) => c.index));
    let cp = null;
    try { await saveNow(); } catch (e) { throw new Error(`The size is kept for the next start from a checkpoint. (${e.message})`); }
    for (let i = 0; i < 50 && !cp; i++) { await new Promise((r) => setTimeout(r, 500)); cp = listCheckpoints(pl.id).find((c) => c.index > before); }
    if (!cp || current?.plan !== pl) throw new Error('The size is kept for the next start from a checkpoint. (The match could not be saved just now.)');
    log(`seat${seat}: picture ${w}x${h}, starting again from a fresh checkpoint`);
    await run(pl, cp);
  }
  function setSize(seat, w, h) {
    if (!SIZES.some(([a, b]) => a === w && b === h) || !Number.isInteger(seat) || seat < 1 || seat > 8) throw new Error('No such picture size.');
    sizes[seat] = [w, h];
    fs.writeFileSync(SIZE_FILE, JSON.stringify(sizes));
    onChange();
  }

  // a match the host did not start (seats launched by hand) or that ended: nothing to manage
  function gamesGone() { if (current && !busy && Date.now() - current.started > 20000) { current = null; prune(); onChange(); } }

  function state() {
    const cur = current && { id: current.plan.id, map: current.plan.map, mapName: current.plan.mapName, mode: current.plan.mode, seats: current.plan.seats, players: current.plan.players.length,
      started: current.started, paused: current.paused, waiting: !!current.waiting, noPeek: !!current.plan.noPeek, loaded: current.loaded,
      options: Object.fromEntries(liveOptions().map((o) => [o.id, current.plan.options[o.id]])), aiLevel: current.plan.live?.aiLevel ?? 0,
      slots: current.plan.players.map((p) => ({ kind: p.kind, computer: p.computer, side: p.side, color: p.color, start: p.start, team: p.team, difficulty: p.difficulty })) };
    return { busy, current: cur, recent: recentMatches(), sizes: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, sizeOf(n)])) };
  }
  // how a seat starts: as set up, or after a checkpoint the way it was when the checkpoint was made (the computer played it or not)
  const seatPlan = (n) => (current && current.plan.players[n - 1] && (current.ai ? { ...current.plan.players[n - 1], computer: current.ai.includes(n) } : current.plan.players[n - 1])) || null;
  const minutes = () => (current ? current.minutes0 + (Date.now() - current.started - current.pausedMs - (current.paused ? Date.now() - current.pausedAt : 0)) / 60000 : 0); // of play, pauses left out
  return { minutes, publicCatalog, previewFile, start, stop, rollback, pause, saveNow, setLive, setSize, setPeek, resize, state, seatPlan, seatDir, gamesGone, get current() { return current; }, get busy() { return busy; } };
}
