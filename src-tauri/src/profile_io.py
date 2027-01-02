"""One SSH invocation. No installation or background processes. The client owns the data model."""

import fcntl
import json
import os
import pathlib
import pwd
import sqlite3
import sys
import tempfile
import time


def host_system():
    # SSH host, before starting any per-agent launcher. Never source os-release.
    info = os.uname()
    name = info.sysname
    if name == "Linux":
        for path in ("/etc/os-release", "/usr/lib/os-release"):
            try:
                with open(path, encoding="utf-8", errors="replace") as source:
                    fields = dict(
                        line.split("=", 1)
                        for line in source.read(16384).splitlines()
                        if line.startswith(("NAME=", "PRETTY_NAME="))
                    )
                label = fields.get("PRETTY_NAME") or fields.get("NAME") or ""
                label = label.strip().strip(chr(34) + chr(39))
                if label and label.isprintable():
                    name = label[:96]
                    break
            except OSError:
                pass
    elif name == "Darwin":
        import platform

        name = ("macOS " + platform.mac_ver()[0]).strip()
    return {"name": name, "arch": info.machine[:48]}


os.umask(0o077)
raw = sys.stdin.buffer.read()
if raw.startswith(b"x"):
    import zlib

    raw = zlib.decompress(raw)
request = json.loads(raw)
del raw
home = pathlib.Path.home()
launcher = request["launcher"]
if launcher == "auto":
    # No implicit execution of a program just because a directory exists.
    # A private adapter can opt in with one link owned by this SSH login.
    entry = home / ".panetide" / "launcher"
    launcher = ""
    if entry.parent.is_symlink():
        sys.exit("账号目录不可为链接")
    if entry.is_symlink() and entry.lstat().st_uid == os.getuid():
        resolved = entry.resolve()
        if resolved.is_file() and os.access(resolved, os.X_OK):
            launcher = str(resolved)
launcher = os.path.expanduser(launcher)
legacy = home / ".panetide/profiles"
adapter = pathlib.Path(launcher)
if adapter.parts[-2:] == ("bin", "enter") and adapter.parent.parent.parent == home:
    legacy = adapter.parent.parent / "profiles"
base = home / ".panetide" / "users"
account = request["account"]
if not account or not all(c.isalnum() or c in "-_" for c in account):
    sys.exit("无效的PaneTide 账户")
target = base / account
old = legacy / account
for path in (base.parent, base, target, legacy.parent, legacy, old):
    if path.is_symlink():
        sys.exit("账号目录不可为链接")
if old.exists() and target.exists():
    sys.exit("存在两份账号目录，未合并或覆盖")
folder = old if old.exists() else target
file = folder / "profile.json"
if file.is_symlink():
    sys.exit("配置文件不可为链接")


def index(write=False):
    path = folder / "index.db"
    if path.is_symlink() or not write and not path.is_file():
        sys.exit("聊天索引不可用")
    db = sqlite3.connect(path, timeout=5)
    if write:
        db.execute("PRAGMA secure_delete=FAST")
        db.execute(
            "CREATE TABLE IF NOT EXISTS chats (id TEXT, rev INTEGER, body TEXT, at INTEGER, PRIMARY KEY(id,rev)) WITHOUT ROWID"
        )
        db.execute("CREATE INDEX IF NOT EXISTS changes ON chats(rev)")
        db.execute(
            "CREATE TABLE IF NOT EXISTS removed_chats(id TEXT PRIMARY KEY,native INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID"
        )
        if not any(
            col[1] == "native" for col in db.execute("PRAGMA table_info(removed_chats)")
        ):
            db.execute(
                "ALTER TABLE removed_chats ADD COLUMN native INTEGER NOT NULL DEFAULT 0"
            )
        db.execute(
            "CREATE TABLE IF NOT EXISTS mirror(chat TEXT,key TEXT,data TEXT,PRIMARY KEY(chat,key)) WITHOUT ROWID"
        )
    return db


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


drop_mirrors = []


