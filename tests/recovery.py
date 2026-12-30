"""Exercise the exact shipped recovery helper against a disposable tmux socket over SSH."""

import base64
import json
import os
import re
import shlex
import subprocess
import uuid
from pathlib import Path

host = os.environ["PANETIDE_TEST_HOST"]
launcher = os.environ.get("PANETIDE_TEST_LAUNCHER", "")
assert re.fullmatch(r"[a-zA-Z0-9_][.a-zA-Z0-9_-]*", host)
base = shlex.quote(launcher) + " " if launcher else ""
testid, owner = uuid.uuid4(), uuid.uuid4()
target = "r" + testid.hex
check = (Path(__file__).resolve().parents[1] / "src-tauri/src/recover.py").read_text()
helpers = Path(__file__).resolve().parents[1] / "src-tauri/src"
attach = (helpers / "cleanup.py").read_text() + "\n" + (helpers / "attach.py").read_text()
stop = base64.b64encode(
    json.dumps(
        {"id": str(testid), "owner": str(owner), "stop": True, "takeover": False}
    ).encode()
).decode()
script = f"""
set -eu
umask 077
mkdir -p "$HOME/.panetide/locks"
id={testid}
target={target}
owner={owner}
tm() {{ tmux -L "panetide-$target" -f /dev/null "$@"; }}
cleanup() {{ python3 -c {shlex.quote(attach)} {stop}; }}
trap cleanup EXIT
tm new-session -d -s "$target" -x 96 -y 24 sh -c 'sleep 0.15; echo "Error: account/read failed: workspace routing discovery timed out (code -32603)"; sleep 2; exit 1'
tm set -t "$target" @panetide_owner "$owner"
tm setw -t "$target" remain-on-exit failed
probe() {{ python3 -c {shlex.quote(check)} "$id" "$1"; }}
test "$(probe "$owner")" = '"running"'
sleep 2.3
test "$(probe wrong)" = '"changed"'
test "$(probe "$owner")" = '"timeout"'
test "$(tm display-message -p -t "$target" '#{{pane_dead}}')" = 1
cleanup
trap - EXIT
test ! -S "${{TMUX_TMPDIR:-/tmp}}/tmux-$(id -u)/panetide-$target"
echo "Only a dead, owned, timed-out session is eligible for a full CLI reconnect"
echo "The explicit stop also removed its stale tmux socket"
"""
subprocess.run(
    [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ForwardAgent=no",
        host,
        base + "sh -s",
    ],
    input=script,
    text=True,
    timeout=18,
    check=True,
)
