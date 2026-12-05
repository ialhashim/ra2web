"""Input injector. Reads JSON lines on stdin: {"hwnd":int, "t":"move|down|up|key", ...}

Two modes (argv[1]):
  remote      Posts WM_REMOTE_INPUT to the window. Needs the patched cnc-ddraw (see
              ddraw-remote-input.patch). Never touches the host's real mouse/keyboard, so
              any number of seats can be driven at once.
  foreground  Fallback for the stock cnc-ddraw: focuses the window and moves the REAL
              cursor. One seat only, and it takes over the host's mouse while in use.
"""
import ctypes, json, sys, threading, time
from ctypes import wintypes

u = ctypes.windll.user32
MODE = sys.argv[1] if len(sys.argv) > 1 else "remote"

WM_REMOTE_INPUT = 0x8000 + 0x52A
WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP = 0x100, 0x101, 0x104, 0x105
WM_MOUSEMOVE = 0x200
BTN = {  # button -> (down msg, up msg, MK flag, mouse_event down, mouse_event up)
    0: (0x201, 0x202, 0x01, 0x0002, 0x0004),
    2: (0x204, 0x205, 0x02, 0x0008, 0x0010),
    1: (0x207, 0x208, 0x10, 0x0020, 0x0040),
}
VK_SHIFT, VK_CONTROL, VK_MENU = 0x10, 0x11, 0x12
u.SetProcessDPIAware()  # window coordinates below must be real pixels
u.ChildWindowFromPointEx.restype = wintypes.HWND
u.ChildWindowFromPointEx.argtypes = [wintypes.HWND, wintypes.POINT, wintypes.UINT]
state = {}  # hwnd -> {"mk": flags, "x": int, "y": int, "alt": bool}


def st(h):
    return state.setdefault(h, {"mk": 0, "x": 0, "y": 0, "alt": False})


def lparam_xy(x, y):
    return ((y & 0xFFFF) << 16) | (x & 0xFFFF)


def post(h, msg, wparam, lparam):
    u.PostMessageW(wintypes.HWND(h), WM_REMOTE_INPUT, ((msg & 0xFFFF) << 16) | (wparam & 0xFFFF),
                   ctypes.c_ssize_t(lparam & 0xFFFFFFFF))


def child_at(h, x, y):
    """Deepest visible, enabled child window under the point (the game's menus are real Windows
    dialogs with child buttons, which never see messages posted to the main window)."""
    cur, pt = h, wintypes.POINT(x, y)
    for _ in range(8):
        c = u.ChildWindowFromPointEx(cur, pt, 0x0001 | 0x0002)
        if not c or c == cur:
            break
        u.MapWindowPoints(wintypes.HWND(cur), wintypes.HWND(c), ctypes.byref(pt), 1)
        cur = c
    return cur, pt.x, pt.y


class GUITHREADINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("flags", wintypes.DWORD), ("hwndActive", wintypes.HWND),
                ("hwndFocus", wintypes.HWND), ("hwndCapture", wintypes.HWND), ("hwndMenuOwner", wintypes.HWND),
                ("hwndMoveSize", wintypes.HWND), ("hwndCaret", wintypes.HWND), ("rcCaret", wintypes.RECT)]


u.FindWindowExW.restype = wintypes.HWND
u.FindWindowExW.argtypes = [wintypes.HWND, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR]
WM_CHAR = 0x102


def visible_child(parent, cls):
    c = None
    while True:
        c = u.FindWindowExW(parent, c, cls, None)
        if not c or (u.IsWindowVisible(c) and u.IsWindowEnabled(c)):
            return c


def dialog_keys(h):
    """While one of the game's menus (a Windows dialog) is open, keys must go to it, not to the main
    window. Returns (window for keys such as Esc/Enter/Tab, window for typed text) or None."""
    dlg = visible_child(h, "#32770")
    if not dlg:
        return None
    gi = GUITHREADINFO(cbSize=ctypes.sizeof(GUITHREADINFO))
    focus = None
    if u.GetGUIThreadInfo(u.GetWindowThreadProcessId(wintypes.HWND(h), None), ctypes.byref(gi)):
        if gi.hwndFocus and gi.hwndFocus != h and u.IsChild(wintypes.HWND(h), gi.hwndFocus):
            focus = gi.hwndFocus
    edit = focus or visible_child(dlg, "Edit")
    return (focus or dlg), (edit or dlg), dlg


