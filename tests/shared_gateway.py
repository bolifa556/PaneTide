"""Two disposable logins sharing one ACP runtime. No SSH keys, provider account or Docker."""

import concurrent.futures
import contextlib
import json
import os
import runpy
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

src = Path(__file__).resolve().parents[1]
program = src / "scripts/shared/gateway.py"
cli = src / "src-tauri/src/panetide_cli.py"
errors = []


def frame(tag, data):
    return struct.pack("!BI", tag, len(data)) + data


def readn(link, size):
    out = bytearray()
    while len(out) < size:
        chunk = link.recv(size - len(out))
        if not chunk:
            raise EOFError()
        out.extend(chunk)
    return out


def accept(sock, handler):
    def go():
        while True:
            try:
                pipe, _ = sock.accept()
            except OSError:
                return
            threading.Thread(target=run, args=(pipe,), daemon=True).start()

    def run(pipe):
        with pipe:
            try:
                handler(pipe)
            except (
                OSError,
                ValueError,
                KeyError,
                EOFError,
                AssertionError,
                subprocess.SubprocessError,
            ) as e:
                errors.append(e)

    threading.Thread(target=go, daemon=True).start()


def listen(path):
    sock = socket.socket(socket.AF_UNIX)
    sock.bind(str(path))
    sock.listen(8)
    return sock


