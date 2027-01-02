"""Opt-in Unix PTY test for cold start and per-thread identity on one shared Codex daemon.

All credentials are fixtures. A temporary HOME and loopback-only Responses endpoint
keep both test conversations out of the user's real account and workspace.
"""

import base64
import fcntl
import json
import os
import pty
import re
import runpy
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

root = Path(__file__).resolve().parents[1]
exe = shutil.which("codex")
if not exe:
    sys.exit("This test needs a local Codex CLI and Node.js.")
structured = "--structured" in sys.argv
requests = []


class Local(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        size = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(size)
        if "/responses" not in self.path:
            self.send_error(400)
            return
        requests.append(raw)
        if profile == "structured" and len(requests) > 3:
            time.sleep(0.45)  # Hold a real App Server turn open for steer tests.
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        turn = "resp_local"
        result = {
            "id": "message_local",
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [
                {"type": "output_text", "text": "LOCAL_TEST_OK", "annotations": []}
            ],
        }
        if profile == "structured" and len(requests) in (1, 2):
            name = "view-" + str(len(requests)) + ".png"
            result = {
                "type": "function_call",
                "name": "view_image",
                "call_id": "picture_" + str(len(requests)),
                "arguments": json.dumps({"path": str(work / name)}),
            }
        # Exercise the actual daemon shell on both a new and resumed thread.
        # The temporary helper shows usage only, without a real device link.
        if profile == "plain" and not any(
            b"function_call_output" in item for item in requests
        ):
            result = {
                "type": "function_call",
                "name": "exec_command",
                "call_id": "call_pt",
                "arguments": json.dumps(
                    {"cmd": "echo UUID=$PANETIDE_CHAT; pt --help", "login": True}
                ),
            }
        for obj in [
            {
                "type": "response.created",
                "response": {"id": turn, "status": "in_progress"},
            },
            {"type": "response.output_item.done", "output_index": 0, "item": result},
            {
                "type": "response.completed",
                "response": {
                    "id": turn,
                    "status": "completed",
                    "output": [result],
                    "usage": {
                        "input_tokens": 24,
                        "output_tokens": 2,
                        "total_tokens": 26,
                    },
                },
            },
        ]:
            self.wfile.write(("data: " + json.dumps(obj) + "\n\n").encode())
        self.wfile.flush()


def read(fd, limit, match):
    start = time.monotonic()
    data = bytearray()
    while time.monotonic() - start < limit:
        if not select.select([fd], [], [], 0.1)[0]:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        data.extend(chunk)
        if b"\033[6n" in chunk:
            os.write(fd, b"\033[1;1R")
        if b"\033[c" in chunk:
            os.write(fd, b"\033[?1;2c")
        if match in data:
            break
    return " ".join(
        re.sub(
            r"\x1b\[[0-9:;<>?]*[ -/]*[@-~]", "", data.decode("utf8", "replace")
        ).split()
    )


if __name__ != "__main__":
    raise RuntimeError("Run this standalone, in a separate Python process")

with (
    tempfile.TemporaryDirectory(dir="/tmp", prefix="panetide-local-") as d,
    ThreadingHTTPServer(("127.0.0.1", 0), Local) as service,
):
    threading.Thread(target=service.serve_forever, daemon=True).start()
    temp = Path(d).resolve()
    bundle = temp / "starter.gz"
    subprocess.run(
        ["node", str(root / "scripts/pack-session.mjs"), str(bundle)],
        check=True,
        timeout=18,
    )
    home = temp / "codex"
    home.mkdir(mode=0o700)
    work = temp / "repo"
    work.mkdir()
    os.chdir(work)
    url = f"http://127.0.0.1:{service.server_port}/v1"
    subprocess.run(
        [sys.executable, root / "src-tauri/src/install_cli.py"],
        env=dict(os.environ, HOME=str(temp)),
        input=(root / "src-tauri/src/panetide_cli.py").read_bytes(),
        check=True,
    )
    oldpath = os.environ["PATH"]
    os.environ.clear()
    os.environ.update(
        HOME=str(temp),
        CODEX_HOME=str(home),
        PATH=oldpath,
        TERM="xterm-256color",
        LANG="en_US.UTF-8",
        OPENAI_BASE_URL=url,
        OPENAI_API_KEY="sk-test-placeholder",
    )
    (home / "config.toml").write_text(f'''model_provider = "fixture"
model = "gpt-6"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Offline test"
base_url = "{url}"
wire_api = "responses"
supports_websockets = false
[projects."{work}"]
trust_level = "trusted"
''')
    (home / "auth.json").write_text('{"OPENAI_API_KEY":"sk-test-placeholder"}')
    native = runpy.run_path(str(root / "src-tauri/src/history.py"))
    prep = runpy.run_path(str(root / "src-tauri/src/prepare.py"), init_globals=native)
    sys.argv = ["test", "", base64.b64encode(bundle.read_bytes()).decode()]

    def daemon(arg):
        p = subprocess.run(
            [exe, "app-server", "daemon", arg],
            cwd=work,
            timeout=18,
            check=False,
            capture_output=True,
            text=True,
        )

        if arg == "version":
            if not p.stdout:
                return {"status": "notRunning"}
            return json.loads(p.stdout)

    if daemon("version")["status"] == "running":
        raise RuntimeError("expected a new private codex home")
    try:
        if structured:
            from structured_session import exercise

            profile = "structured"
            exercise(root, temp, work, exe, bundle)
            from handoff import exercise as handoff

            handoff(root, temp, work, exe, bundle)
            assert requests[-1].count(b"one imported prompt") == 1
            assert requests[-1].count(b"one imported reply") == 1
            assert requests[-1].count(b"after transfer") == 1
            print("Confirmed thread/inject_items at the model endpoint exactly once")
            remote = b"test environment"
            local = b"Private station fixture"
            assert requests and requests[0].count(remote) == 1
            assert all(
                body.count(remote) <= 1 and local not in body for body in requests
            )
            from station_session import exercise as station

            start = len(requests)
            station(temp, work, exe, bundle)
            own = requests[start:]
            assert own and own[0].count(local) == 1
            assert all(body.count(local) <= 1 and remote not in body for body in own)
            print(
                "Verified separate remote and local instructions, no double injection"
            )
            sys.exit(0)
        marker = str(uuid.uuid4())
        for profile in ("alpha", "bravo", "plain"):
            chat = str(uuid.uuid4())
            tag = f"account-marker-{marker}-{profile}"
            other = "bravo" if profile == "alpha" else "alpha"
            context = f"PaneTide offline test profile {profile} {tag}"
            p = {
                "id": chat,
                "codex": exe,
                "cwd": str(work),
            }
            existing = None
            for attempt in range(2):
                if attempt:
                    daemon("stop")
                    time.sleep(0.4)
                cli = None
                master = None
                try:
                    with prep["subscription"](
                        p, existing, context if existing is None else "DO_NOT_REINJECT"
                    ) as t:
                        # The active sandbox profile is independent of request approvals.
                        assert p["initialAccess"] == "workspace", p.get("initialAccess")
                        observer = runpy.run_path(
                            str(root / "src-tauri/src/observe.py"),
                            init_globals={"session_command": prep["session_command"]},
                        )
                        probe = observer["query_status"](
                            p["daemonSocket"], [], sys.argv[2], access_thread=t
                        )
                        assert probe.get("access") == p["initialAccess"], probe
                        existing = t
                        info = daemon("version")
                        assert info["status"] == "running" and info[
                            "socketPath"
                        ].startswith(str(home) + "/")
                        assert str(uuid.UUID(t)) == t
                        master, slave = pty.openpty()
                        fcntl.ioctl(
                            master,
                            termios.TIOCSWINSZ,
                            struct.pack("HHHH", 38, 118, 0, 0),
                        )
                        # Set the controlling terminal after exec, outside the HTTP worker's interpreter.
                        command = prep["tui_command"](chat, t, exe, p["daemonSocket"])
                        cli_home = native["terminal_folder"](chat)
                        if not attempt:
                            # The temporary, loopback-only provider is not part of the production setup.
                            cfg = cli_home / "config.toml"
                            first, settings = cfg.read_text().split("\n", 1)
                            cfg.write_text(
                                first
                                + "\n"
                                + (home / "config.toml").read_text()
                                + "\n"
                                + settings
                            )
                        cli = subprocess.Popen(
                            [
                                sys.executable,
                                "-c",
                                "import fcntl,os,sys,termios;fcntl.ioctl(0,termios.TIOCSCTTY,0);os.execv(sys.argv[1],sys.argv[1:])",
                                *command,
                            ],
                            cwd=work,
                            stdin=slave,
                            stdout=slave,
                            stderr=slave,
                            start_new_session=True,
                        )
                        os.close(slave)
                        out = read(master, 11, b"Ask Codex")
                        assert "Ask Codex" in out, "Unexpected startup screen"
                        read(master, 0.55, b"never")
                    prompt = (
                        b"Say hello only."
                        if attempt == 0
                        else b"Continue in this thread."
                    )
                    requests.clear()

                    # Use the same bracketed paste framing as the desktop. The first
                    # session exercises a native command, image and non-image path.
                    def paste(data):
                        return b"\x1b[200~" + data + b"\x1b[201~"

                    composer = profile == "alpha" and attempt == 0
                    if composer:
                        os.write(master, paste(b"/permissions") + b"\r")
                        # "Permissions" is also in the normal status bar. Wait
                        # for the menu choices before dismissing the overlay.
                        screen = read(master, 5, b"Full Access")
                        assert "Permissions" in screen and "Full Access" in screen
                        os.write(master, b"\x1b")
                        read(master, 2, b"Ask Codex")
                        assert not any(prompt in row for row in requests)
                        image = work / "panetide.png"
                        image.write_bytes(
                            base64.b64decode(
                                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
                            )
                        )
                        upload = (
                            temp / ".panetide" / "attachments" / chat / "tmpoffline"
                        )
                        upload.mkdir(parents=True)
                        doc = upload / "说明.md"
                        doc.write_text("example")
                        rich = paste(os.fsencode(image)) + paste(
                            prompt + b"\n" + os.fsencode(doc)
                        )
                        os.write(master, rich + b"\r")
                    else:
                        os.write(master, paste(prompt) + b"\r")
                    out = read(master, 13, b"LOCAL_TEST_OK")
                    assert "LOCAL_TEST_OK" in out, "Missing loopback response"
                    # A resumed TUI can repaint the previous LOCAL_TEST_OK before
                    # the new reply and Codex's asynchronous history write.
                    expected = ["Say hello only."]
                    if attempt:
                        expected.insert(0, "Continue in this thread.")
                    deadline = time.monotonic() + 5
                    while True:
                        history = native["native_inputs"](chat, t)
                        if history == expected and any(prompt in s for s in requests):
                            break
                        if time.monotonic() >= deadline:
                            raise AssertionError((history, len(requests)))
                        read(master, 0.1, b"never")
                    if profile == "plain":
                        assert any(
                            b"usage: pt" in r and b"UUID=" + chat.encode() in r
                            for r in requests
                        ), "Daemon could not locate pt in its own chat"
                    assert history == expected, history
                    assert native["native_inputs"](chat, str(uuid.uuid4())) == []
                    assert not (home / "history.jsonl").exists()
                    print("Verified per-chat CLI history with text only")
                    current = [s for s in requests if prompt in s]
                    assert current, "local model fixture did not receive the request"
                    assert b"DO_NOT_REINJECT" not in current[0]
                    assert f"account-marker-{marker}-{other}".encode() not in current[0]
                    first = json.loads(current[0])
                    if composer:
                        assert b"input_image" in current[0], (
                            "image pasted as plain text"
                        )
                        assert (prompt.decode() + "\\n" + str(doc)) in json.dumps(
                            first, ensure_ascii=False
                        )
                        print(
                            "Verified native menu, inline image and multiline file reference"
                        )
                    tools = [
                        t for t in first["tools"] if t.get("name") == "mcp__panetide"
                    ]
                    assert not tools and current[0].count(tag.encode()) == 1
                    print("Verified the active identity for", profile)
                finally:
                    if master is not None:
                        os.close(master)
                    if cli is not None and cli.poll() is None:
                        cli.terminate()
                        try:
                            cli.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            cli.kill()
                            cli.wait(timeout=4)
    finally:
        info = daemon("version")
        if info.get("socketPath", "").startswith(str(home) + "/") or info.get(
            "managedCodexPath", ""
        ).startswith(str(home) + "/"):
            daemon("stop")
        service.shutdown()