def press_button(dlg, wanted):
    """Clicks the first visible button of a dialog whose label contains one of `wanted` (in that order)."""
    buttons, c = [], None
    while True:
        c = u.FindWindowExW(dlg, c, "Button", None)
        if not c:
            break
        if u.IsWindowVisible(c) and u.IsWindowEnabled(c):
            t = ctypes.create_unicode_buffer(128)
            u.GetWindowTextW(c, t, 128)
            buttons.append((c, t.value))
    for w in wanted:
        for c, label in buttons:
            if w.lower() in label.lower():
                u.PostMessageW(wintypes.HWND(dlg), 0x0111, u.GetDlgCtrlID(c) & 0xFFFF, c)  # WM_COMMAND, BN_CLICKED
                return True
    return False


def remote(h, e):
    s = st(h)
    t = e["t"]
    if "x" in e:
        s["x"], s["y"] = int(e["x"]), int(e["y"])
    xy = lparam_xy(s["x"], s["y"])
    if t in ("move", "down", "up"):
        post(h, WM_MOUSEMOVE, s["mk"], xy)  # always: keeps the game's idea of the cursor position current
        tgt, cx, cy = child_at(h, s["x"], s["y"])
        if t != "move" and s.get("cap") and e.get("b", 0) == 0:
            tgt = s["cap"]  # a button press that began on a control ends on it, like mouse capture
            pt = wintypes.POINT(s["x"], s["y"])
            u.MapWindowPoints(wintypes.HWND(h), wintypes.HWND(tgt), ctypes.byref(pt), 1)
            cx, cy = pt.x, pt.y
        cxy = lparam_xy(cx, cy)
        if tgt != h:
            u.PostMessageW(wintypes.HWND(tgt), WM_MOUSEMOVE, s["mk"], cxy)
        if t == "move":
            return
        down, up, mk, _, _ = BTN[e.get("b", 0)]
        s["mk"] = (s["mk"] | mk) if t == "down" else (s["mk"] & ~mk)
        if tgt != h:
            if e.get("b", 0) == 0:
                s["cap"] = tgt if t == "down" else None
            u.PostMessageW(wintypes.HWND(tgt), down if t == "down" else up, s["mk"], cxy)
        else:
            s["cap"] = None
            post(h, down if t == "down" else up, s["mk"], xy)
    elif t == "key":
        vk, is_down = int(e["vk"]) & 0xFF, bool(e["down"])
        if vk == VK_SHIFT:
            s["mk"] = (s["mk"] | 0x04) if is_down else (s["mk"] & ~0x04)
        if vk == VK_CONTROL:
            s["mk"] = (s["mk"] | 0x08) if is_down else (s["mk"] & ~0x08)
        if vk == VK_MENU:
            s["alt"] = is_down
        sc = u.MapVirtualKeyW(vk, 0) & 0xFF
        lp = 1 | (sc << 16) | (0x20000000 if s["alt"] else 0)
        if not is_down:
            lp |= 0xC0000000
        dk = dialog_keys(h)
        if dk:
            ch = e.get("ch")
            typed = isinstance(ch, str) and len(ch) == 1 and ord(ch) >= 32 and not s["alt"] and not (s["mk"] & 0x08)
            if typed:  # text: send the character itself, so Shift and keyboard layout come from the player's browser
                if is_down:
                    u.PostMessageW(wintypes.HWND(dk[1]), WM_CHAR, ord(ch), 1)
            elif vk == 0x1B:  # Esc: the game's dialogs do not act on the key itself, so press their way-out button
                if is_down:
                    press_button(dk[2], ("ResumeMission", "Cancel", "Back", "Close", "GUI:No", "GUI:OK"))
            elif vk == 0x08:  # Backspace reaches a text box as a character
                if is_down:
                    u.PostMessageW(wintypes.HWND(dk[1]), WM_CHAR, 8, 1)
            else:
                tgt = dk[1] if vk in (0x2E, 0x25, 0x27, 0x24, 0x23) else dk[0]  # editing keys go to the text box
                u.PostMessageW(wintypes.HWND(tgt), WM_KEYDOWN if is_down else WM_KEYUP, vk, ctypes.c_ssize_t(lp & 0xFFFFFFFF))
            return
        sysk = s["alt"] or vk == VK_MENU
        msg = (WM_SYSKEYDOWN if is_down else WM_SYSKEYUP) if sysk else (WM_KEYDOWN if is_down else WM_KEYUP)
        post(h, msg, vk, lp)


