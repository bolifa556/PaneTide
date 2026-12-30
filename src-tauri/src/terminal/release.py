"""End only this application's native, private tmux sessions on explicit exit."""

import json
import subprocess
import sys
import uuid

owner, chats = json.load(sys.stdin)
for chat, channel in chats:
    target = "r" + uuid.UUID(chat).hex
    # Test and end on the tmux server so a different device's new owner wins
    # even if it took over between the desktop's snapshot and this request.
    subprocess.run(
        [
            "tmux",
            "-L",
            "panetide-" + target,
            "-f",
            "/dev/null",
            "if-shell",
            "-F",
            "-t",
            target,
            "#{&&:#{==:#{@panetide_owner},"
            + str(uuid.UUID(owner))
            + "},"
            + "#{==:#{@panetide_channel},"
            + str(uuid.UUID(channel))
            + "}}",
            "kill-session -t " + target,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
