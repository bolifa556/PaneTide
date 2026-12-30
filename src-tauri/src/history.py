"""Manage terminal state and input history for one chat."""

import json
import os
import pathlib
import re
import shutil
import stat
import uuid


def terminal_folder(chat):
    return pathlib.Path.home() / ".panetide" / "terminal" / str(uuid.UUID(chat))


def clear_terminal_folder(chat):
    """Remove only this TUI's private state. Never follow its shared-store links."""
    home = terminal_folder(chat)
    config = home / "config.toml"
    if (
        home.parent.is_symlink()
        or home.is_symlink()
        or config.is_symlink()
        or not config.is_file()
        or not config.read_text().startswith(f"# PaneTide {home.name}\n")
        or not shutil.rmtree.avoids_symlink_attacks
    ):
        return
    shutil.rmtree(home)


def native_inputs(chat, thread):
    """Codex is the only writer. Read a bounded tail, never a shared history or transcript."""
    home = terminal_folder(chat)
    file = home / "history.jsonl"
    if (
        home.parent.is_symlink()
        or home.is_symlink()
        or file.is_symlink()
        or not file.is_file()
    ):
        return []
    with os.fdopen(
        os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as f:
        info = os.fstat(f.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_nlink != 1
        ):
            return []
        f.seek(max(0, info.st_size - 1048576))
        tail = f.read(1048576)
    base = home.parent.parent
    refs = re.compile(
        "(?:"
        + re.escape(str(base / "attachments" / home.name))
        + r"/tmp[\w-]+|"
        + re.escape(str(base / "tmp" / "uploads" / home.name))
        + r"/pt-[0-9a-f]{24}-[0-9a-f]{16})/[^/]+"
    )
    result = []
    for line in reversed(tail.splitlines()):
        try:
            entry = json.loads(line)
            if entry.get("session_id") != thread:
                continue
            text = entry["text"]
            if not isinstance(text, str):
                continue
            # Strip only references to uploads from this chat. Never reopen a file.
            parts = text.split("\n")
            while parts and refs.fullmatch(parts[-1]):
                parts.pop()
            text = "\n".join(parts)
            if text.startswith("[Image #"):
                text = re.sub(r"^(?:\[Image #\d+\](?: |$))+", "", text)
            if text.strip():
                result.append(text)
                if len(result) == 64:
                    break
        except (ValueError, KeyError, AttributeError, TypeError):
            continue
    return result