def foreground(h, e):
    if u.GetForegroundWindow() != h:
        u.SetForegroundWindow(wintypes.HWND(h))
    t = e["t"]
    if "x" in e:
        pt = wintypes.POINT(int(e["x"]), int(e["y"]))
        u.ClientToScreen(wintypes.HWND(h), ctypes.byref(pt))
        u.SetCursorPos(pt.x, pt.y)
    if t in ("down", "up"):
        _, _, _, d, up = BTN[e.get("b", 0)]
        u.mouse_event(d if t == "down" else up, 0, 0, 0, 0)
    elif t == "key":
        vk = int(e["vk"]) & 0xFF
        u.keybd_event(vk, u.MapVirtualKeyW(vk, 0) & 0xFF, 0 if e["down"] else 2, 0)


# Cursor shape: the patched cnc-ddraw publishes the game's current cursor frame (+1) as a window
# property. {"t":"track","hwnds":[...]} selects the windows; changes are printed as JSON lines.
tracked = []
out_lock = threading.Lock()


def say(obj):
    with out_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


u.GetPropW.restype = ctypes.c_void_p
u.GetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]


def watch_cursors():
    last = {}
    while True:
        for h in list(tracked):
            f = u.GetPropW(h, "ra2web.cur") or 0
            if f and last.get(h) != f:
                last[h] = f
                say({"hwnd": h, "f": f - 1})
        for h in [h for h in last if h not in tracked]:
            del last[h]
        time.sleep(0.008)


threading.Thread(target=watch_cursors, daemon=True).start()

# Computer player takes over a seat's house, or hands it back (see WM_REMOTE_AI in the cnc-ddraw
# patch). Every game of the match is told the same future frame, and makes the switch on it.
#   {"t":"ai","id":n,"hwnd":seat window,"all":[every window of the match],"on":true|false}
#   {"t":"probe","id":n,"hwnd":seat window}
# Both answer with a JSON line {"t":..., "id":n, "ok":bool, "ai":bool, ...}. Game memory is only read
# from here (addresses from the public YRpp headers); the change itself is made inside each game.
WM_REMOTE_AI = 0x8000 + 0x52B
AI_START = 60  # no switch before this frame: the games of a match do not all start at the same moment
AI_LEAD = 20  # frames between sending the order and acting on it (about a third of a second): time for every game to receive it
k32 = ctypes.windll.kernel32
k32.OpenProcess.restype = wintypes.HANDLE
k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
k32.ReadProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p]
k32.CloseHandle.argtypes = [wintypes.HANDLE]


class Game:
    def __init__(self, hwnd):
        pid = wintypes.DWORD()
        self.hwnd = hwnd
        u.GetWindowThreadProcessId(wintypes.HWND(hwnd), ctypes.byref(pid))
        self.h = k32.OpenProcess(0x0010 | 0x1000, False, pid.value)  # read memory, query
        if not self.h:
            raise OSError("cannot open the game process")

    def read(self, addr, n):
        buf = ctypes.create_string_buffer(n)
        if not k32.ReadProcessMemory(self.h, addr, buf, n, None):
            raise OSError("cannot read game memory")
        return buf.raw

    def i32(self, addr):
        return int.from_bytes(self.read(addr, 4), "little", signed=True)

    frame = property(lambda self: self.i32(0xA8ED84))

    def my_house(self):  # (index, address) of the house this game's own player has; None before a match
        h = self.i32(0xA83D4C) & 0xFFFFFFFF
        return (self.i32(h + 0x30), h) if h else None

    def house(self, idx):  # every game has the same houses in the same order
        items, count = self.i32(0xA80228 + 4) & 0xFFFFFFFF, self.i32(0xA80228 + 0x10)
        return self.i32(items + 4 * idx) & 0xFFFFFFFF if 0 <= idx < count else 0

    def is_ai(self, haddr):
        return self.read(haddr + 0x1EC, 1)[0] == 0

    def defeated(self, haddr):
        return self.read(haddr + 0x1F5, 1)[0] != 0

    def close(self):
        k32.CloseHandle(self.h)