def check(login, scope=None):
    me = root / login
    cwd = me / "workspace"
    cwd.mkdir(parents=True, exist_ok=True)
    peer = me / "peer"
    peer.mkdir(exist_ok=True)
    device_id = str(uuid.uuid4())
    route = uuid.uuid4()
    chat = str(uuid.uuid4())
    (me / ".panetide").mkdir(exist_ok=True)
    tickets = {}

    def handle(sock):
        msg = json.loads(sock.makefile("rb", buffering=0).readline(65536))
        if "reverse" not in msg:
            assert msg["chatId"] == chat
            kind = msg["tool"]
            if kind == "locate":
                # Let the sender fill its pipe before the recipient is authorized.
                time.sleep(0.45)
                r = {"kind": "device", "id": device_id}
            elif kind == "device_directory":
                r = {"owner": login}
            elif kind in ("workspace", "terminal_connect"):
                ticket = str(uuid.uuid4())
                tickets[ticket] = (
                    msg["args"]["command"],
                    cwd if kind == "workspace" else peer,
                )
                r = {"terminal": 1, "reverse": ticket, "route": str(route)}
            else:
                raise AssertionError(kind)
            sock.sendall(
                json.dumps({"ok": True, "result": json.dumps(r)}).encode() + b"\n"
            )
            return
        cmd, here = tickets.pop(msg["reverse"])
        sock.sendall(b"1")
        # The test client can invoke only this fixture's known transfer worker.
        import shlex

        vector = shlex.split(cmd)
        assert vector[:3] == ["python3", "-I", "-c"] and "pt-copy-" in vector[3]
        with subprocess.Popen(
            [sys.executable, *vector[1:]],
            cwd=here,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        ) as p:

            def upload():
                try:
                    while True:
                        tag, n = struct.unpack("!BI", readn(sock, 5))
                        data = readn(sock, n)
                        if tag == 2:
                            break
                        assert tag == 1
                        p.stdin.write(data)
                except (OSError, EOFError):
                    pass
                finally:
                    with contextlib.suppress(OSError):
                        p.stdin.close()

            t = threading.Thread(target=upload, daemon=True)
            t.start()
            while buf := p.stdout.read(24576):
                sock.sendall(frame(11, buf))
            sock.sendall(frame(13, struct.pack("!I", p.wait())))
            t.join(1)

    with listen(me / ".panetide" / ("d-" + route.hex + ".sock")) as socket1:
        accept(socket1, handle)
        child = subprocess.Popen(
            [sys.executable, "-I", base / "agent", "acp"],
            cwd=cwd,
            env=dict(
                os.environ,
                HOME=str(me),
                PANETIDE_ROUTE=str(route),
                PANETIDE_TERMINAL=chat,
                PANETIDE_ACP_WORKSPACE=scope or "",
            ),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        try:
            import select

            assert select.select([child.stdout], [], [], 10)[0]
            start = json.loads(child.stdout.readline())
            assert start["method"] == "panetide/workspace"
            folder = Path(start["params"]["cwd"])
            assert folder.is_relative_to(shared)
            if scope:
                assert folder.parent == shared / ".panetide/workspaces"
                assert not (folder / "route").exists()
                msg = {
                    "method": "session/load",
                    "params": {"cwd": str(cwd), "sessionId": "old"},
                }
                child.stdin.write(json.dumps(msg).encode() + b"\n")
                child.stdin.flush()
                msg["params"]["cwd"] = str(folder)
                assert json.loads(child.stdout.readline()) == msg
                return folder

            def pt(*args):
                return subprocess.check_output(
                    [sys.executable, "-I", folder / "bin/pt", *args],
                    stdin=subprocess.DEVNULL,
                    cwd=folder,
                    env=dict(os.environ, HOME=str(shared), PANETIDE_PUBLIC=str(folder)),
                    timeout=20,
                )

            assert json.loads(pt("list", "--json")) == {"owner": login}
            data = os.urandom(3 * 1024 * 1024 + 300)
            (folder / "original").write_bytes(data)
            pt("cp", "original", "@workspace:from-agent")
            assert (cwd / "from-agent").read_bytes() == data
            pt("cp", "@workspace:from-agent", "@peer:elsewhere")
            assert (peer / "elsewhere").read_bytes() == data
            pt("cp", "@peer:elsewhere", "回传")
            assert (folder / "回传").read_bytes() == data
        finally:
            child.stdin.close()
            child.wait(timeout=7)
        assert not tickets
        return folder


with tempfile.TemporaryDirectory(dir="/tmp") as temp:
    root = Path(temp)
    shared = root / "shared"
    shared.mkdir()
    base = root / "entry"
    base.mkdir()
    shutil.copy(program, base / "gateway.py")
    (base / "agent").symlink_to("gateway.py")
    (base / "gateway.py").chmod(0o700)
    shutil.copy(cli, base / "pt")
    service = base / "svc"
    (base / "provider.json").write_text(
        json.dumps(
            {
                "socket": str(service),
                "programs": {"agent": "/bin/cat", "arguments": {"agent": []}},
            }
        )
    )
    cfg = json.loads((base / "provider.json").read_text())
    cfg["programs"]["arguments"]["agent"] = ["acp"]
    agent = base / "agent-script"
    agent.write_text("#!/bin/sh\nexec /bin/cat\n")
    agent.chmod(0o700)
    cfg["programs"]["agent"] = str(agent)
    (base / "provider.json").write_text(json.dumps(cfg))
    with listen(service) as server:

        def spawn(pipe):
            subprocess.run(
                [sys.executable, "-I", base / "gateway.py", "provide"],
                env=dict(os.environ, HOME=str(shared)),
                cwd=shared,
                stdin=pipe,
                stdout=pipe,
                check=True,
                timeout=60,
            )

        accept(server, spawn)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            paths = list(pool.map(check, ("A", "B")))
        deadline = time.monotonic() + 6
        while any(p.exists() for p in paths) and time.monotonic() < deadline:
            time.sleep(0.08)
        assert paths[0] != paths[1] and not any(p.exists() for p in paths)
        first = check("A", "work")
        assert first == check("A", "work")
        assert first != check("A", "other")
        assert first != check("B", "work")
        mod = runpy.run_path(str(program))
        context = mod["acp_folder"]
        context.__wrapped__.__globals__["HOME"] = shared
        scratch = shared / ".panetide/public"
        legacy = scratch / "tmpa_123456"
        sid = str(uuid.uuid4())
        project = (
            shared
            / ".qoder-cn/projects"
            / mod["re"].sub("[^a-zA-Z0-9]", "-", str(legacy))
        )
        project.mkdir(parents=True)
        record = project / (sid + ".jsonl")
        record.write_text("untouched")
        req = dict(workspace="8" * 64, session=sid)
        with context("qoder", req, root) as a:
            assert a == legacy
            with context("qoder", req, root) as b:
                assert a == b
            assert a.is_dir()
        assert not legacy.exists() and record.read_text() == "untouched"
        with context("qoder", dict(req, session=str(uuid.uuid4())), root) as other:
            assert other != legacy
            (other / "saved").write_text("keep")
        assert (other / "saved").read_text() == "keep"
        try:
            with context("qoder", dict(workspace="../escape"), root):
                raise AssertionError()
        except ValueError:
            pass
    assert not errors, errors
print(
    "PASS two simultaneous login homes, fixed chat routing, binary ACP↔workspace↔peer transfers, cleanup"
)
