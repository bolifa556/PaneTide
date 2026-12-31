"""Ubuntu accessibility adapter. Only the current user's approved GUI app is addressed."""

import base64
import contextlib
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import sys
import time

import gi

for namespace, version in (
    ("Atspi", "2.0"),
    ("Gdk", "3.0"),
    ("GdkPixbuf", "2.0"),
    ("Gtk", "3.0"),
):
    gi.require_version(namespace, version)
from gi.repository import Atspi, Gdk, GdkPixbuf, Gio, GLib, Gtk

wayland = bool(os.getenv("WAYLAND_DISPLAY"))
portal = Portal() if wayland else None
if not wayland:
    gi.require_version("Wnck", "3.0")
    gi.require_version("GdkX11", "3.0")
    from gi.repository import Wnck, GdkX11

Atspi.set_timeout(1000, 1000)
Atspi.init()
catalog = {}
running = {}
paused = False
denied = re.compile(
    r"(?:panetide|keyring|policykit|polkit|password|gcr-|pinentry|chrome|chromium|msedge|firefox|terminal|console|kgx|credentials?|keepass|authenticator|1password|bitwarden|xterm|tilix|konsole|mutter-x11-frames|gnome-shell|control-center|system-settings|login|brave)",
    re.I,
)


def safe_text(v):
    return " ".join((v or "").split())[:320]


def item(parent, limit=300):
    for idx in range(min(limit, parent.get_child_count())):
        with contextlib.suppress(GLib.Error, TypeError):
            obj = parent.get_child_at_index(idx)
            if obj is not None:
                yield obj


def identity(path):
    stem = re.sub("[^a-z0-9._-]", "", path.name.lower())[:75]
    return "linux." + stem + "." + hashlib.sha256(os.fsencode(path)).hexdigest()[:16]


def executable(pid):
    path = Path("/proc") / str(pid)
    if path.stat().st_uid != os.getuid():
        raise PermissionError
    return (path / "exe").resolve(strict=True)


def refresh(apps=True):
    running.clear()
    for obj in item(Atspi.get_desktop(0)):
        try:
            pid = obj.get_process_id()
            exe = executable(pid)
            uid = identity(exe)
            if obj.get_child_count() == 0 or re.fullmatch(
                r"python[0-9.]*|bash|node|gjs|java", exe.name
            ):
                continue
            running.setdefault(uid, []).append((pid, obj, exe))
        except (OSError, GLib.Error):
            continue
    if apps:
        catalog.clear()
        for app in Gio.AppInfo.get_all():
            if not app.should_show():
                continue
            try:
                binary = shutil.which(app.get_executable())
                if not binary or not os.path.isabs(binary):
                    continue
                path = Path(binary).resolve(strict=True)
                if path.name in {
                    "env",
                    "flatpak",
                    "snap",
                    "bash",
                    "sh",
                    "python3",
                    "gjs",
                    "java",
                } or denied.search(path.name):
                    continue
                catalog.setdefault(identity(path), (app.get_display_name(), app))
            except (OSError, TypeError, GLib.Error):
                continue
    for uid, rows in running.items():
        if not denied.search(uid):
            catalog.setdefault(uid, (rows[0][2].name, None))


def icon(uid):
    name, app = catalog.get(uid, (uid, None))
    theme = Gtk.IconTheme.get_default()
    image = (
        theme.lookup_by_gicon(app.get_icon(), 48, 0) if app and app.get_icon() else None
    )
    if not image:
        image = theme.lookup_icon(name, 48, 0) or theme.lookup_icon(
            "application-x-executable", 48, 0
        )
    return (
        dict(
            name=name,
            icon=base64.b64encode(
                image.load_icon().save_to_bufferv("png", [], [])[1]
            ).decode(),
        )
        if image
        else dict(name=name)
    )


def bounds(frame):
    box = frame.get_extents(Atspi.CoordType.SCREEN)
    return [box.x, box.y, box.width, box.height]


def windows(uid):
    for pid, obj, exe in running.get(uid, []):
        for frame in item(obj, 64):
            try:
                if frame.get_role_name() not in (
                    "frame",
                    "dialog",
                    "window",
                    "application",
                ):
                    continue
                uid = (
                    str(pid)
                    + "."
                    + hashlib.sha256(frame.path.encode()).hexdigest()[:16]
                )
                yield (
                    dict(
                        window=uid,
                        title=safe_text(frame.get_name()),
                        frame=bounds(frame),
                    ),
                    frame,
                    pid,
                    exe,
                )
            except GLib.Error:
                continue