def ai_job(ev):
    res = {"t": ev["t"], "id": ev.get("id"), "ok": False}
    games = []
    try:
        seat = Game(int(ev["hwnd"]))
        games.append(seat)
        mine = seat.my_house()
        if not mine:
            raise OSError("no match running")
        idx, haddr = mine
        res.update(house=idx, ai=seat.is_ai(haddr), defeated=seat.defeated(haddr), frame=seat.frame)
        if res["defeated"] and ev["t"] != "probe":
            # A game that is still starting or loading shows a half-filled house, which can look
            # defeated (seen with eight games starting at once: the host then gave up on the seat for
            # the whole match). Believe it only from a game that is past its start and running.
            time.sleep(0.3)
            if res["frame"] < AI_START or seat.frame == res["frame"] or not seat.defeated(haddr):
                res.update(defeated=False, wait=True, err="games are still starting")
                raise OSError(res["err"])
        if ev["t"] == "probe" or res["defeated"]:
            res["ok"] = ev["t"] == "probe"
        elif res["ai"] == bool(ev["on"]):
            res["ok"] = True
        else:
            hwnds = [int(h) for h in ev["all"]]
            games += [Game(h) for h in hwnds if h != int(ev["hwnd"])]
            # Every game of the match must be past its start and in step with the others, or some of
            # them would miss the switch and the match falls out of sync. Not yet: the host asks again.
            frames = [g.frame if g.my_house() else 0 for g in games]
            if min(frames) < AI_START or max(frames) - min(frames) > AI_LEAD // 2:
                res.update(wait=True, err="games are still starting")
                raise OSError(res["err"])
            at = max(frames) + AI_LEAD
            for h in hwnds:
                u.PostMessageW(wintypes.HWND(h), WM_REMOTE_AI, at, idx | (0x100 if ev["on"] else 0))
            end = time.time() + 10
            while min(g.frame for g in games) <= at and time.time() < end:
                time.sleep(0.01)
            now = [g.is_ai(g.house(idx)) for g in games]
            res.update(ai=now[0], ok=all(v == bool(ev["on"]) for v in now), at=at)
            if not res["ok"]:
                res["err"] = "games did not all switch" if min(g.frame for g in games) > at else "game is not advancing"
    except Exception as ex:
        res["err"] = str(ex)
    for g in games:
        g.close()
    say(res)


# A match setting changes while the match runs: {"t":"option","id":n,"all":[windows],"opt":number,"value":v}.
# Every game gets the order with the same frame to do it on (see remote_option_apply in the cnc-ddraw patch).
def option_job(ev):
    res = {"t": "option", "id": ev.get("id"), "ok": False}
    games = []
    try:
        hwnds = [int(h) for h in ev["all"]]
        games = [Game(h) for h in hwnds]
        frames = [g.frame if g.my_house() else 0 for g in games]
        if min(frames) < AI_START or max(frames) - min(frames) > AI_LEAD // 2:
            res.update(wait=True, err="games are still starting")
            raise OSError(res["err"])
        at = max(frames) + AI_LEAD
        for h in hwnds:
            u.PostMessageW(wintypes.HWND(h), WM_REMOTE_AI, at, 0x400 | (int(ev["opt"]) & 0xFF) | ((int(ev["value"]) & 0xFFFF) << 16))
        end = time.time() + 10
        while min(g.frame for g in games) <= at and time.time() < end:
            time.sleep(0.01)
        res.update(ok=min(g.frame for g in games) > at, at=at)
        if not res["ok"]:
            res["err"] = "game is not advancing"
    except Exception as ex:
        res["err"] = str(ex)
    for g in games:
        g.close()
    say(res)


