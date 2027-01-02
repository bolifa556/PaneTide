"""Disposable Codex HOME + real bundled server commands. Never contacts a user host."""

import base64
import json
import os
import select
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

from codex_loopback import loopback
from structured_session import make_runtime


def encode(value):
    return base64.b64encode(json.dumps(value).encode())


def event(child, kind):
    while select.select([child.stdout], [], [], 12)[0]:
        line = child.stdout.readline()
        assert line, (child.poll(), child.stderr.read(320))
        data = json.loads(line)
        if data.get("type") == kind:
            return data
    raise AssertionError(kind)


root = Path(__file__).resolve().parents[1]
exe = shutil.which("codex")
assert exe
with loopback() as (work, home, sock, env):
    env["PATH"] = os.environ["PATH"]
    (home / "auth.json").write_text('{"OPENAI_API_KEY":"test-placeholder"}')
    script = make_runtime(root, work)
    bundle = work / "starter.gz"
    subprocess.run(["node", "scripts/pack-session.mjs", bundle], cwd=root, check=True)
    packed = base64.b64encode(bundle.read_bytes())

    def daemon(what):
        return subprocess.run(
            [exe, "app-server", "daemon", what],
            cwd=work,
            env=env,
            capture_output=True,
            timeout=15,
        )

    def launch(data):
        return subprocess.Popen(
            [sys.executable, script, encode(data), packed],
            cwd=work,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )

    def removed(data):
        with launch(data) as proc:
            out, err = proc.communicate(timeout=20)
            return proc.returncode, out.strip(), err.strip().decode()

    assert b'"running"' not in daemon("version").stdout
    try:
        for native in (False, True):
            key = uuid.uuid4()
            owner = str(uuid.uuid4())
            args = dict(
                id=str(key),
                owner=owner,
                structured=True,
                codex=exe,
                cwd=str(work),
                fresh=True,
                stop=False,
                takeover=False,
                context="delete fixture",
            )
            mapping = work / ".panetide" / "threads" / str(key)
            lease = work / ".panetide" / "locks" / ("live-" + key.hex)
            with launch(args) as live:
                try:
                    thread = event(live, "ready")["thread"]
                    event(live, "loaded")
                    live.stdin.write(
                        b'{"op":"send","text":"disposable","requestId":"a"}\n'
                    )
                    assert event(live, "done")["status"] == "completed"
                    req = dict(
                        owner=owner,
                        id=str(key),
                        agent="codex",
                        codex=exe,
                        thread=thread,
                        stop=True,
                        delete=True,
                        native=native,
                        takeover=False,
                    )
                    assert mapping.exists() and lease.exists()
                    if native:
                        # The exact SSH runtime, with a private daemon. Never
                        # provide a thread path or issue a provider request.
                        with subprocess.Popen(
                            [sys.executable, script, "search", packed],
                            cwd=work,
                            env=env,
                            stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            bufsize=0,
                        ) as reader:
                            reader.stdin.write(
                                json.dumps(
                                    {
                                        "codex": exe,
                                        "ids": [[str(key), thread]],
                                        "query": "disposable",
                                    }
                                ).encode()
                                + b"\n"
                            )
                            assert reader.wait(12) == 0, reader.stderr.read(512)
                            lines = reader.stdout.read().splitlines()
                            assert lines[0].startswith(b"PT_PROGRESS "), lines
                            found = json.loads(lines[-1])[str(key)]
                            assert (
                                found[0]["user"] and found[0]["turn"] and found[0]["id"]
                            ), found
                            print(
                                "PASS native search stream and verified user message location"
                            )
                        live.stdin.write(
                            b'{"op":"side","fresh":true,"text":"temporary side","requestId":"s"}\n'
                        )
                        side = event(live, "selected")["id"]
                        assert event(live, "done")["side"]
                        live.stdin.write(
                            json.dumps(
                                {"op": "side", "action": "release", "id": side}
                            ).encode()
                            + b"\n"
                        )
                        live.stdin.write(b'{"op":"sides"}\n')
                        assert any(
                            r["id"] == side for r in event(live, "sides")["rows"]
                        )
                        child = {
                            "id": str(key),
                            "codex": exe,
                            "thread": thread,
                            "companion": side,
                        }
                        assert removed(dict(child, companion=thread))[0] != 0
                        assert removed(dict(child, thread=str(uuid.uuid4())))[0] != 0
                        assert list(home.rglob(f"rollout-*{side}.jsonl"))
                        for _ in range(2):
                            result = removed(child)
                            assert result[:2] == (0, b"companion-deleted"), result
                        assert not list(home.rglob(f"rollout-*{side}.jsonl"))
                        assert mapping.exists() and lease.exists()
                        live.stdin.write(
                            b'{"op":"send","text":"still here","requestId":"b"}\n'
                        )
                        assert event(live, "done")["status"] == "completed"
                        print(
                            "PASS companion-only removal, wrong target rejected, retry idempotent, original writer remains active",
                            flush=True,
                        )
                    foreign = removed(dict(req, owner=str(uuid.uuid4())))
                    print("Another owner:", foreign, flush=True)
                    assert foreign[0] and mapping.exists()
                    assert mapping.is_file() and lease.exists()
                    assert "其他" in foreign[2] or "另一" in foreign[2], foreign
                    with launch(dict(req, checkRemoval=True, delete=False)) as probe:
                        time.sleep(0.12)
                        live.stdin.close()
                        out, err = probe.communicate(timeout=16)
                        assert (
                            probe.returncode == 0
                            and out.strip() == b"ready"
                            and mapping.exists()
                        ), (out, err)
                    with launch(req) as delete:
                        out, err = delete.communicate(timeout=16)
                        assert delete.returncode == 0 and out.strip() == b"deleted", (
                            delete.returncode,
                            out,
                            err,
                        )
                    assert not mapping.exists() and not lease.exists()
                    if native:
                        missing = removed(
                            dict(req, checkRemoval=True, delete=False, thread=None)
                        )
                        assert missing[0] != 0 and "映射" in missing[2], missing
                    check = subprocess.run(
                        [exe, "app-server", "daemon", "version"],
                        cwd=work,
                        env=env,
                        capture_output=True,
                        check=True,
                    )
                    path = json.loads(check.stdout)["socketPath"]
                    inquiry = subprocess.run(
                        ["node", root / "src-tauri/src/session.cjs"],
                        cwd=work,
                        env=env,
                        input=json.dumps(dict(socket=path, observe=[thread])).encode()
                        + b"\n",
                        capture_output=True,
                        timeout=13,
                    )
                    assert inquiry.returncode == 0 and (
                        thread in json.loads(inquiry.stdout)
                    ) == (not native)
                    records = list(home.rglob(f"rollout-*{thread}.jsonl"))
                    assert bool(records) == (not native), records
                    print(
                        "PASS release +",
                        "delete native" if native else "keep native",
                        "confirmed by Codex and source file",
                        flush=True,
                    )
                finally:
                    live.stdin.close()
                    live.wait(5)
    finally:
        daemon("stop")
