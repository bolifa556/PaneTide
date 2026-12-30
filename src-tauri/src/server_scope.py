"""Only resolve IDs already in the signed-in PaneTide profile. No history enumeration."""

import json
import os
import sqlite3
import uuid
from pathlib import Path

# Standalone checks import this module. SSH supplies link in the same bundle.
if __name__ == "server_scope":
    from link_project import link


def scope_path():
    home = Path(
        os.environ.get("CODEX_SQLITE_HOME")
        or os.environ.get("CODEX_HOME")
        or Path.home() / ".codex"
    )
    files = [
        (int(p.stem[6:]), p)
        for p in home.glob("state_*.sqlite")
        if p.stem[6:].isdigit() and not p.is_symlink()
    ]
    if not files:
        return None
    return max(files)[1].resolve()


def scope_db():
    path = scope_path()
    if path:
        return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)


def scope_stamp():
    path = scope_path()
    if not path:
        return None
    parts = [str(path)]
    for f in (path, Path(str(path) + "-wal"), Path.home() / ".panetide" / "threads"):
        try:
            s = f.stat()
            parts.append((s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns))
        except FileNotFoundError:
            parts.append(None)
    import hashlib

    return hashlib.sha256(repr(parts).encode()).hexdigest()


def sync_snapshot(request):
    # Resolve mappings in the SSH user's home. Send only verified thread IDs,
    # never an SSH workspace path or credentials, to the published index.
    exe = request.get("codex")
    if exe and "public_provider" in globals() and public_provider(exe):  # noqa: F821
        data = {
            k: request[k]
            for k in ("probe", "projects", "confirmed", "revision")
            if k in request
        }
        if "probe" not in request:
            data["known"] = {
                k: mapped_thread(k, t) for k, t in request.get("known", {}).items()
            }
        try:
            rev = (Path.home() / ".panetide" / "threads").stat().st_mtime_ns
        except FileNotFoundError:
            rev = 0
        marker = str(rev) + ":"
        if "probe" in data:
            if not data["probe"].startswith(marker):
                return {"found": {}, "retry": True}
            data["probe"] = data["probe"][len(marker) :]
        out = public_index(exe, dict(mode="snapshot", **data))  # noqa: F821
        if out.get("stamp"):
            out["stamp"] = marker + out["stamp"]
        return out
    stamp = scope_stamp()
    if "probe" in request:
        if stamp and request["probe"] == stamp:
            return {"found": {}, "stamp": stamp}
        return {"found": {}, "retry": True}
    result = scoped_snapshot(request)
    if stamp and stamp == scope_stamp():
        result["stamp"] = stamp
    return result


def encode_snapshot(result):
    import base64
    import zlib

    text = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    if len(text) > 65536:
        return "z:" + base64.b64encode(zlib.compress(text.encode(), 1)).decode()
    return text


def mapped_thread(key, expected=None):
    path = Path.home() / ".panetide" / "threads" / str(uuid.UUID(key))
    if path.parent.is_symlink() or path.is_symlink():
        raise ValueError("无效的会话映射")
    if path.is_file():
        thread = str(uuid.UUID(json.loads(path.read_text())["thread"]))
        if expected and expected != thread:
            raise ValueError("对话关联已改变，请刷新")
        return thread
    return expected


def project_record(db, key):
    if db is None:
        return None
    row = db.execute(
        "SELECT p.id,p.name FROM project_idempotency_keys k JOIN projects p ON p.id=k.project_id WHERE k.key=?",
        ("panetide-" + str(uuid.UUID(key)),),
    ).fetchone()
    if row is None:
        return None
    return dict(id=row[0], name=row[1])


