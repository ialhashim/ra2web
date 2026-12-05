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
u.GetPropW.restype = ctypes.c_void_p
u.GetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]


def watch_cursors():
    last = {}
    while True:
        for h in list(tracked):
            f = u.GetPropW(h, "ra2web.cur") or 0
            if f and last.get(h) != f:
                last[h] = f
                sys.stdout.write(json.dumps({"hwnd": h, "f": f - 1}) + "\n")
                sys.stdout.flush()
        for h in [h for h in last if h not in tracked]:
            del last[h]
        time.sleep(0.008)


threading.Thread(target=watch_cursors, daemon=True).start()

handler = remote if MODE == "remote" else foreground
for line in sys.stdin:
    try:
        ev = json.loads(line)
        if ev.get("t") == "track":
            tracked[:] = [int(h) for h in ev["hwnds"]]
            continue
        handler(int(ev["hwnd"]), ev)
    except Exception as ex:  # keep the injector alive on bad input
        sys.stderr.write(f"input error: {ex}\n")
        sys.stderr.flush()
