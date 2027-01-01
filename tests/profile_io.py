"""Verify compact owner index and authenticated unchanged response."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

helper = Path(__file__).resolve().parents[1] / "src-tauri/src/profile_io.py"
with tempfile.TemporaryDirectory() as home:

    def run(**args):
        return json.loads(
            subprocess.check_output(
                [sys.executable, helper],
                input=json.dumps(dict(account="test", launcher="", **args)).encode(),
                env={**os.environ, "HOME": home},
            )
        )

    data = dict(
        account="test",
        linkKey="fixture",
        version=1,
        devices=[dict(id="device", route="current")],
        chats=[dict(cwd="/test", archived=False, pinned=True, projectId=None)],
    )
    assert run(write=data, expected=1) == {"conflict": True}
    assert run()["profile"] is None
    assert not (Path(home) / ".panetide").exists()
    assert run(write=data, expected=0)["ok"]
    assert run(write=data, expected=0)["conflict"]
    assert run()["profile"]["chats"] == [dict(cwd="/test", pinned=True)]
    query = dict(known=1, linkKey="fixture", device="device", route="current")
    assert run(**query) == {"unchanged": True}
    for key in query:
        assert "profile" in run(**{**query, key: "changed"})
    root = Path(home) / ".panetide"
    before = (root / "users/test/profile.json").read_bytes()
    (root / "users").rename(root / "profiles")
    assert run()["profile"]["account"] == "test"
    assert run(write=data, expected=0)["conflict"]
    assert (root / "profiles/test/profile.json").exists()
    assert run(migrate=True)["ok"]
    assert not (root / "profiles/test").exists()
    assert (root / "users/test/profile.json").read_bytes() == before
    assert run(migrate=True)["ok"]
    (root / "profiles/test").mkdir()
    try:
        run(migrate=True)
    except subprocess.CalledProcessError:
        pass
    else:
        raise AssertionError("duplicate account roots must fail closed")
    assert (root / "users/test/profile.json").read_bytes() == before

# Two accounts, one Unix home, two instances, concurrent writers and a stale peer.
with tempfile.TemporaryDirectory() as home:

    def call(account, **args):
        return json.loads(
            subprocess.check_output(
                [sys.executable, helper],
                input=json.dumps(
                    dict(account=account, launcher="", index=True, **args)
                ).encode(),
                env={**os.environ, "HOME": home},
            )
        )

    def save(account, rev, rows, patch=False, removed=(), purged=None):
        return call(
            account,
            expected=rev,
            patch=patch,
            removed=removed,
            purged=purged,
            write=dict(
                account=account,
                version=rev + 1,
                linkKey="secret" + account,
                devices=[dict(id="pc", route="r")],
                chats=rows,
            ),
        )

    def entry(i, title):
        return dict(id=str(i), instance=i % 2, name=title, cwd="/tmp")

    def delta(version):
        return call("A", known=version, linkKey="secretA", device="pc", route="r")

    assert save("A", 0, [entry(i, "alpha") for i in range(10000)])["ok"]
    assert save("B", 0, [entry(1, "beta")])["ok"]
    assert save("A", 1, [entry(1, "change")], True, ["2"])["ok"]
    assert delta(1)["profile"]["chats"] == [entry(1, "change")]
    assert delta(1)["removed"] == ["2"]
    assert delta(2) == dict(unchanged=True)
    assert call("B")["profile"]["chats"] == [entry(1, "beta")]
    assert len(call("A")["profile"]["chats"]) == 9999
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(4) as pool:
        results = list(
            pool.map(lambda i: save("A", 2, [entry(i, "race")], True), range(10, 14))
        )
    assert results.count(dict(ok=True)) == 1
    assert results.count(dict(conflict=True)) == 3
    assert len(delta(2)["profile"]["chats"]) == 1
    files = list((Path(home) / ".panetide/users/A").iterdir())
    assert {p.name for p in files} == {"profile.json", "index.db"}
    print(
        "10k index",
        sum(p.stat().st_size for p in files),
        "bytes, delta",
        len(json.dumps(delta(2))),
        "bytes",
    )

    assert save("Mirror", 0, [dict(id="one", structured=True)])["ok"]

    def journal(payload, **options):
        return call(
            "Mirror",
            **{
                **dict(
                    journal=payload,
                    chat="one",
                    device="pc",
                    route="r",
                    linkKey="secretMirror",
                ),
                **options,
            },
        )

    assert journal(dict(inspect=True))["current"]
    assert journal(dict(expected=None, v="1", head="abc", put={"one": "hello"}))["ok"]
    assert journal(dict(inspect=True)) == dict(v="1", head="abc")
    assert journal(dict(expected="1", get=["one"]))["data"] == ["hello"]
    assert journal(dict(expected="stale", put={"one": "stale"}))["conflict"]
    for wrong in [dict(linkKey="secretA"), dict(chat="other"), dict(route="old")]:
        try:
            journal(dict(inspect=True), **wrong)
        except subprocess.CalledProcessError:
            continue
        raise AssertionError("must reject a different identity")
    assert save("Mirror", 1, [], patch=True, removed=["one"])["ok"]
    import sqlite3

    with sqlite3.connect(Path(home) / ".panetide/users/Mirror/index.db") as db:
        assert not db.execute("SELECT 1 FROM mirror").fetchone()
        assert not db.execute(
            "SELECT 1 FROM chats WHERE id='one' AND body IS NOT NULL"
        ).fetchone()
    assert call(
        "Mirror",
        removedChats=["one", "unknown"],
        device="pc",
        route="r",
        linkKey="secretMirror",
    ) == ["one"]

    def confirmed(account):
        return call(
            account,
            removedChats=["one"],
            nativeOnly=True,
            device="pc",
            route="r",
            linkKey="secret" + account,
        )

    assert confirmed("Mirror") == {"purged": []}
    assert save("Purge", 0, [dict(id="one", structured=True)])["ok"]
    assert save("Purge", 1, [], patch=True, removed=["one"], purged="one")["ok"]
    assert confirmed("Purge") == {"purged": ["one"]}
