"""User-initiated macOS fixture test. Refuses to operate any pre-existing app."""

import base64
import json
import os
import plistlib
import select
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="panetide-mac-") as work:
    path = Path(work)
    bid = "dev.panetide.fixture." + uuid.uuid4().hex
    app = path / "Fixture.app/Contents"
    exe = app / "MacOS/Fixture"
    exe.parent.mkdir(parents=True)
    (app / "Info.plist").write_bytes(
        plistlib.dumps(
            {
                "CFBundleExecutable": "Fixture",
                "CFBundleName": "PaneTide Fixture",
                "CFBundleIdentifier": bid,
                "NSPrincipalClass": "NSApplication",
                "CFBundlePackageType": "APPL",
            }
        )
    )
    clang = [
        "clang",
        "-fobjc-arc",
        "-framework",
        "Cocoa",
        "-framework",
        "ApplicationServices",
        "-framework",
        "Carbon",
        "-framework",
        "ScreenCaptureKit",
    ]
    subprocess.run([*clang, str(root / "tests/mac-fixture.m"), "-o", exe], check=True)
    subprocess.run(
        [
            *clang,
            str(root / "tests/mac-driver.m"),
            str(root / "src-tauri/src/desktop.m"),
            "-o",
            path / "driver",
        ],
        check=True,
    )

    def line(child):
        if not select.select([child.stdout], [], [], 12)[0]:
            raise TimeoutError("fixture timed out")
        return child.stdout.readline()

    with (
        subprocess.Popen(
            [
                "/usr/bin/open",
                "-n",
                *([] if os.environ.get("PANETIDE_QA_FRONT") == "yes" else ["-g"]),
                "-W",
                "--stdout",
                path / "ready",
                "--stderr",
                path / "log",
                app.parent,
            ]
        ) as fixture,
        subprocess.Popen(
            [path / "driver"], stdin=subprocess.PIPE, stdout=subprocess.PIPE
        ) as driver,
    ):
        try:
            for _ in range(120):
                if (path / "ready").exists() and (path / "ready").read_bytes().strip():
                    break
                time.sleep(0.05)
            pid = int((path / "ready").read_bytes().strip())
            time.sleep(1.2)

            window = ""

            def call(op, node=None, **args):
                request = {
                    "op": op,
                    "app": bid,
                    "args": {"window": window, **args},
                    "title": "PaneTide QA",
                }
                if args.get("pointer"):
                    request["preview"] = True
                if node:
                    request["node"] = node
                driver.stdin.write(json.dumps(request).encode() + b"\n")
                driver.stdin.flush()
                return json.loads(line(driver))

            def ok(op, node=None, **args):
                res = call(op, node, **args)
                if "error" in res:
                    print("Fixture process", fixture.poll(), "while running", op)
                    print(
                        "Fixture window events",
                        [
                            s
                            for s in (path / "log").read_text().splitlines()
                            if s.startswith("fixture-window")
                        ],
                    )
                    raise AssertionError((op, res["error"]))
                return res

            status = ok("status")
            print("System permission checks", status["accessibility"], status["screen"])
            if not status["accessibility"]:
                raise RuntimeError(
                    "No accessibility permission, system settings were not changed."
                )
            windows = ok("desktop_windows")["windows"]
            assert len(windows) == 1, windows
            w = windows[0]
            window = w["window"]
            assert int(window.split(".")[0]) == pid
            print("Verified disposable window", window, w["frame"])
            nodes = ok("desktop_read")["rows"]
            print("Fixture nodes", [(r["role"], r["name"]) for r in nodes])
            assert len(ok("desktop_find", text="测试按钮")["rows"]) == 1
            assert not ok("desktop_wait", text="没有这种控件")["rows"]
            print("Fixture menu", ok("desktop_menu")["text"])
            assert ok("desktop_windows", title="QA")["windows"][0]["window"] == window
            assert ok("desktop_windows", title="no such title")["windows"] == []
            assert "项目选项" in ok("desktop_menu", title="测试菜单")["text"]
            assert "error" in call("desktop_menu", title="测试菜单", item="项目选项")
            print("Minimize", ok("desktop_minimize")["text"])
            time.sleep(0.6)
            assert not ok("desktop_windows")["windows"]
            print("Restore", ok("desktop_restore")["text"])
            time.sleep(0.6)
            assert ok("desktop_windows")["windows"][0]["window"] == window
            text = next(r for r in nodes if r["role"] == "AXTextField")
            press = next(r for r in nodes if r["name"] == "测试按钮")
            lock = next(r for r in nodes if r["name"] == "加入保护字段")
            assert "error" in call("desktop_press", {**press, "name": "changed"})
            ok("desktop_fill", text, text="PaneTide")
            ok("desktop_press", press)
            assert "已收到 PaneTide" in str(ok("desktop_read"))
            print("Verified value, AXPress, stale-ref rejection")
            if status["screen"] and status["canCapture"]:
                preview = ok("desktop_capture", pointer=[120, 72])
                assert all(0 < v < 1 for v in preview["pointer"]), (
                    "Invalid preview location"
                )
                for region, name in [("", "target"), ("15,45,300,130", "crop")]:
                    shot = ok("desktop_capture", region=region)
                    jpg = base64.b64decode(shot["image"], validate=True)
                    assert jpg.startswith(b"\xff\xd8") and len(jpg) < 540000
                    print("Window-only screenshot", name, shot["text"], len(jpg))
                    if region:
                        assert shot["text"].startswith("300 × 130 px")
                        assert "15,45,300,130 pt" in shot["text"]
                    if os.environ.get("PANETIDE_TEST_SHOTS"):
                        (
                            Path(os.environ["PANETIDE_TEST_SHOTS"]) / f"mac-{name}.jpg"
                        ).write_bytes(jpg)
            if os.environ.get("PANETIDE_QA_FRONT") == "yes":
                ok("desktop_focus")
                ok("desktop_menu_press", title="测试菜单", item="项目选项")
                time.sleep(0.15)
                assert "项目选项" in str(ok("desktop_read"))
                ok("desktop_key", key="cmd+s")
                time.sleep(0.15)
                assert "保存快捷键" in str(ok("desktop_read"))
                ok("desktop_key", key="tab")
                ok("desktop_key", key="shift+tab")
                ok("desktop_hover", x="150", y="188")
                ok("desktop_double_click", x="142", y="178")
                ok("desktop_right_click", x="152", y="182")
                ok("desktop_fill", text, text="Mouse QA")
                ok("desktop_click", x="360", y="96")
                time.sleep(0.14)
                after = ok("desktop_read")
                assert "已收到 Mouse QA" in str(after), str(
                    [r["name"] for r in after["rows"]]
                )
                ok("desktop_drag", x="55", y="96", toX="84", toY="96")
                time.sleep(0.15)
                delivered = [
                    entry.split()
                    for entry in (path / "log").read_text().splitlines()
                    if entry.startswith("fixture-received ")
                ]
                assert any(entry[1] == "10" for entry in delivered), delivered
                assert "fixture-second-click" in (path / "log").read_text()
                assert all(entry[-1] == window.split(".")[1] for entry in delivered), (
                    delivered
                )
                for event in ("3", "4", "5", "6"):
                    assert any(entry[1] == event for entry in delivered), delivered
                assert delivered[-1][1] == "2"
                print(
                    "Verified foreground shortcuts, click, drag and focused window",
                    len(delivered),
                )
            new = ok("desktop_resize", x="95", y="135", width="490", height="308")
            time.sleep(0.1)
            assert ok("desktop_windows")["windows"][0]["frame"][2:] == [490, 308], new
            ok("desktop_press", lock)
            assert "error" in call("desktop_read")
            assert "error" in call("desktop_capture")
            print("Verified resize and secure field handoff")
        finally:
            driver.terminate()
            if "pid" in locals() and fixture.poll() is None:
                command = subprocess.check_output(
                    ["ps", "-p", str(pid), "-o", "comm="], text=True
                ).strip()
                if command == str(exe):
                    os.kill(pid, 15)
            fixture.terminate()
