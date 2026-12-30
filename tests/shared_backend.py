"""Compare tmux pane PIDs with their actual Codex Unix socket peers on a Linux test server."""

import json
import re
import subprocess
import sys
import uuid
from pathlib import Path

peers = {}
for key in json.load(sys.stdin):
    target = "r" + uuid.UUID(key).hex
    pid = int(
        subprocess.check_output(
            [
                "tmux",
                "-L",
                "panetide-" + target,
                "display-message",
                "-p",
                "-t",
                target,
                "#{pane_pid}",
            ],
            timeout=4,
        )
    )
    assert pid not in peers
    peers[pid] = set()
owners = {}
ends = {}
for line in subprocess.check_output(["ss", "-xnHp"], text=True, timeout=5).splitlines():
    proc = re.search(r'"codex",pid=(\d+)', line)
    fields = line.split()
    if proc and len(fields) >= 9 and fields[1] == "ESTAB":
        owners[fields[5]] = int(proc[1])
        ends[fields[5]] = fields[7]
for fd, pid in owners.items():
    other = owners.get(ends[fd])
    if pid in peers and other and other != pid:
        args = (Path("/proc") / str(other) / "cmdline").read_bytes().split(b"\x00")
        if b"app-server" in args:
            peers[pid].add(other)
print(
    f"{len(peers)} native Codex terminals, {sum(bool(v) for v in peers.values())} connected, {len(set().union(*peers.values()))} shared backend"
)
assert peers and all(peers.values()) and len(set().union(*peers.values())) == 1
