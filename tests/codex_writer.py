"""Isolated writer handoff. Desktop's stdio transport vs PaneTide's Unix socket."""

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
        read(app, lambda e: e.get("type") == "loaded")
        send(app, dict(op="send", text="writer", requestId="a"))
        read(app, lambda e: e.get("type") == "done")
        assert "result" in rpc("thread/read", threadId=tid, includeTurns=False)
        conflict = rpc(
            "thread/resume",
            threadId=tid,
            excludeTurns=True,
            config={"thread_unload_delay_secs": 1},
        )
        assert "active writer" in conflict["error"]["message"]
        print(
            "PASS PaneTide owns writer, separate stdio process may read but cannot resume"
        )
        app.stdin.close()
        app.wait(5)
        started = time.monotonic()
        for i in range(40):
            res = rpc(
                "thread/resume",
                threadId=tid,
                excludeTurns=True,
                config={"thread_unload_delay_secs": 1},
            )
            if "result" in res:
                break
            time.sleep(0.1)
        print(
            "PASS stdio acquired writer after detach in %.2fs"
            % (time.monotonic() - started)
        )
        if "result" not in res:
            raise AssertionError()
    with process(node) as app:
        send(app, dict(**request, thread=tid))
        msgs = []

        def received(e):
            msgs.append(e)
            return e.get("type") == "loaded"

        conflict = read(app, received)
        assert conflict["locked"] and conflict["capabilities"]["fork"]
        assert any(m.get("text") == "writer" for m in msgs)
        last = next(m["turnId"] for m in msgs if m.get("kind") == "turnEnd")
        send(app, dict(op="send", text="must not be sent"))
        print("PASS reverse conflict, read-only replay with completed source turn")
        with process(node) as fork:
            send(fork, dict(**request, fork=dict(threadId=tid, lastTurnId=last)))
            result = read(fork, lambda e: True)
            assert result.get("thread") and result["thread"] != tid, result
            assert read(fork, received)["capabilities"]["steer"]
            print("PASS independent fork from locked parent")
    assert rpc("thread/unsubscribe", threadId=tid)["result"]["status"] == "unsubscribed"
    time.sleep(1.6)
    assert len(seen) == 1
    with process(node) as app:
        send(app, dict(**request, thread=tid))
        assert not read(app, received).get("locked")
        print("PASS original PaneTide writer restored without resubmission")
        hold.clear()
        send(app, dict(op="send", text="controlled task", requestId="next"))
        current = read(app, lambda e: e.get("type") == "working")["turnId"]
        app.stdin.close()
        app.wait(5)
    for expected in ["different-turn", current]:
        with process(node) as app:
            send(app, dict(**request, thread=tid))
            check = read(app, lambda e: e.get("type") != "ready")
            assert check["type"] == "recover", check
            send(app, dict(op="recover", turnId=expected))
            state = read(app, received)
            if expected != current:
                assert state.get("locked"), state
                print("PASS different turn cannot take over")
            else:
                assert state.get("busy") and state.get("turnId") == current, state
                hold.set()
                assert (
                    read(app, lambda e: e.get("type") == "done")["status"]
                    == "completed"
                )
                assert len(seen) == 2
                print("PASS rejoined live turn, one delivery")
