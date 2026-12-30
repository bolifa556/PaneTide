#!/usr/bin/env python3
"""Exercise attach.py against a disposable Linux tmux server, with real PTYs."""

import base64
import json
import os
import pty
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path


def run(attach):
    chat, first, device = [str(uuid.uuid4()) for _ in range(3)]
    target = "r" + chat.replace("-", "")
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        env = {**os.environ, "HOME": tmp, "TMUX_TMPDIR": tmp, "TERM": "xterm-256color"}
        tmux = ["tmux", "-L", "panetide-" + target, "-f", "/dev/null"]
        clients = []

        def tm(*args):
            return subprocess.check_output(
                tmux + list(args), env=env, text=True
            ).strip()

        def open_client(
            owner, computer, previous=None, takeover=False, stop=False, watch=False
        ):
            request = {
                "id": chat,
                "owner": owner,
                "device": computer,
                "previousRoute": previous,
                "takeover": takeover,
                "stop": stop,
                "watch": watch,
                "executable": "/bin/sh",
            }
            master, slave = pty.openpty()
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    attach,
                    base64.b64encode(json.dumps(request).encode()).decode(),
                ],
                env=env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
            )
            os.close(slave)
            clients.append((proc, master))
            return proc

        def verify(proc):
            for _ in range(60):
                if tm("list-clients", "-F", "#{client_pid}") == str(proc.pid):
                    return
                if proc.poll() is not None:
                    break
                time.sleep(0.05)
            raise AssertionError("client did not attach")

        try:
            tm("new-session", "-d", "-s", target, "sleep", "90")
            tm("set-option", "-t", target, "@panetide_owner", first)
            original = tm("display-message", "-p", "-t", target, "#{pane_pid}")
            master, slave = pty.openpty()
            old = subprocess.Popen(
                tmux + ["attach", "-t", target],
                stdin=slave,
                stdout=slave,
                stderr=slave,
                env=env,
            )
            os.close(slave)
            clients.append((old, master))
            verify(old)
            watcher = open_client(str(uuid.uuid4()), "observer", watch=True)
            for _ in range(60):
                flags = tm("list-clients", "-F", "#{client_pid} #{client_flags}")
                if str(watcher.pid) in flags:
                    break
                time.sleep(0.05)
            row = next(
                r for r in flags.splitlines() if r.startswith(str(watcher.pid) + " ")
            )
            assert "read-only" in row and "ignore-size" in row, row
            assert tm("show-options", "-qv", "-t", target, "@panetide_owner") == first
            print("read-only observer ignores size; owner preserved")
            watcher.terminate()
            watcher.wait(timeout=4)
            verify(old)
            assert open_client(str(uuid.uuid4()), "other").wait(timeout=4) == 72
            second = str(uuid.uuid4())
            verify(open_client(second, device, first))
            old.wait(timeout=4)
            third = str(uuid.uuid4())
            current = open_client(third, device)
            verify(current)
            assert open_client(str(uuid.uuid4()), "other", third).wait(timeout=4) == 72
            assert (
                open_client(str(uuid.uuid4()), device, third, stop=True).wait(timeout=4)
                != 0
            )
            verify(current)
            verify(open_client(str(uuid.uuid4()), "other", takeover=True))
            assert tm("display-message", "-p", "-t", target, "#{pane_pid}") == original
            print(
                "legacy reconnect, same-device restart, foreign refusal, stop guard and explicit handoff passed"
            )
        finally:
            subprocess.run(tmux + ["kill-server"], env=env, check=False)
            for proc, fd in clients:
                os.close(fd)
                proc.wait(timeout=4)


if __name__ == "__main__":
    run((Path(__file__).resolve().parents[1] / "src-tauri/src/attach.py").read_text())
