"""Remove only empty sessions freshly created by this exact, random test account."""

import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path

fixture = json.load(sys.stdin)
name = fixture["account"]
if not re.fullmatch(r"panetideqa-[0-9a-f]{32}", name):
    sys.exit(2)
native = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")) / "sessions"
for key in fixture["ids"]:
    chat = str(uuid.UUID(key))
    entry = Path.home() / ".panetide" / "threads" / chat
    if not entry.is_file() or entry.is_symlink():
        continue
    record = json.loads(entry.read_text())
    if record.get("testOwner") != name:
        continue
    # Only the known one-pixel PNG under the verified disposable QA mapping.
    files = Path.home() / ".panetide" / "tmp" / "uploads" / chat
    if files.is_dir() and not files.is_symlink():
        import base64
        for item in files.glob("pt-*/panetide-qa.png"):
            if item.is_symlink() or item.parent.is_symlink() or item.stat().st_size != 68:
                continue
            if item.read_bytes() == base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="):
                item.unlink()
                item.parent.rmdir()
        files.rmdir()
    thread = str(uuid.UUID(record["thread"]))
    if record.get("createdHere"):
        paths = list(native.glob("????/??/??/rollout-*-" + thread + ".jsonl"))
        if (
            len(paths) != 1
            or paths[0].is_symlink()
            or paths[0].stat().st_size > 1024 * 1024
        ):
            sys.exit("Unexpected QA rollout, skipped cleanup")
        lines = [json.loads(line) for line in paths[0].read_text().splitlines()]
        if (
            not lines
            or lines[0]["type"] != "session_meta"
            or lines[0]["payload"]["id"] != thread
        ):
            sys.exit("QA id mismatch, skipped cleanup")
        for line in lines:
            payload = line.get("payload", {})
            if payload.get("role") == "user" or payload.get("type") in (
                "user_message",
                "task_started",
                "turn_started",
            ):
                sys.exit("QA session contains messages, retained")
        subprocess.run(
            [fixture["codex"], "delete", "--force", thread],
            capture_output=True,
            check=True,
            timeout=9,
        )
    clear_terminal_folder(chat)  # noqa: F821
    entry.unlink()
