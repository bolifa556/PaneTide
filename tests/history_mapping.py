"""Only explicit links may associate a native thread with a PaneTide chat."""

import base64
import sqlite3
import zlib
import json
import os
import runpy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

scope = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src-tauri/src/server_scope.py")
)
snapshot = scope["sync_snapshot"]
with (
    TemporaryDirectory() as tmp,
    patch.dict(os.environ, HOME=tmp, CODEX_HOME=tmp + "/.codex", clear=True),
):
    home = Path(tmp)
    native = home / ".codex"
    native.mkdir()
    a, b, x, y = [str(uuid4()) for _ in range(4)]
    db = sqlite3.connect(native / "state_1.sqlite")
    db.execute("PRAGMA journal_mode=WAL")
    db.execute(
        "CREATE TABLE threads(id TEXT PRIMARY KEY, name, title, archived, project_id)"
    )
    db.executemany("INSERT INTO threads VALUES(?,?,NULL,0,NULL)", [(x, "A"), (y, "B")])
    db.commit()
    req = {"known": {a: None}, "projects": {}}
    before = snapshot(req)
    assert not before["found"]
    directory = home / ".panetide/threads"
    directory.mkdir(parents=True)
    for chat, thread in [(a, x), (b, y)]:
        (directory / chat).write_text(json.dumps({"thread": thread}))
    assert snapshot({"probe": before["stamp"]})["retry"]
    loaded = snapshot(req)
    assert list(loaded["found"]) == [a] and loaded["found"][a]["name"] == "A"
    probe = {"probe": loaded["stamp"]}
    assert snapshot(probe) == {"stamp": loaded["stamp"], "found": {}}
    db.execute("UPDATE threads SET archived=1 WHERE id=?", (x,))
    db.commit()
    assert snapshot(probe)["retry"] and snapshot(req)["found"][a]["archived"]
    assert snapshot({"known": {b: y}, "projects": {}})["found"][b]["name"] == "B"
    data = {str(uuid4()): "测" * 128 for _ in range(10000)}
    encoded = scope["encode_snapshot"](data)
    assert encoded.startswith("z:") and len(encoded) < 4194304
    assert json.loads(zlib.decompress(base64.b64decode(encoded[2:]))) == data
    (directory / a).unlink()
    (directory / a).symlink_to(directory / b)
    try:
        snapshot(req)
        raise AssertionError("followed a symlink")
    except ValueError:
        pass
    db.close()
    print("Verified mapping-only resolution, title filtering and symlink rejection")
