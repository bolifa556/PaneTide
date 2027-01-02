"""Isolated native daemon fixture, called by identity.py with --structured."""

import base64
import json
import os
import select
import socket
import subprocess
import sys
import uuid


def make_runtime(root, temp):
    modules = (
        "catalog",
        "history",
        "server_scope",
        "link_project",
        "prepare",
        "search_dialogue",
        "observe",
        "agent_session",
        "conversation",
        "acp_workspace",
        "acp_history",
        "acp",
        "cleanup",
        "attach",
    )
    script = temp / "runtime.py"
    script.write_text(
        "PT_AGENTS = "
        + ((root / "src-tauri/src") / "agent-registry.json").read_text()
        + "\n"
        + "\n".join((root / "src-tauri/src" / (m + ".py")).read_text() for m in modules)
    )
    return script


def exercise(root, temp, work, exe, bundle):
    script = make_runtime(root, temp)
    chat, route = str(uuid.uuid4()), uuid.uuid4()
    args = dict(
        id=chat,
        owner=str(route),
        structured=True,
        codex=exe,
        cwd=str(work),
        fresh=True,
        stop=False,
        takeover=False,
        context="test environment",
    )

    def start():
        return subprocess.Popen(
            [
                sys.executable,
                script,
                base64.b64encode(json.dumps(args).encode()),
                base64.b64encode(bundle.read_bytes()),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
        )

    env = dict(os.environ, PANETIDE_ROUTE=str(route), PANETIDE_CHAT=chat)
    cli = [temp / ".panetide/bin/pt", "list"]
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(temp / ".panetide" / ("d-" + route.hex + ".sock")))
        server.listen()
        server.settimeout(4)
        child = None
        for attempt in range(2):
            proc = start()

            def until(kind, proc=proc):
                seen = []
                while select.select([proc.stdout], [], [], 15)[0]:
                    line = proc.stdout.readline()
                    assert line, proc.poll()
                    obj = json.loads(line)
                    seen.append(obj)
                    assert obj.get("type") not in ("sideError", "notice"), obj
                    if obj.get("type") == kind:
                        return seen
                raise AssertionError((kind, seen))

            def preview(events, proc=proc):
                refs = {}
                for e in events:
                    if e.get("kind") not in ("userMessage", "imageView"):
                        continue
                    for pic in e.get("images", []):
                        if e["kind"] == "imageView" and e["id"] in refs:
                            assert refs[e["id"]]["id"] == pic["id"], (
                                "view_image changed its reference on completion"
                            )
                        refs[e["id"]] = pic
                assert len(refs) == 3, [(e.get("kind"), e.get("id")) for e in events]
                assert [ref["name"] for ref in list(refs.values())[1:]] == [
                    "view-1.png",
                    "view-2.png",
                ]
                for idx, ref in enumerate(refs.values()):
                    proc.stdin.write(
                        json.dumps(
                            dict(op="image", id=ref["id"], request="fixture")
                        ).encode()
                        + b"\n"
                    )
                    pkt = until("image")[-1]
                    assert pkt.get("mime") == "image/png" and pkt["done"], (
                        pkt.get("failed"),
                        pkt.get("mime"),
                    )
                    data = base64.b64decode(pkt["data"])
                    if idx:
                        assert data == (work / f"view-{idx}.png").read_bytes()
                    else:
                        assert data.startswith(b"\x89PNG")
                print(
                    "Verified native user image and two distinct view_image references"
                )

            try:
                ready = until("ready")[0]
                if not attempt:
                    thread = ready["thread"]
                assert ready["thread"] == thread
                loaded = until("loaded")
                with start() as duplicate:
                    assert duplicate.wait(4) == 72
                with subprocess.Popen(cli, env=env, stdout=subprocess.PIPE) as pt:
                    conn, _ = server.accept()
                    with conn:
                        assert json.loads(conn.recv(4096))["chatId"] == chat
                        conn.sendall(b'{"ok":true,"result":"test-station"}\n')
                    assert b"test-station" in pt.communicate(timeout=3)[0]
                if attempt:
                    assert "LOCAL_TEST_OK" in str(loaded), loaded
                    preview(loaded)
                    proc.stdin.write(b'{"op":"skills"}\n')
                    assert isinstance(until("commands")[-1]["commands"], list)
                    proc.stdin.write(
                        b'{"op":"goal","objective":"fixture","status":"paused"}\n'
                    )
                    assert until("goal")[-1]["objective"] == "fixture"
                    proc.stdin.write(b'{"op":"goal","action":"clear"}\n')
                    for _ in range(3):
                        if not until("goal")[-1].get("objective"):
                            break
                    else:
                        raise AssertionError("goal not cleared")
                    proc.stdin.write(b'{"op":"side"}\n')
                    result = until("loaded")
                    assert result[-1].get("side"), result
                    assert "side-only" in str(result), result
                    for op in ("rename", "archive", "unarchive"):
                        proc.stdin.write(
                            json.dumps(
                                dict(op="side", id=child, action=op, name="renamed")
                            ).encode()
                            + b"\n"
                        )
                        assert until("sideChanged")[-1]["action"] == op
                        until("sides")
                    proc.stdin.write(b'{"op":"side","fresh":true,"text":"second"}\n')
                    second = next(
                        x["id"] for x in until("loaded") if x["type"] == "selected"
                    )
                    assert second != child
                    until("done")
                    proc.stdin.write(
                        json.dumps(
                            dict(op="side", id=second, action="archive")
                        ).encode()
                        + b"\n"
                    )
                    until("sideChanged")
                    until("sides")

                    def steer(target):
                        scope = dict(side=bool(target), target=target)
                        proc.stdin.write(
                            json.dumps(
                                dict(op="send", text="working", **scope)
                            ).encode()
                            + b"\n"
                        )
                        active = until("working")[-1]["turnId"]
                        token = str(uuid.uuid4())
                        proc.stdin.write(
                            json.dumps(
                                dict(
                                    op="send",
                                    steer=True,
                                    requestId=token,
                                    expectedTurnId=active,
                                    text="more context",
                                    files=[
                                        dict(path=str(work / "test.png"), image=True)
                                    ],
                                    **scope,
                                )
                            ).encode()
                            + b"\n"
                        )
                        events = until("done")
                        assert any(
                            e.get("type") == "accepted"
                            and e.get("requestId") == token
                            and e.get("turnId") == active
                            for e in events
                        ), events
                        assert any(
                            e.get("kind") == "userMessage"
                            and e.get("images")
                            and "more context" in e.get("text", "")
                            for e in events
                        ), events
                        assert events[-1]["turnId"] == active
                        print(
                            "Verified real image steer",
                            "companion" if target else "main",
                        )

                    steer("")
                    proc.stdin.write(
                        json.dumps(dict(op="side", id=child)).encode() + b"\n"
                    )
                    until("loaded")
                    steer(child)
                    # The first companion and a second fresh tab share the
                    # daemon transport, never the input/approval target.
                    proc.stdin.write(
                        json.dumps(
                            dict(
                                op="send",
                                text="left-tab",
                                side=True,
                                target=child,
                                requestId="left",
                            )
                        ).encode()
                        + b"\n"
                    )
                    proc.stdin.write(
                        json.dumps(
                            dict(
                                op="side",
                                fresh=True,
                                tab="draft:2",
                                text="right-tab",
                                requestId="right",
                            )
                        ).encode()
                        + b"\n"
                    )
                    both = until("done") + until("done")
                    new = next(
                        e["id"]
                        for e in both
                        if e["type"] == "selected" and e["tab"] == "draft:2"
                    )
                    assert new != child
                    acks = {
                        e["requestId"]: e["target"]
                        for e in both
                        if e["type"] == "accepted"
                    }
                    assert acks == {"left": child, "right": new}, acks
                    assert {e["target"] for e in both if e["type"] == "done"} == {
                        child,
                        new,
                    }
                    proc.stdin.write(
                        json.dumps(dict(op="side", action="release", id=new)).encode()
                        + b"\n"
                    )
                    proc.stdin.write(json.dumps(dict(op="sides")).encode() + b"\n")
                    until("sides")
                    print("Two real companions: isolated send receipts, same daemon")
                else:
                    proc.stdin.write(
                        b'{"op":"shell","action":"start","cols":80,"rows":24}\n'
                    )
                    until("shellData")
                    proc.stdin.write(
                        json.dumps(
                            dict(
                                op="shell",
                                action="input",
                                text="echo PT_$((3+4)); exit\n",
                            )
                        ).encode()
                        + b"\n"
                    )
                    chunks = until("shellExit")
                    assert b"PT_7" in b"".join(
                        base64.b64decode(x["text"])
                        for x in chunks
                        if x["type"] == "shellData"
                    )
                    assert "read" in loaded[-1]["config"]["profiles"]
                    proc.stdin.write(b'{"op":"permission","access":"read"}\n')
                    assert until("permission")[-1]["access"] == "read"
                    png = work / "test.png"
                    png.write_bytes(
                        base64.b64decode(
                            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
                        )
                    )
                    for n, name in enumerate(("icon.png", "tray.png"), 1):
                        (work / f"view-{n}.png").write_bytes(
                            (root / "src-tauri/icons" / name).read_bytes()
                        )
                    proc.stdin.write(
                        json.dumps(
                            dict(
                                op="send",
                                text="local hello",
                                files=[dict(path=str(png), image=True)],
                            )
                        ).encode()
                        + b"\n"
                    )
                    events = until("done")
                    first_turn = events[-1]["turnId"]
                    assert "LOCAL_TEST_OK" in str(events), events
                    preview(events)
                    assert any(
                        event.get("used") == 26
                        and not event.get("side")
                        and event.get("size", 0) > 26
                        for event in events
                        if event["type"] == "usage"
                    ), [event for event in events if event["type"] == "usage"]
                    proc.stdin.write(b'{"op":"side","fresh":true,"text":"side-only"}\n')
                    side = until("loaded")
                    assert side[-1].get("side")
                    assert "local hello" not in str(side), [
                        (i.get("kind"), i.get("turnId")) for i in side
                    ]
                    child = next(x["id"] for x in side if x["type"] == "selected")
                    generation = json.loads(
                        (
                            temp / ".panetide/locks" / ("live-" + uuid.UUID(chat).hex)
                        ).read_text()
                    )["generation"]
                    child_env = dict(
                        env, CODEX_THREAD_ID=child, PANETIDE_GENERATION=generation
                    )
                    with subprocess.Popen(
                        cli, env=child_env, stdout=subprocess.PIPE
                    ) as pt:
                        conn, _ = server.accept()
                        with conn:
                            assert json.loads(conn.recv(4096))["chatId"] == chat
                            conn.sendall(b'{"ok":true,"result":"side-ok"}\n')
                        assert b"side-ok" in pt.communicate(timeout=3)[0]
                    child_env["CODEX_THREAD_ID"] = str(uuid.uuid4())
                    assert (
                        subprocess.run(
                            cli, env=child_env, capture_output=True, check=False
                        ).returncode
                        != 0
                    )
                    side = until("done")
                    assert side[-1].get("side") and "LOCAL_TEST_OK" in str(side)
                    assert any(
                        event.get("used") == 26 and event.get("side")
                        for event in side
                        if event["type"] == "usage"
                    ), [event for event in side if event["type"] == "usage"]
            finally:
                proc.stdin.close()
                proc.wait(5)
                proc.stdout.close()
            assert (
                subprocess.run(
                    cli, env=env, capture_output=True, check=False
                ).returncode
                != 0
            )
        args.update(id=str(uuid.uuid4()), branch={"source": chat, "turn": first_turn})
        branch = None
        for _ in range(2):
            proc = start()
            try:
                seen = []
                while select.select([proc.stdout], [], [], 15)[0]:
                    line = proc.stdout.readline()
                    assert line, proc.poll()
                    event = json.loads(line)
                    seen.append(event)
                    if event.get("type") == "loaded":
                        break
                assert seen[-1]["type"] == "loaded"
                fresh = seen[0]["thread"]
                assert fresh != thread and (not branch or fresh == branch)
                branch = fresh
                assert "local hello" in str(seen) and "more context" not in str(seen), (
                    seen
                )
            finally:
                proc.stdin.close()
                proc.wait(6)
                proc.stdout.close()
        print(
            "Verified independent native fork through first turn, no later additions, exact reopen"
        )
    import runpy

    link = runpy.run_path(str(root / "src-tauri/src/link_project.py"))["link"]

    def remove(target):
        return link(
            exe, target, {"action": "delete"}, base64.b64encode(bundle.read_bytes())
        )

    try:
        remove(thread)
    except RuntimeError as error:
        assert "独立分支" in str(error), error
    else:
        raise AssertionError("removed referenced source")
    for target in (branch, child):
        assert link(exe, target, {"action": "rename", "name": "独立保留"}) == target
    assert remove(branch) == branch
    assert remove(thread) == thread
    print(
        "Verified independent fork blocks permanent deletion before removing companions. Deleted after releasing the reference."
    )
    print(
        "Structured thread, pt without tmux, exclusive writer, revoke, send and replay passed"
    )
