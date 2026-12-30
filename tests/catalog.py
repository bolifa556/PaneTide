"""No SSH or real credentials. Exercise two clients sharing a single mock Codex home."""

import concurrent.futures
import json
import os
import runpy
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

code = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src-tauri/src/catalog.py")
)
read, shared = code["catalog_snapshot"], code["shared_catalog"]
calls = []
choice = {
    "id": "visible",
    "name": "Visible",
    "description": "Fixture",
    "efforts": ["low", "medium"],
    "defaultEffort": "low",
    "speeds": [{"id": "priority", "name": "Fast"}],
    "images": True,
}


def fetch():
    calls.append(1)
    time.sleep(0.04)
    return {"models": [choice]}


with (
    tempfile.TemporaryDirectory() as temp,
    patch.dict(os.environ, {"HOME": temp}, clear=True),
):
    base = Path(temp)
    root = base / ".codex"
    root.mkdir()
    app = base / "codex"
    app.write_text("v1")
    auth = root / "auth.json"
    auth.write_text("not-to-be-cached")
    source = root / "models_cache.json"
    record = {
        "fetched_at": 1,
        "etag": "a",
        "identity": "tenant-one",
        "client_version": "v1",
        "models": [{"id": "hidden", "instructions": "internal fixture" * 500}],
    }

    def change(**fields):
        record.update(fields)
        source.write_text(json.dumps(record))

    change()
    first = read(app)
    assert not first.get("models")
    with concurrent.futures.ThreadPoolExecutor(max_workers=9) as pool:
        replies = list(pool.map(lambda _: shared(app, fetch), range(9)))
    assert all(r["models"] == [choice] for r in replies)
    assert len(calls) == 1, "more than one cold read"
    (path,) = (base / ".panetide/cache").glob("models-*.json")
    original = path.read_bytes()
    assert path.stat().st_mode & 0o077 == 0
    assert all(
        word not in original
        for word in (b"not-to-be-cached", b"internal fixture", b"tenant-one", b"hidden")
    )
    change(fetched_at=2)
    assert read(app, first["revision"]) is None
    assert shared(app, fetch)["models"] == [choice] and len(calls) == 1
    change(etag="b")
    updated = read(app, first["revision"])
    assert updated["scope"] == first["scope"] and "models" not in updated
    assert shared(app, dict) == {} and path.read_bytes() == original
    assert shared(app, lambda: {"models": [{**choice, "private": "invalid"}]}) == {}
    assert shared(app, fetch)["models"] == [choice] and len(calls) == 2
    change(identity="tenant-two")
    assert read(app)["scope"] != first["scope"] and "models" not in read(app)
    assert shared(app, fetch)["models"] == [choice]
    change(client_version="v2")
    assert "models" not in read(app)
    shared(app, fetch)
    app.write_text("v3-update")
    assert "models" not in read(app)
    shared(app, fetch)
    auth.write_text("other-not-to-be-cached")
    assert "models" not in read(app)

    def race():
        change(identity="tenant-three")
        return {"models": [choice]}

    assert shared(app, race) == {} and "models" not in read(app)
    change(etag=None)
    shared(app, fetch)
    latest = read(app)
    change(fetched_at=3)
    assert read(app, latest["revision"]) is None
    change(models=[{"id": "changed"}])
    assert "models" not in read(app)
    shared(app, fetch)
    path.write_text("broken")
    assert not read(app).get("models")
    assert shared(app, fetch)["models"] == [choice]
    with patch.dict(os.environ, {"CODEX_HOME": str(base / "server-b")}):
        assert not read(app).get("models")
        shared(app, fetch)
        assert not read(app).get("models")
    assert read(app)["models"] == [choice]
print(
    "9 concurrent requests -> 1 native fetch, stable TTL, tenant isolation, revisions and recovery passed"
)

with (
    tempfile.TemporaryDirectory() as temp,
    patch.dict(os.environ, {"HOME": temp}, clear=True),
):
    root = Path(temp) / ".codex"
    root.mkdir()
    catalog = root / "models_cache.json"
    app = root / "unused"
    app.touch()
    preview = code["draft_models"]
    assert preview(app) == []

    def item(name, visibility="list"):
        return dict(
            slug=name,
            display_name="Test " + name,
            visibility=visibility,
            input_modalities=["text"],
            supported_reasoning_levels=[{"effort": "low"}, {"effort": "medium"}],
            default_reasoning_level="low",
            service_tiers=[{"name": "Fast", "id": "priority"}],
            instructions="do-not-transfer",
            description="private detail",
        )

    catalog.write_text(
        json.dumps({"models": [item("z"), item("hidden", "hide"), item("a")]})
    )
    menu = preview(app)
    assert [r["id"] for r in menu] == ["z", "a"]
    assert "do-not-transfer" not in str(menu) and "private detail" not in str(menu)
    assert menu[0]["efforts"] == ["low", "medium"] and menu[0]["images"] is False
    assert menu[0]["speeds"] == [{"id": "priority", "name": "Fast"}]
    config = root / "config.toml"
    config.write_text('model_provider = "local"')
    assert preview(app) == []
    extra = root / "mine.json"
    extra.write_text(json.dumps({"models": [item("fromFile")]}))
    config.write_text('model_catalog_json = "mine.json"')
    assert [r["id"] for r in preview(app)] == ["fromFile"]
    config.write_text(
        'profile = "work"\n[profiles.work]\nmodel_catalog_json = "mine.json"'
    )
    import sys

    if sys.version_info >= (3, 11):
        assert [r["id"] for r in preview(app)] == ["fromFile"]
    else:
        assert not preview(app)
    extra.write_text("broken")
    assert preview(app) == []
    assert not (Path(temp) / ".panetide").exists()
print(
    "PASS ordered public draft entries only, explicit catalog, custom provider, no cache writes"
)