def native_window(pid, title):
    screen = Wnck.Screen.get_default()
    screen.force_update()
    matches = [
        win
        for win in screen.get_windows()
        if win.get_pid() == pid and safe_text(win.get_name()) == title
    ]
    if len(matches) != 1:
        raise ValueError("请确认目标窗口唯一且仍可见")
    return matches[0]


def pump():
    while Gtk.events_pending():
        Gtk.main_iteration_do(False)


def screenshot(req, info, win, active):
    if wayland:
        portal.attach(info["window"], passive=req.get("preview", False))
        img = portal.frame()
    else:
        # Use the foreign window drawable. Never fall back to a root screenshot.
        if win.is_minimized() or not win.is_active():
            raise ValueError("请先将目标窗口置于前台")
        win_gdk = GdkX11.X11Window.foreign_new_for_display(
            Gdk.Display.get_default(), win.get_xid()
        )
        width, height = win_gdk.get_width(), win_gdk.get_height()
        if not 0 < width * height <= 32000000:
            raise ValueError("请缩小窗口后重试")
        img = Gdk.pixbuf_get_from_window(win_gdk, 0, 0, width, height)
        if not img:
            raise ValueError("此窗口无法截图")
    active()
    args = req["args"]
    output = {}
    width, height = img.get_width(), img.get_height()
    if "region" in args:
        x, y, w, h = map(int, args["region"].split(","))
        if not (
            min(x, y) >= 0 and w > 0 and h > 0 and x + w <= width and y + h <= height
        ):
            raise ValueError("截图区域超出窗口")
        img = img.new_subpixbuf(x, y, w, h)
    if req.get("preview") and len(args.get("pointer", [])) == 2:
        x, y = args["pointer"]
        if 0 <= x < width and 0 <= y < height:
            output["pointer"] = [x / width, y / height]
    scale = min(1, 1440 / max(img.get_width(), img.get_height()))
    if scale < 1:
        img = img.scale_simple(
            max(1, round(img.get_width() * scale)),
            max(1, round(img.get_height() * scale)),
            GdkPixbuf.InterpType.BILINEAR,
        )
    if img.get_has_alpha():
        w, h = img.get_width(), img.get_height()
        rgb = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, w, h)
        rgb.fill(0xFFFFFFFF)
        img.composite(rgb, 0, 0, w, h, 0, 0, 1, 1, GdkPixbuf.InterpType.NEAREST, 255)
        img = rgb
    jpg = img.save_to_bufferv("jpeg", ["quality"], ["82"])[1]
    output.update(text=f"{width} × {height}", image=base64.b64encode(jpg).decode())
    return output


def inspect(frame):
    remaining = [frame]
    seen = set()
    until = time.monotonic() + 2
    rows = []
    while remaining and len(rows) < 220 and time.monotonic() < until:
        node = remaining.pop()
        if node.path in seen:
            continue
        seen.add(node.path)
        try:
            role = node.get_role_name()
            if (
                role in {"password text", "document web", "embedded", "terminal"}
                or node.get_process_id() != frame.get_process_id()
            ):
                continue
            state = node.get_state_set()
            if role not in {"menu item", "menu"} and not (
                state.contains(Atspi.StateType.SHOWING)
                or state.contains(Atspi.StateType.VISIBLE)
            ):
                continue
            name = safe_text(node.get_name())
            if role in {"label", "text", "entry", "paragraph", "static"}:
                with contextlib.suppress(GLib.Error, TypeError):
                    body = safe_text(
                        Atspi.Text.get_text(
                            node, 0, min(300, node.get_character_count())
                        )
                    )
                    if body and body != name:
                        name = safe_text(name + " " + body)
            if name or role in {"text", "entry", "scroll pane", "push button"}:
                label = (
                    "StaticText" if role in ("label", "static", "paragraph") else role
                )
                rows.append((node, dict(name=name, role=label, key=node.path)))
            if len(remaining) < 300:
                remaining.extend(reversed(list(item(node, 180))))
        except (GLib.Error, TypeError):
            pass
    return rows, bool(remaining)


def press(obj):
    names = [obj.get_action_name(i).lower() for i in range(obj.get_n_actions())]
    for name in ("click", "press", "activate", "toggle", "select"):
        if name in names and obj.do_action(names.index(name)):
            return
    raise ValueError("控件不支持按下操作")