def store(data, prior):
    # profile.json is the commit point. Keep the previous row through atomic rename.
    version = data["version"]
    chats = data["chats"]
    with index(True) as db:
        db.execute("DELETE FROM chats WHERE rev>=?", (version,))
        if not prior or not prior.get("indexed"):
            db.execute("DELETE FROM chats")
        else:
            db.execute(
                "DELETE FROM chats WHERE rev<? AND id IN (SELECT id FROM chats WHERE rev=?)",
                (version - 1, version - 1),
            )
        cutoff = int(time.time()) - 7 * 86400
        floor = db.execute(
            "SELECT max(rev) FROM chats WHERE body IS NULL AND at<?", (cutoff,)
        ).fetchone()[0]
        data["floor"] = max((prior or {}).get("floor", 0), floor or 0)
        if floor:
            db.execute("DELETE FROM chats WHERE body IS NULL AND at<?", (cutoff,))
        patch = request.get("patch") and prior and prior.get("indexed")
        if patch:
            drop = request.get("removed", [])
        else:
            have = {
                r[0] for r in db.execute("SELECT id FROM chats WHERE body IS NOT NULL")
            }
            drop = have.difference(c["id"] for c in chats)
        drop_mirrors.extend(drop)
        now = int(time.time())
        db.executemany(
            "INSERT INTO chats VALUES (?,?,NULL,?)", ((k, version, now) for k in drop)
        )
        for c in chats:
            body = encode(c)
            db.execute(
                "INSERT INTO chats SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM chats WHERE id=? AND body=?)",
                (c["id"], version, body, now, c["id"], body),
            )
    data["indexed"] = True
    data["chats"] = []


def read():
    if file.exists():
        if file.stat().st_size > 4_000_000:
            sys.exit("入口索引过大")
        with file.open(encoding="utf-8") as f:
            return json.load(f)
    return None


def exchange(db, chat, msg):
    def lookup(key):
        row = db.execute(
            "SELECT data FROM mirror WHERE chat=? AND key=?", (chat, key)
        ).fetchone()
        return row[0] if row else None

    version = lookup("v")
    if msg.get("inspect"):
        if msg.get("known") == version:
            return dict(current=True)
        return dict(v=version, head=lookup("head"))
    if msg.get("expected") != version:
        return dict(conflict=True)
    if "get" in msg:
        return dict(data=[lookup(k) for k in msg["get"]])
    rows = list(msg.get("put", {}).items())
    if "head" in msg:
        rows.extend([("head", msg["head"]), ("v", msg["v"])])
        db.executemany(
            "DELETE FROM mirror WHERE chat=? AND key=?",
            ((chat, k) for k in msg.get("remove", [])),
        )
    db.executemany(
        "INSERT OR REPLACE INTO mirror VALUES (?,?,?)", ((chat, k, v) for k, v in rows)
    )
    return dict(ok=True)


if "journal" in request or "removedChats" in request:
    lock = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX)
    current = read()
    if (
        not current
        or not current.get("indexed")
        or current["account"] != account
        or not current.get("linkKey")
        or current["linkKey"] != request.get("linkKey")
        or not any(
            d["id"] == request["device"] and d.get("route") == request["route"]
            for d in current["devices"]
        )
    ):
        sys.exit("设备连接已更新")
    if "removedChats" in request:
        ids = request["removedChats"]
        if not isinstance(ids, list) or len(ids) > 128:
            sys.exit("无效的对话列表")
        native = request.get("nativeOnly") is True
        with index(True) as db:
            confirmed = [
                key
                for key in ids
                if db.execute(
                    "SELECT 1 FROM removed_chats WHERE id=? AND native>=? AND NOT EXISTS (SELECT 1 FROM chats WHERE id=? AND body IS NOT NULL AND rev<=?)",
                    (key, native, key, current["version"]),
                ).fetchone()
            ]
        print(encode({"purged": confirmed} if native else confirmed))
        sys.exit(0)
    chat = request["chat"]
    with index(True) as db:
        row = db.execute(
            "SELECT body FROM chats WHERE id=? AND rev<=? ORDER BY rev DESC LIMIT 1",
            (chat, current["version"]),
        ).fetchone()
        if not row or not row[0] or not json.loads(row[0]).get("structured"):
            sys.exit("对话不可用")
        result = exchange(db, chat, request["journal"])
    print(encode(result))
    sys.exit(0)


