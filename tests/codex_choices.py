"""Verify two native configurations survive unloading and a daemon restart in a temporary HOME."""

import json
import select
import shutil
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path

from codex_loopback import loopback, seen

exe = shutil.which("codex")
node = shutil.which("node")
root = Path(__file__).resolve().parents[1]
assert exe and node


@contextmanager
def daemon():
    with subprocess.Popen(
        [exe, "app-server", "--listen", "unix://" + str(sock)],
        env=env,
        cwd=work,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as server:
        try:
            for _ in range(100):
                if sock.exists() and server.poll() is None:
                    break
                time.sleep(0.05)
            yield
        finally:
            server.terminate()
            server.wait(5)
            sock.unlink(missing_ok=True)


def task(thread=None, **changes):
    with subprocess.Popen(
        [node, root / "src-tauri/src/session.cjs"],
        env=env,
        cwd=work,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        bufsize=0,
    ) as proc:

        def send(**cmd):
            proc.stdin.write(json.dumps(cmd).encode() + b"\n")

        def wait(event):
            while select.select([proc.stdout], [], [], 10)[0]:
                line = proc.stdout.readline()
                assert line, (proc.poll(), event)
                v = json.loads(line)
                assert v.get("type") != "notice" and "error" not in v, v
                if v.get("type") == event:
                    return v
            raise ValueError(event)

        try:
            send(structured=True, socket=str(sock), cwd=str(work), thread=thread)
            tid = wait("ready")["thread"]
            loaded = wait("loaded")
            cfg = loaded.get("config", {})
            if changes:
                send(op="send", requestId="one", text="isolated fixture", **changes)
                done = wait("done")
                assert done.get("status") == "completed", done
            return tid, {
                k: cfg.get(k) for k in ["access", "mode", "model", "effort", "tier"]
            }
        finally:
            proc.stdin.close()
            proc.wait(5)


def check(label):
    current = [task(tid)[1] for tid in ids]
    for request, actual in zip(options, current):
        for key, val in request.items():
            assert actual[key] == val, (key, val, actual)
    print(
        "PASS",
        label,
        "read/plan/high and full/default/medium/priority remained separate",
    )


with loopback() as (work, home, sock, env):
    options = [
        dict(access="read", mode="plan", model="gpt-6", effort="high"),
        dict(
            access="full",
            mode="default",
            model="gpt-6.3-astra",
            effort="medium",
            tier="priority",
        ),
    ]
    with daemon():
        ids = [task(**values)[0] for values in options]
        assert ids[0] != ids[1]
        check("resume")
        time.sleep(1.6)
        check("resume after unload")
    with daemon():
        check("fresh daemon")
    assert len(seen) == 2, "resume must not start new turns"