class XInput:
    def __init__(self):
        self.lib = ctypes.CDLL("libX11.so.6")
        self.xt = ctypes.CDLL("libXtst.so.6")
        self.lib.XOpenDisplay.restype = ctypes.c_void_p
        handle = self.lib.XOpenDisplay(None)
        if not handle:
            raise ValueError("无法连接显示服务")
        self.screen = ctypes.c_void_p(handle)

    def key(self, symbol, down):
        code = self.lib.XKeysymToKeycode(self.screen, ctypes.c_ulong(symbol))
        if code == 0:
            raise ValueError("键盘布局不支持此键")
        self.xt.XTestFakeKeyEvent(self.screen, code, int(down), 0)
        self.lib.XFlush(self.screen)

    def button(self, right, down):
        self.xt.XTestFakeButtonEvent(self.screen, 3 if right else 1, int(down), 0)
        self.lib.XFlush(self.screen)

    def move(self, x, y):
        self.xt.XTestFakeMotionEvent(self.screen, -1, x, y, 0)
        self.lib.XFlush(self.screen)


def foreground(op, args, info, win, active):
    if wayland:
        portal.attach(info["window"], True)

        def key(code, down):
            portal.notify("KeyboardKeysym", "iu", code, int(down))

        def button(right, down):
            portal.notify("PointerButton", "iu", 273 if right else 272, int(down))

        def move(x, y):
            ox, oy, w, h = portal.crop or (0, 0, *info["frame"][2:])
            if x < 0 or y < 0 or x >= w or y >= h:
                raise ValueError("坐标超出窗口")
            portal.notify(
                "PointerMotionAbsolute",
                "udd",
                portal.stream,
                float(ox + x),
                float(oy + y),
            )
    else:
        global xinput
        xinput = xinput or XInput()
        key, button = xinput.key, xinput.button

        def move(x, y):
            ox, oy, width, height = win.get_client_window_geometry()
            if x < 0 or y < 0 or x >= width or y >= height:
                raise ValueError("坐标超出窗口")
            # A floating dialog above the target must not receive the click.
            stacking = Wnck.Screen.get_default().get_windows_stacked()
            if win not in stacking:
                raise ValueError("窗口已改变")
            for other in stacking[stacking.index(win) + 1 :]:
                left, top, w, h = other.get_geometry()
                if (
                    not other.is_minimized()
                    and left <= ox + x < left + w
                    and top <= oy + y < top + h
                ):
                    raise ValueError("目标位置被遮挡")
            xinput.move(ox + x, oy + y)

    active()
    if op == "desktop_key":
        mapping = {
            "cmd": "Control_L",
            "shift": "Shift_L",
            "esc": "Escape",
            "return": "Return",
            "pageup": "Page_Up",
            "pagedown": "Page_Down",
            "space": "space",
        }
        held = []
        try:
            for name in args["key"].split("+"):
                active()
                code = Gdk.keyval_from_name(
                    mapping.get(name, name.capitalize() if len(name) > 1 else name)
                )
                key(code, True)
                held.append(code)
        finally:
            for code in reversed(held):
                key(code, False)
        return
    x, y = int(args["x"]), int(args["y"])
    move(x, y)
    if op == "desktop_hover":
        return
    right = op == "desktop_right_click"
    for _ in range(2 if op == "desktop_double_click" else 1):
        active()
        button(right, True)
        try:
            if op == "desktop_drag":
                for n in range(1, 17):
                    active()
                    move(
                        x + (int(args["toX"]) - x) * n // 16,
                        y + (int(args["toY"]) - y) * n // 16,
                    )
                    time.sleep(0.012)
        finally:
            button(right, False)
        time.sleep(0.04)