def scoped_snapshot(req):
    db = scope_db()
    found = {}
    projects = {}
    if db is None:
        return dict(found=found, projects=projects)
    try:
        db.execute("BEGIN")
        identity = os.stat(db.execute("PRAGMA database_list").fetchone()[2])
        source = f"{identity.st_dev:x}-{identity.st_ino:x}"
        for key, previous in req["projects"].items():
            record = project_record(db, key)
            if record:
                if not previous or previous == record["id"]:
                    projects[key] = record
            elif (
                previous
                and not db.execute(
                    "SELECT 1 FROM projects WHERE id=?", (previous,)
                ).fetchone()
            ):
                projects[key] = None
        lookup = {p["id"]: key for key, p in projects.items() if p}
        for key, prior in req["known"].items():
            thread = prior or mapped_thread(key)
            if not thread:
                continue
            row = db.execute(
                "SELECT name,title,archived,project_id FROM threads WHERE id=?",
                (thread,),
            ).fetchone()
            if not row:
                if prior and req.get("confirmed", {}).get(key) == source:
                    found[key] = dict(
                        thread=thread, source=source, name="", missing=True
                    )
                continue
            name, title, archived, pid = row
            entry = dict(
                thread=thread,
                source=source,
                name=" ".join((name or title or "").split())[:128],
                archived=bool(archived),
            )
            if pid is None or pid in lookup:
                entry["project"] = lookup.get(pid)
                entry["membership"] = True
            found[key] = entry
        return dict(found=found, projects=projects)
    finally:
        db.close()


def published_lookup(request):
    """A narrow query used by a shared provider. IDs come from the bound profile."""
    project = request.get("project")
    thread = request.get("thread")
    db = scope_db()
    if not db:
        return {}
    try:
        db.execute("BEGIN")
        if thread:
            exists = db.execute(
                "SELECT 1 FROM threads WHERE id=?", (str(uuid.UUID(thread)),)
            ).fetchone()
            if not exists:
                return {}
        result = {"ready": True}
        if project:
            record = project_record(db, project)
            result["project"] = record
            if record and "owned" in request:
                owned = {str(uuid.UUID(v)) for v in request["owned"] if v}
                result["exclusive"] = all(
                    row[0] in owned
                    for row in db.execute(
                        "SELECT id FROM threads WHERE project_id=?", (record["id"],)
                    )
                )
        return result
    finally:
        db.close()


def scoped_write(req):
    """Only the host supplies executable, IDs and the validated runtime paths."""
    exe = req["codex"]
    command = req["command"]
    action = command["action"]
    public = "public_provider" in globals() and public_provider(exe)  # noqa: F821
    is_project = action in ("create", "update", "remove")
    thread = (
        None if is_project else mapped_thread(command["chat"], command.get("thread"))
    )
    if not is_project and not thread:
        return None
    lookup = {"project": command.get("id"), "thread": thread}
    if action == "remove":
        lookup["owned"] = [mapped_thread(k, t) for k, t in req["owned"].items()]
    if public:
        data = public_index(exe, dict(mode="lookup", **lookup))  # noqa: F821
    else:
        data = published_lookup(lookup)
    record = data.get("project")
    if is_project:
        key = command["id"]
        if record and command.get("previous") not in (None, record["id"]):
            raise ValueError("原生项目关联已改变，请刷新")
        if not record:
            if command.get("previous"):
                raise ValueError("原生项目不存在，请刷新")
            if action == "remove":
                return None
            return link(
                exe,
                "-",
                dict(
                    action="create",
                    id=key,
                    name=command["name"],
                    path=""
                    if public
                    else command["path"]
                    if action == "create"
                    else command["before"],
                    scoped=True,
                ),
            )
        if action == "create":
            return record["id"]
        if action == "remove" and not data.get("exclusive"):
            raise ValueError("项目含未登记的对话，请仅从 PaneTide 移除")
        command["id"] = record["id"]
        if public:
            command["before"] = ""
        return link(exe, "-", command)
    if not data.get("ready"):
        raise ValueError("原生对话尚未就绪，请稍后重试")
    if action == "move" and command.get("id"):
        if not record:
            raise ValueError("未找到目标项目，请刷新")
        command["id"] = record["id"]
    return link(exe, thread, command)