data = request.get("write")
if data is not None or request.get("migrate"):
    if request.get("migrate") and not file.is_file():
        sys.exit("缺少账号索引")
    # A delayed update must not recreate a deleted account as an empty
    # directory. Only registration can create the target.
    if data is not None and request["expected"] and not file.is_file():
        print('{"conflict":true}')
        sys.exit(0)
    if folder == old or (data is not None and not request["expected"]):
        base.mkdir(mode=0o700, parents=True, exist_ok=True)
        if folder == target:
            folder.mkdir(mode=0o700, exist_ok=True)
    lock = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX)
    previous = read()
    if previous and previous["account"] != account:
        sys.exit("账号索引不匹配")
    if (
        data is not None
        and (previous["version"] if previous else 0) != request["expected"]
    ):
        print('{"conflict":true}')
        sys.exit(0)
    if folder == old:
        if (
            not previous
            or target.exists()
            or not os.path.samestat(os.fstat(lock), old.lstat())
        ):
            sys.exit("账号目录已变化，请重新连接")
        # One same-volume rename. Cross-device moves must never copy credentials or split ownership.
        old.rename(target)
        folder = target
        file = folder / "profile.json"
    if request.get("migrate"):
        print('{"ok":true}')
        sys.exit(0)
    # Keep one atomic revision for project metadata, identity and chat ownership.
    for chat in data["chats"]:
        for key in ("pinned", "archived", "customName"):
            if chat.get(key) is False:
                del chat[key]
        if chat.get("projectId") is None:
            chat.pop("projectId", None)
    if previous and previous.get("indexed") and not request.get("index"):
        sys.exit("请更新 PaneTide 后再编辑聊天")
    if request.get("index"):
        if data["version"] != request["expected"] + 1 or data["account"] != account:
            sys.exit("账号版本不匹配")
        store(data, previous)
    with tempfile.NamedTemporaryFile(
        "w", dir=folder, encoding="utf-8", delete=False
    ) as tmp:
        try:
            json.dump(data, tmp, ensure_ascii=False, separators=(",", ":"))
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, file)
        finally:
            pathlib.Path(tmp.name).unlink(missing_ok=True)
    os.fsync(lock)
    if request.get("index") and drop_mirrors:
        with index() as db:
            for table in ("mirror", "chats"):
                column = "chat" if table == "mirror" else "id"
                extra = "" if table == "mirror" else " AND body IS NOT NULL"
                db.executemany(
                    f"DELETE FROM {table} WHERE {column}=?{extra}",
                    ((v,) for v in drop_mirrors),
                )
            db.executemany(
                "INSERT OR REPLACE INTO removed_chats(id,native) VALUES(?,?)",
                ((v, v == request.get("purged")) for v in drop_mirrors),
            )
    print('{"ok":true}')
else:
    if folder.is_dir():
        lock = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        fcntl.flock(lock, fcntl.LOCK_SH)
    current = read()
    if (
        current
        and request.get("known") == current["version"]
        and current["account"] == request["account"]
        and current.get("linkKey") is not None
        and current["linkKey"] == request.get("linkKey")
        and any(
            d["id"] == request["device"] and d.get("route") == request["route"]
            for d in current["devices"]
        )
    ):
        print('{"unchanged":true}')
        sys.exit(0)
    removed = []
    delta = False
    if current and current.get("indexed"):
        if not request.get("index"):
            sys.exit("请更新 PaneTide 以读取聊天索引")
        known = request.get("known")
        delta = (
            isinstance(known, int)
            and current["floor"] <= known < current["version"]
            and current.get("linkKey") is not None
            and current["linkKey"] == request.get("linkKey")
            and any(
                d["id"] == request.get("device")
                and d.get("route") == request.get("route")
                for d in current["devices"]
            )
        )
        with index() as db:
            # In both full and delta reads choose only the most recent committed row.
            rows = db.execute(
                "SELECT id,body,max(rev) FROM chats WHERE rev>? AND rev<=? GROUP BY id",
                (known if delta else -1, current["version"]),
            )
            for key, body, _ in rows:
                if body is not None:
                    current["chats"].append(json.loads(body))
                elif delta:
                    removed.append(key)

    def respond(text):
        if request.get("compressed") and len(text) > 65536:
            import base64
            import zlib

            print("z:" + base64.b64encode(zlib.compress(text.encode(), 1)).decode())
        else:
            print(text)

    extra = {}
    if request.get("discover") and launcher:
        # The active program can live in a separate runtime. Include the host's
        # cached windows in the existing login request, never in the user index.
        host = publications(PT_AGENTS)  # noqa: F821 - included during login
        profile = current or {}
        disabled = set(profile.get("disabled", []))
        programs = [
            key[5:].split(":", 1)
            for key, uid in profile.get("instances", {}).items()
            if key.startswith("host/") and ":" in key and uid not in disabled
        ]
        programs.extend((p["kind"], p["path"]) for p in host)
        extra = {
            "hostAgents": host,
            "hostQuotas": quota_snapshots(programs, host),  # noqa: F821
        }
    respond(
        json.dumps(
            {
                "hostHome": str(home),
                **({"hostSystem": host_system()} if request.get("discover") else {}),
                **extra,
                "launcher": launcher,
                "launcherMissing": bool(
                    request.get("discover")
                    and launcher
                    and not (adapter.is_file() and os.access(adapter, os.X_OK))
                ),
                "workspace": pwd.getpwuid(os.getuid()).pw_name,
                "profile": current,
                "delta": delta,
                "removed": removed,
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )
    )
