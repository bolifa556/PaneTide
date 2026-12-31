"""Read recent, visible Codex messages for IDs authorized by the caller only."""
import json
import os
import sqlite3
import stat
import sys
import time
from pathlib import Path


def matches(req):
    query = req["query"].lower()
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
    root = Path(os.environ.get("CODEX_SQLITE_HOME") or home)
    databases = [p for p in root.glob("state_*.sqlite")
                 if p.stem[6:].isdigit() and not p.is_symlink()]
    if not databases or not query:
        return {}
    path = max(databases, key=lambda p: int(p.stem[6:]))
    end = time.monotonic() + 2
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
    output = {}
    budget = 128
    try:
        for chat, thread in req["ids"]:
            if not budget or time.monotonic() >= end:
                break
            row = db.execute("SELECT rollout_path FROM threads WHERE id=?", (thread,)).fetchone()
            if not row or not row[0]:
                continue
            try:
                file = Path(row[0]).resolve(strict=True)
                if not (file.is_relative_to(home / "sessions") or
                        file.is_relative_to(home / "archived_sessions")):
                    continue
                if not file.name.endswith(thread + ".jsonl"):
                    continue
                fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd, "rb") as f:
                    st = os.fstat(fd)
                    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
                        continue
                    meta = json.loads(f.readline(65536))
                    if meta.get("type") != "session_meta" or meta["payload"]["id"] != thread:
                        continue
                    f.seek(max(0, st.st_size - 262144))
                    data = f.read(262144).splitlines()
                found = []
                for raw in reversed(data):
                    if b'event_msg' not in raw:
                        continue
                    try:
                        item = json.loads(raw)
                    except ValueError:
                        continue
                    if item.get("type") != "event_msg":
                        continue
                    event = item["payload"]
                    kind = event.get("type")
                    if kind == "thread_rolled_back":
                        break
                    if kind not in ("user_message", "agent_message") or event.get("moderation"):
                        continue
                    body = event.get("message")
                    if not isinstance(body, str):
                        continue
                    body = body.rsplit("</panetide-context>", 1)[-1]
                    if "<panetide-context>" in body:
                        continue
                    pos = body.lower().find(query)
                    if pos < 0:
                        continue
                    start, stop = max(pos - 13, 0), pos + len(query) + 38
                    found.append(dict(snippet=body[start:stop], user=kind == "user_message",
                                      before=start > 0, after=stop < len(body)))
                    budget -= 1
                    if not budget or len(found) == 12:
                        break
                if found:
                    output[chat] = found[::-1]
            except (OSError, ValueError, TypeError, AttributeError, KeyError):
                continue
        return output
    finally:
        db.close()


if __name__ == "__main__":
    print(json.dumps(matches(json.load(sys.stdin)), ensure_ascii=False))

