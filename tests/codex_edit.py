"""Native edit against two isolated Codex clients and a loopback model."""

import json
import select
import shutil
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path

from codex_loopback import hold, loopback, seen


@contextmanager
def process(cmd):
    with subprocess.Popen(
        cmd,
        cwd=root,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
    ) as p:
        try:
            yield p
        finally:
            p.stdin.close()
            if p.poll() is None:
                p.terminate()
            p.wait(10)


def send(p, v):
    p.stdin.write(json.dumps(v).encode() + b"\n")


def read(p, check):
    until = time.monotonic() + 12
    while time.monotonic() < until and select.select([p.stdout], [], [], 12)[0]:
        line = p.stdout.readline()
        assert line, ("EOF", p.poll())
        event = json.loads(line)
        if check(event):
            return event
    raise AssertionError("No event")


def rpc(method, **params):
    send(other, dict(id=1, method=method, params=params))
    return read(other, lambda e: e.get("id") == 1)


exe = shutil.which("codex")
helper = Path(__file__).resolve().parents[1] / "src-tauri/src/session.cjs"
with (
    loopback() as (root, home, sock, env),
    process([exe, "app-server", "--listen", "unix://" + str(sock)]) as server,
    process([exe, "app-server", "--listen", "stdio://"]) as other,
):
    rpc(
        "initialize",
        clientInfo=dict(name="writer_fixture", version="1"),
        capabilities=dict(experimentalApi=True),
    )
    send(other, dict(method="initialized"))
    for _ in range(100):
        if sock.exists():
            break
        time.sleep(0.04)
    node = [shutil.which("node"), helper]
    request = dict(structured=True, socket=str(sock), cwd=str(root))
    with process(node) as app:
        send(app, request)
        tid = read(app, lambda e: e.get("type") == "ready")["thread"]
        loaded = read(app, lambda e: e.get("type") == "loaded")
        assert loaded["capabilities"].get("edit"), loaded

        def until(event):
            row = read(app, lambda e: e.get("type") in (event, "notice"))
            assert row["type"] == event, row
            return row

        def post(text, **extra):
            send(
                app,
                dict(op="send", requestId=text or "picture-only", text=text, **extra),
            )
            prompt = read(app, lambda e: e.get("kind") == "userMessage")
            assert prompt.get("editable") and prompt.get("sentAt"), prompt
            end = until("done")
            assert end["status"] == "completed", end
            return prompt

        first = post("first")
        original = post("old prompt")
        tail = post("discarded")

        def edit(row, head, text="replacement", confirmed=True, **extra):
            send(
                app,
                dict(
                    op="edit",
                    requestId="revise",
                    text=text,
                    beforeTurnId=row["turnId"],
                    itemId=row["id"],
                    expectedHead=head["turnId"],
                    confirmed=confirmed,
                    **extra,
                ),
            )

        def turns(which=tid):
            return rpc(
                "thread/turns/list",
                threadId=which,
                sortDirection="desc",
                limit=20,
                itemsView="full",
            )["result"]["data"]

        with process(node) as branch:
            send(
                branch,
                dict(
                    **request,
                    fork=dict(threadId=tid, lastTurnId="before:" + original["turnId"]),
                ),
            )
            child = read(branch, lambda e: e.get("type") == "ready")["thread"]
            assert child != tid
            read(branch, lambda e: e.get("type") == "loaded")
            assert [t["id"] for t in turns(child)] == [first["turnId"]]
            assert len(turns()) == 3
            print("PASS exclusive page-edge branch, no selected or later message")
        edit(original, first)
        until("notice")
        assert len(turns()) == 3
        edit(original, tail, confirmed=False)
        until("notice")
        assert len(turns()) == 3
        edit(original, tail)
        until("reverted")
        done = until("done")
        assert done["status"] == "completed", done
        rows = turns()
        assert len(rows) == 2 and rows[1]["id"] == first["turnId"]
        assert rows[0]["items"][0]["content"][0]["text"] == "replacement"
        assert b"discarded" not in seen[-1] and b"old prompt" not in seen[-1]
        print("PASS native thread identity, stale head, confirmation and replacement")
        image = root / "sample.png"
        import base64

        image.write_bytes(
            base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1UAAAAASUVORK5CYII="
            )
        )
        picture = post("", files=[dict(image=True, path=str(image))])
        edit(picture, picture, "describe picture", False)
        until("reverted")
        until("done")
        assert any(
            i["type"] in ("localImage", "image")
            for i in turns()[0]["items"][0]["content"]
        )
        print("PASS picture-only prompt can be edited")
        original = post("image sample", files=[dict(image=True, path=str(image))])
        edit(original, original, "edited image", False)
        until("reverted")
        until("done")
        assert any(
            i["type"] in ("localImage", "image")
            for i in turns()[0]["items"][0]["content"]
        )
        print("PASS original picture retained")
        edit(first, {"turnId": turns()[0]["id"]}, "from scratch")
        until("reverted")
        until("done")
        assert len(turns()) == 1
        for _ in range(80):
            t = rpc("thread/read", threadId=tid, includeTurns=False)["result"]["thread"]
            if t.get("name") == "from scratch":
                break
            time.sleep(0.03)
        assert t.get("name") == "from scratch", t.get("name")
        assert "result" in rpc("thread/name/set", threadId=tid, name="Hand labelled")
        print("PASS first question replacement and automatic title")

        pic = dict(image=True, path=str(image))
        missing = dict(image=False, path=str(root / "missing.txt"))
        last = turns()[0]
        prompt = dict(turnId=last["id"], id=last["items"][0]["id"])
        edit(prompt, prompt, "should not lose history", False, files=[missing])
        assert "附件" in until("notice")["message"]
        assert turns()[0]["id"] == last["id"]
        edit(prompt, prompt, "add a new picture", False, files=[pic])
        until("reverted")
        until("done")
        last = turns()[0]
        assert any(
            i["type"] in ("localImage", "image") for i in last["items"][0]["content"]
        )
        prompt = dict(turnId=last["id"], id=last["items"][0]["id"])
        edit(prompt, prompt, "drop the picture", False, dropImages=True)
        until("reverted")
        until("done")
        before_side = turns()[0]
        assert all(i["type"] == "text" for i in before_side["items"][0]["content"])
        assert (
            rpc("thread/read", threadId=tid, includeTurns=False)["result"]["thread"][
                "name"
            ]
            == "Hand labelled"
        )
        print(
            "PASS missing upload blocked before revert, new and removed picture and manual title retained"
        )
        send(
            app,
            dict(
                op="side",
                fresh=True,
                tab="draft:one",
                text="side first",
                requestId="side1",
            ),
        )
        side = until("selected")["id"]
        cap = until("loaded")
        assert cap["target"] == side and cap["capabilities"].get("edit"), cap
        question = read(
            app,
            lambda e: (
                e.get("kind") == "userMessage"
                and e.get("target") == side
                and "side first" in e.get("text", "")
            ),
        )
        assert until("done")["target"] == side
        edit(question, question, "side after editing", False, side=True, target=side)
        assert until("reverted")["target"] == side
        assert until("done")["target"] == side
        assert turns()[0]["id"] == before_side["id"]
        assert turns(side)[0]["items"][0]["content"][0]["text"] == "side after editing"
        print("PASS native side edit leaves the main thread intact")

        hold.clear()
        try:
            send(app, dict(op="send", requestId="guide-me", text="need steering"))
            guided = read(
                app,
                lambda e: (
                    e.get("kind") == "userMessage" and e.get("text") == "need steering"
                ),
            )
            send(
                app,
                dict(
                    op="send",
                    steer=True,
                    expectedTurnId=guided["turnId"],
                    requestId="guide",
                    text="PT-STEER-TO-DISCARD-89271",
                ),
            )
            ack = read(
                app,
                lambda e: (
                    e.get("requestId") == "guide"
                    and e.get("type") in ("accepted", "notice")
                ),
            )
            assert ack["type"] == "accepted", ack
        finally:
            hold.set()
        until("done")
        tail = turns()[0]
        assert len([i for i in tail["items"] if i["type"] == "userMessage"]) == 2
        edit(guided, guided, "discard steer", False)
        until("notice")
        assert turns()[0]["id"] == tail["id"]
        edit(guided, guided, "confirmed steer", True)
        until("reverted")
        until("done")
        assert (
            b"confirmed steer" in seen[-1]
            and b"PT-STEER-TO-DISCARD-89271" not in seen[-1]
        )
        print("PASS same-turn steering requires explicit confirmation")
        hold.clear()
        try:
            send(app, dict(op="send", requestId="busy", text="wait"))
            pending = until("working")
            send(app, dict(op="stop", expectedTurnId="stale"))
            until("notice")
            send(app, dict(op="stop", expectedTurnId=pending["turnId"]))
            done = until("done")
            assert (
                done["turnId"] == pending["turnId"] and done["status"] == "interrupted"
            ), done
        finally:
            hold.set()
        print("PASS stale interrupt rejected and live turn interrupted")
        send(app, dict(op="continue", expectedTurnId=done["turnId"]))
        resumed = until("working")
        assert resumed["turnId"] != done["turnId"]
        assert until("done")["status"] == "completed"
        assert not [x for x in turns()[0]["items"] if x["type"] == "userMessage"]
        print("PASS native empty continuation after interruption, no user bubble")
