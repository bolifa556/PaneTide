#!/usr/bin/env python3
"""Local CLI integration with a private fake tmux and device socket."""

import json
import os
import socket
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

src = Path(__file__).resolve().parents[1] / "src-tauri/src"
with tempfile.TemporaryDirectory(dir="/tmp") as home:
    root = Path(home)
    env = dict(os.environ, HOME=home, PATH=home + ":" + os.environ["PATH"])
    route = uuid.uuid4()
    chat = uuid.uuid4()
    tmux = root / "tmux"
    tmux.write_text("#!/bin/sh\necho " + str(route) + "\n")
    tmux.chmod(0o700)
    server = root / ".panetide"
    cli = server / "bin/panetide"

    def install(*args):
        return subprocess.run(
            [sys.executable, src / "install_cli.py", *args],
            check=False,
            env=env,
            input=(src / "panetide_cli.py").read_bytes(),
            capture_output=True,
        )

    assert install().returncode == 0
    before = cli.stat()
    assert install().returncode == 0 and cli.stat().st_ino == before.st_ino
    assert before.st_mode & 0o777 == 0o700
    thread = uuid.uuid4()
    env["CODEX_THREAD_ID"] = str(thread)
    (server / "threads").mkdir()
    (server / "threads" / str(chat)).write_text(json.dumps({"thread": str(thread)}))
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(server / ("d-" + route.hex + ".sock")))
        listener.listen()
        listener.settimeout(4)

        def invoke(args, tool, fields, ok=True):
            with subprocess.Popen(
                [("pt" if args == ["list"] or "--title" in args else cli), *args],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            ) as proc:
                client, _ = listener.accept()
                with client:
                    data = json.loads(client.makefile("rb").readline())
                    assert data == {
                        "chatId": str(chat),
                        "tool": tool,
                        "args": fields,
                    }, data
                    client.sendall(
                        json.dumps({"ok": ok, "result": "test"}).encode() + b"\n"
                    )
                out, err = proc.communicate(timeout=3)
                assert proc.returncode == int(not ok) and b"test" in (
                    out if ok else err
                )

        env["PATH"] = str(cli.parent) + ":" + env["PATH"]
        invoke(["list"], "devices", {})
        env["PANETIDE_CHAT"] = str(chat)
        invoke(["list"], "devices", {})
        env.pop("CODEX_THREAD_ID")
        invoke(["list"], "devices", {})
        env["CODEX_THREAD_ID"] = str(uuid.uuid4())
        assert (
            subprocess.run(
                ["pt", "list"], env=env, capture_output=True, timeout=2
            ).returncode
            != 0
        )
        del env["PANETIDE_CHAT"]
        env["CODEX_THREAD_ID"] = str(thread)
        invoke(["devices"], "devices", {})
        command = "git status --short && printf '%s' '一行命令'"
        invoke(
            ["server", "build", command],
            "server_ssh",
            {"server": "build", "command": command},
        )
        invoke(
            [
                "--device",
                "书房 Mac",
                "--browser",
                "edge",
                "browser",
                "fill",
                "ref=1",
                "text=a=b",
            ],
            "browser_fill",
            {"device": "书房 Mac", "browser": "edge", "ref": "1", "text": "a=b"},
        )
        invoke(
            ["--title", "核对发行说明", "browser", "read"],
            "browser_read",
            {"_ptTitle": "核对发行说明"},
        )
        invoke(
            ["desktop", "read", "window=1.42", "--title", "核对窗口"],
            "desktop_read",
            {"window": "1.42", "_ptTitle": "核对窗口"},
        )
        invoke(["--chat", str(chat), "desktop", "help"], "help", {"plugin": "desktop"})
        invoke(
            ["device", "Mac mini", "pwd"],
            "terminal_connect",
            {"device": "Mac mini", "mode": "exec", "command": "pwd"},
            False,
        )
        for args in [
            ["--server", "build", "--device", "other", "shell", "pwd"],
            ["server", "build", "two", "args"],
            ["server", "build"],
            ["device"],
            ["host", "pwd"],
            ["--server", "build", "browser", "read"],
            ["browser", "read", "device=other"],
            ["--browser", "other", "browser", "read"],
            ["--chat", "bad", "info"],
        ]:
            assert (
                subprocess.run(
                    [cli, *args], check=False, env=env, capture_output=True, timeout=3
                ).returncode
                != 0
            )
    with socket.socket(socket.AF_UNIX) as other:
        other.bind(str(server / "d-other.sock"))
        other.listen()
        assert install("remove", route.hex).returncode == 0 and cli.exists()
        assert not (server / f"d-{route.hex}.sock").exists()
    assert install("remove", route.hex).returncode == 0 and not cli.exists()
    assert not (cli.parent / "pt").is_symlink()
    old = server / f"d-{route.hex}.sock"
    current = uuid.uuid4().hex
    with socket.socket(socket.AF_UNIX) as old_socket:
        old_socket.bind(str(old))
        old_socket.listen()
        assert install("prepare", current, route.hex).returncode == 0
        assert install("prepare", route.hex).returncode != 0 and old.is_socket()
    assert install("prepare", current, route.hex).returncode == 0
    assert not old.exists() and (server / "d-other.sock").is_socket()
    old.symlink_to(server / "d-other.sock")
    assert install("prepare", route.hex).returncode != 0 and old.is_symlink()
    old.unlink()
    old.write_text("unmanaged")
    assert (
        install("prepare", route.hex).returncode != 0 and old.read_text() == "unmanaged"
    )
    assert install().returncode == 0
    cli.write_text("unmanaged")
    assert install().returncode != 0 and cli.read_text() == "unmanaged"
print(
    "CLI install, thread lookup, browser targeting, rejection, terminal requests and file protection passed"
)