# Who is still in the match: {"t":"houses","id":n,"hwnd":any game of it} -> every player house with
# whether a person has it and whether it is defeated.
def houses_job(ev):
    res = {"t": "houses", "id": ev.get("id"), "ok": False}
    try:
        g = Game(int(ev["hwnd"]))
        try:
            count, out = g.i32(0xA80228 + 0x10), []
            for i in range(min(count, 32)):
                h = g.house(i)
                kind = g.i32(h + 0x34) & 0xFFFFFFFF  # HouseClass::Type
                if not h or not kind or g.read(kind + 0x1A6, 1)[0]:  # MultiplayPassive: neutral and the like
                    continue
                out.append({"i": i, "human": not g.is_ai(h), "defeated": g.defeated(h)})
            res.update(ok=bool(g.my_house()) and g.frame >= AI_START, houses=out, frame=g.frame)
        finally:
            g.close()
    except Exception as ex:
        res["err"] = str(ex)
    say(res)


# Pause: {"t":"freeze","id":n,"pids":[...],"on":true|false} suspends (or resumes) every game of the
# match in one go. All of them stop within a moment of each other, so when they are released none has
# run ahead of the others and the match carries on where it stopped.
def freeze(ev):
    res = {"t": "freeze", "id": ev.get("id"), "ok": False}
    try:
        nt, k32 = ctypes.windll.ntdll, ctypes.windll.kernel32
        k32.OpenProcess.restype = ctypes.c_void_p
        handles = [k32.OpenProcess(0x0800, False, int(p)) for p in ev["pids"]]  # PROCESS_SUSPEND_RESUME
        if all(handles):
            for h in handles:
                (nt.NtSuspendProcess if ev["on"] else nt.NtResumeProcess)(ctypes.c_void_p(h))
            res["ok"] = True
        for h in handles:
            if h:
                k32.CloseHandle(ctypes.c_void_p(h))
    except Exception as ex:
        res["err"] = str(ex)
    return res


handler = remote if MODE == "remote" else foreground
for line in sys.stdin:
    try:
        ev = json.loads(line)
        if ev.get("t") == "track":
            tracked[:] = [int(h) for h in ev["hwnds"]]
            continue
        if ev.get("t") == "hold":  # games loading a checkpoint wait for this before they run (see remote_hold in the cnc-ddraw patch)
            k32 = ctypes.windll.kernel32
            k32.CreateEventW.restype = k32.CreateSemaphoreW.restype = ctypes.c_void_p
            go = k32.CreateEventW(None, True, False, ev["name"])
            sem = k32.CreateSemaphoreW(None, 0, 64, ev["name"] + "-ready")
            def release(go=go, sem=sem, n=int(ev["n"])):
                end = time.time() + 90
                for _ in range(n):  # one report per game; go on anyway if one never comes
                    k32.WaitForSingleObject(ctypes.c_void_p(sem), max(0, int((end - time.time()) * 1000)))
                time.sleep(0.3)
                k32.SetEvent(ctypes.c_void_p(go))
                time.sleep(150)  # keep the event alive for a late game, then drop it
                k32.CloseHandle(ctypes.c_void_p(go)); k32.CloseHandle(ctypes.c_void_p(sem))
            threading.Thread(target=release, daemon=True).start()
            say({"t": "hold", "id": ev.get("id"), "ok": bool(go and sem)})
            continue
        if ev.get("t") == "save":  # one game asks, every game of the match saves on the same frame
            u.PostMessageW(wintypes.HWND(int(ev["hwnd"])), WM_REMOTE_AI, 0, 0x200)
            say({"t": "save", "id": ev.get("id"), "ok": True})
            continue
        if ev.get("t") == "freeze":
            say(freeze(ev))
            continue
        if ev.get("t") == "houses":
            houses_job(ev)
            continue
        if ev.get("t") == "option":
            threading.Thread(target=option_job, args=(ev,), daemon=True).start()
            continue
        if ev.get("t") in ("ai", "probe"):
            threading.Thread(target=ai_job, args=(ev,), daemon=True).start()
            continue
        handler(int(ev["hwnd"]), ev)
    except Exception as ex:  # keep the injector alive on bad input
        sys.stderr.write(f"input error: {ex}\n")
        sys.stderr.flush()
