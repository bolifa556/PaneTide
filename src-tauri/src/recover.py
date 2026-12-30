"""Read-only startup check. The desktop reconnects through the normal thread handoff."""

import fcntl
import json
import os
import pathlib
import subprocess
import sys
import uuid

target = "r" + uuid.UUID(sys.argv[1]).hex


def run(*args):
    return subprocess.run(
        ["tmux", "-L", "panetide-" + target, *args],
        check=False,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=4,
    )


def recover():
    # Serialize the owner check and the respawn with a concurrent device handoff.
    lock = os.open(
        pathlib.Path.home() / ".panetide/locks/startup",
        os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
        0o600,
    )
    fcntl.lockf(lock, fcntl.LOCK_EX, 1, int(target[1:9], 16))
    if (
        run("show-options", "-qv", "-t", target, "@panetide_owner").stdout.strip()
        != sys.argv[2]
    ):
        return "changed"
    if run("display-message", "-p", "-t", target, "#{pane_dead}").stdout.strip() != "1":
        return "running"
    text = "".join(
        run("capture-pane", "-p", "-J", "-S", "-8", "-t", target).stdout.lower().split()
    )
    if "timedout" in text and ("-32603" in text or "routingdiscovery" in text):
        return "timeout"
    return "failed"


print(json.dumps(recover()))