def operate(req):
    global paused
    op = req["op"]
    pump()
    if op == "resume":
        paused = False
    if op == "status":
        apps = []
        if req["apps"]:
            refresh()
            apps = [
                dict(id=uid, name=safe_text(title), running=uid in running)
                for uid, (title, app) in catalog.items()
                if not denied.search(uid)
            ]
        enabled = Atspi.get_desktop(0) is not None
        capture = not wayland or portal.supported()
        return dict(
            applications=apps,
            accessibility=enabled,
            canCapture=capture,
            screen=capture,
            wayland=wayland,
            paused=paused,
        )
    if paused:
        raise ValueError("电脑控制已暂停")
    if op in {"available", "resume", "accessibility", "screen"}:
        return {}
    uid = req["app"]
    refresh(not catalog or uid not in catalog)
    if op == "badge":
        if uid in {"chrome", "edge"}:
            word = "msedge" if uid == "edge" else "chrome"
            uid = next((v for v in running if word in v), "")
        if not req.get("activate"):
            return icon(uid)
        target = next(windows(uid), None)
        if not target:
            raise ValueError("请先打开应用")
        if wayland:
            target[1].grab_focus()
        else:
            native_window(target[2], target[0]["title"]).activate(
                Gtk.get_current_event_time()
            )
        return {}
    if uid not in catalog or denied.search(uid):
        raise ValueError("此应用不可用，请重新授权")
    if op == "desktop_open":
        app = catalog[uid][1]
        if not app or not app.launch([], None):
            raise ValueError("请先打开目标应用")
        return {}
    args = req["args"]
    listing = list(windows(uid))
    if op == "desktop_windows":
        q = args.get("title", "").casefold()
        return dict(windows=[w[0] for w in listing if q in w[0]["title"].casefold()])
    found = [
        w
        for w in listing
        if w[0]["window"] == args["window"] and w[0]["title"] == req["title"]
    ]
    if len(found) != 1:
        raise ValueError("窗口已改变，请重新读取")
    info, frame, pid, exe = found[0]
    win = None if wayland else native_window(pid, info["title"])

    def active():
        pump()
        if (
            executable(pid) != exe
            or safe_text(frame.get_name()) != info["title"]
            or not (
                frame.get_state_set().contains(Atspi.StateType.ACTIVE)
                if wayland
                else win.is_active()
            )
        ):
            raise ValueError("请将目标窗口置于前台后重试")

    if op == "desktop_focus":
        if wayland:
            frame.grab_focus()
        else:
            win.activate(Gtk.get_current_event_time())
    elif op in {"desktop_minimize", "desktop_restore", "desktop_resize"}:
        if wayland:
            if op == "desktop_resize":
                if not frame.set_extents(
                    *[int(args[s]) for s in ("x", "y", "width", "height")],
                    Atspi.CoordType.SCREEN,
                ):
                    raise ValueError("当前桌面不允许调整窗口")
            else:
                name = "minimize" if op == "desktop_minimize" else "restore"
                available = {
                    frame.get_action_name(i).lower(): i
                    for i in range(frame.get_n_actions())
                }
                if name not in available or not frame.do_action(available[name]):
                    raise ValueError("当前桌面不允许该窗口操作")
        elif op == "desktop_minimize":
            win.minimize()
        elif op == "desktop_restore":
            win.unminimize(Gtk.get_current_event_time())
        else:
            win.set_geometry(
                Wnck.WindowGravity.CURRENT,
                Wnck.WindowMoveResizeMask(15),
                *[int(args[s]) for s in ("x", "y", "width", "height")],
            )
    elif op == "desktop_capture":
        return screenshot(req, info, win, active)
    elif op in {
        "desktop_key",
        "desktop_click",
        "desktop_right_click",
        "desktop_double_click",
        "desktop_drag",
        "desktop_hover",
    }:
        foreground(op, args, info, win, active)
    else:
        rows, partial = inspect(frame)
        if op in {"desktop_read", "desktop_find", "desktop_wait"}:
            query = args.get("text", "").casefold()
            return dict(
                frame=info["frame"],
                rows=[v for _, v in rows if query in v["name"].casefold()],
                partial=partial,
            )
        if op in {"desktop_menu", "desktop_menu_press"}:
            menus = [(n, v) for n, v in rows if "menu" in v["role"]]
            if op == "desktop_menu":
                return dict(
                    text="\n".join(v["name"] for _, v in menus) or "此窗口未提供菜单"
                )
            active()
            matches = [
                n
                for n, v in menus
                if v["name"] == args["item"]
                and safe_text(n.get_parent().get_name()) == args["title"]
            ]
            if len(matches) != 1:
                raise ValueError("未找到唯一的菜单项")
            press(matches[0])
        else:
            target = next((n for n, v in rows if v == req["node"]), None)
            if target is None:
                raise ValueError("控件已改变，请重新读取")
            if op == "desktop_fill":
                if not target.get_state_set().contains(
                    Atspi.StateType.EDITABLE
                ) or not target.set_text_contents(args["text"]):
                    raise ValueError("当前控件不支持输入")
            elif op == "desktop_press":
                press(target)
            elif op == "desktop_scroll":
                if not target.scroll_to(
                    Atspi.ScrollType.TOP_EDGE
                    if args["direction"] == "up"
                    else Atspi.ScrollType.BOTTOM_EDGE
                ):
                    raise ValueError("控件不支持滚动")
            else:
                raise ValueError("不支持该操作")
    return dict(text="已完成")


xinput = None
try:
    while select.select([sys.stdin], [], [], 60)[0]:
        raw = sys.stdin.buffer.readline(65537)
        if not raw or len(raw) > 65536:
            break
        try:
            answer = operate(json.loads(raw))
        except ValueError as exc:
            answer = dict(error=safe_text(str(exc)))
        except Exception:
            answer = dict(error="桌面操作未完成，请检查应用和系统授权")
        print(json.dumps(answer, ensure_ascii=False), flush=True)
finally:
    if portal:
        portal.close()
    Atspi.exit()
