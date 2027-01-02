"""Read recent, visible Codex messages for IDs authorized by the caller only."""

import json
import os
import sqlite3
import stat
import sys
import time
from pathlib import Path


def recent(home, thread, file, end):
    """Walk only the authorised rollout chain, newest first, respecting cutoffs."""
    import re
    import uuid
    from datetime import datetime, timedelta, timezone

    logical = str(uuid.UUID(thread))
    if logical != thread:
        return
    seen = set()
    base = None
    while file and file not in seen and time.monotonic() < end:
        seen.add(file)
        if file.is_symlink():
            return
        file = file.resolve(strict=True)
        if not (
            file.is_relative_to(home / "sessions")
            or file.is_relative_to(home / "archived_sessions")
        ):
            return
        if not re.search(
            "-" + re.escape(logical) + r"(?:_[0-9a-f-]{36})?\.jsonl$", file.name
        ):
            return
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
                return
            meta = json.loads(f.readline(65536))
            if meta.get("type") != "session_meta" or meta["payload"]["id"] != thread:
                return
            pos = st.st_size if not base else base.get("end_byte_offset")
            if type(pos) is not int or not 0 < pos <= st.st_size:
                return
            carry = b""
            while pos and time.monotonic() < end:
                start = max(0, pos - 262144)
                f.seek(start)
                lines = (f.read(pos - start) + carry).split(b"\n")
                pos = start
                carry = lines.pop(0) if pos else b""
                if len(carry) > 2 * 1024 * 1024:
                    carry = b"invalid"
                for raw in reversed(lines):
                    if b"event_msg" not in raw:
                        continue
                    try:
                        item = json.loads(raw)
                    except ValueError:
                        continue
                    if not isinstance(item, dict) or item.get("type") != "event_msg":
                        continue
                    if base and item.get("ordinal", 0) >= base["end_ordinal_exclusive"]:
                        continue
                    event = item.get("payload") or {}
                    if event.get("type") == "thread_rolled_back":
                        return
                    yield event
        base = meta["payload"].get("history_base")
        if (
            not isinstance(base, dict)
            or type(base.get("end_ordinal_exclusive")) is not int
        ):
            return
        parent = str(uuid.UUID(base["thread_id"]))
        suffix = "-" + logical + ("" if parent == logical else "_" + parent) + ".jsonl"
        folders = [file.parent]
        stamp = int(parent.replace("-", "")[:12], 16) / 1000
        if stamp < 253402214400:
            day = datetime.fromtimestamp(stamp, timezone.utc)
            folders.extend(
                home / "sessions" / (day + timedelta(days=d)).strftime("%Y/%m/%d")
                for d in (0, -1, 1)
            )
        file = next(
            (
                p
                for folder in folders
                for p in folder.glob("rollout*" + suffix)
                if not p.is_symlink()
            ),
            None,
        )


def matches(req):
    query = req["query"].lower()
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
    root = Path(os.environ.get("CODEX_SQLITE_HOME") or home)
    databases = [
        p
        for p in root.glob("state_*.sqlite")
        if p.stem[6:].isdigit() and not p.is_symlink()
    ]
    if not databases or not query:
        return {"partial": True} if query else {}
    path = max(databases, key=lambda p: int(p.stem[6:]))
    end = time.monotonic() + 2
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
    output = {}
    budget = 128
    skip = req.get("offset", 0)
    seen = 0
    try:
        for chat, thread in req["ids"]:
            if not budget:
                break
            if time.monotonic() >= end:
                output["partial"] = True
                break
            row = db.execute(
                "SELECT rollout_path FROM threads WHERE id=?", (thread,)
            ).fetchone()
            if not row or not row[0]:
                continue
            try:
                found = []
                for event in recent(home, thread, Path(row[0]), end):
                    kind = event.get("type")
                    if kind not in ("user_message", "agent_message") or event.get(
                        "moderation"
                    ):
                        continue
                    body = event.get("message")
                    if not isinstance(body, str):
                        continue
                    pos = body.lower().find(query)
                    if pos < 0:
                        continue
                    seen += 1
                    if seen <= skip:
                        continue
                    start, stop = max(pos - 13, 0), pos + len(query) + 38
                    found.append(
                        dict(
                            snippet=body[start:stop],
                            user=kind == "user_message",
                            before=start > 0,
                            after=stop < len(body),
                            count=body.lower().count(query),
                        )
                    )
                    budget -= 1
                    if not budget:
                        output["more"] = seen
                        break
                if time.monotonic() >= end:
                    output["partial"] = True
                if found:
                    output[chat] = found[::-1]
            except (OSError, ValueError, TypeError, AttributeError, KeyError):
                continue
        return output
    finally:
        db.close()


def search_native(request):
    """Stream only verified visible messages. Never start a daemon to search."""
    import select
    import subprocess

    try:
        exe = request.pop("codex")
        socket_path = private_socket(exe, start=False)  # noqa: F821
        sibling = Path(exe).parent / ".panetide-node"
        node = str(sibling) if sibling.is_file() else "node"
        cmd = session_command(node, sys.argv[2])  # noqa: F821
        with subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
            env={k: v for k, v in os.environ.items() if not k.startswith("NODE_")},
        ) as process:
            try:
                process.stdin.write(
                    json.dumps({"socket": socket_path, "search": request}).encode()
                    + b"\n"
                )
                deadline = time.monotonic() + 4
                data = b""
                while (remaining := deadline - time.monotonic()) > 0:
                    ready = select.select(
                        [process.stdout, sys.stdin], [], [], remaining
                    )[0]
                    if sys.stdin in ready:
                        process.stdin.write(b"cancel\n")
                        try:
                            process.wait(timeout=0.6)
                        except subprocess.TimeoutExpired:
                            pass
                        return {}
                    if process.stdout not in ready:
                        break
                    chunk = os.read(process.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    data += chunk
                    if len(data) > 1_048_576:
                        break
                    while b"\n" in data:
                        line, data = data.split(b"\n", 1)
                        if line.startswith(b"PT_PROGRESS "):
                            print(line.decode(), flush=True)
                        else:
                            result = json.loads(line)
                            if isinstance(result, dict) and "error" not in result:
                                return result
                            return None
            finally:
                if process.poll() is None:
                    process.terminate()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, SystemExit):
        pass
    return None


if (
    __name__ == "__main__"
    and "terminal_folder" in globals()
    and sys.argv[1] == "search"
):
    request = json.loads(
        getattr(sys.stdin.buffer, "raw", sys.stdin.buffer).readline(65536)
    )
    output = search_native(request)
    if output is None:
        output = matches(request)
    print(json.dumps(output, ensure_ascii=False))
    sys.exit(0)

if __name__ == "__main__" and "terminal_folder" not in globals():
    print(json.dumps(matches(json.load(sys.stdin)), ensure_ascii=False))
