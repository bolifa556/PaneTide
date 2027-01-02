"""Opt-in test with a real CLI, compiled ACP adapter and loopback-only fake API."""

import base64
import gzip
import json
import os
import select
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from structured_session import make_runtime

requests = []
dsh = "--dsh" in sys.argv
managed = "--published" in sys.argv
branch_test = "--branch" in sys.argv
launches = 4 if branch_test else 2


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if "count_tokens" in self.path:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"input_tokens":9}')
            return
        if "/messages" not in self.path:
            self.send_error(404)
            return
        requests.append(body)
        msg = dict(
            id="msg_" + uuid.uuid4().hex,
            type="message",
            role="assistant",
            model="claude-sonnet-4-6",
            content=[],
            stop_reason=None,
            stop_sequence=None,
            usage=dict(input_tokens=9, output_tokens=1),
        )
        reply = "ATTEMPT_CLAUDE_OK"
        self.send_response(200)
        if json.loads(body).get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            packets = [
                dict(type="message_start", message=msg),
                dict(
                    type="content_block_start",
                    index=0,
                    content_block=dict(type="text", text=""),
                ),
                dict(
                    type="content_block_delta",
                    index=0,
                    delta=dict(type="text_delta", text=reply),
                ),
                dict(type="content_block_stop", index=0),
                dict(
                    type="message_delta",
                    delta=dict(stop_reason="end_turn", stop_sequence=None),
                    usage=dict(output_tokens=8),
                ),
                dict(type="message_stop"),
            ]
            for packet in packets:
                self.wfile.write(
                    (
                        "event: "
                        + packet["type"]
                        + "\ndata: "
                        + json.dumps(packet)
                        + "\n\n"
                    ).encode()
                )
                self.wfile.flush()
        else:
            msg.update(content=[dict(type="text", text=reply)], stop_reason="end_turn")
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(msg).encode())


root = Path(__file__).resolve().parents[1]
with (
    tempfile.TemporaryDirectory(dir="/tmp") as folder,
    ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server,
):
    home = Path(folder)
    (home / ".panetide/runtime").mkdir(parents=True)
    workspace = home / "workspace"
    workspace.mkdir()
    script = make_runtime(root, home)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = dict(
        HOME=folder,
        USER="fixture",
        LANG="en_US.UTF-8",
        PATH=os.environ["PATH"],
        TMPDIR=folder,
        ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
        ANTHROPIC_API_KEY="test-key-123456789",
        DISABLE_AUTOUPDATER="1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
        HTTPS_PROXY="http://127.0.0.1:1",
        HTTP_PROXY="http://127.0.0.1:1",
        NO_PROXY="127.0.0.1",
    )
    adapter = home / "claude.mjs"
    if not dsh:
        adapter.write_bytes(
            gzip.decompress(Path(os.environ["PANETIDE_CLAUDE_ADAPTER"]).read_bytes())
        )
    params = dict(
        id=str(uuid.uuid4()),
        owner=str(uuid.uuid4()),
        agent="claude",
        structured=True,
        cwd=str(workspace),
        executable=os.getenv("PANETIDE_CLAUDE_TEST"),
        adapter=dict(node="node", path=str(adapter)),
        fresh=True,
        takeover=False,
        stop=False,
    )
    if dsh:
        params.update(agent="dsh", executable=os.environ["PANETIDE_DSH_TEST"])
        env.update(
            DEEPSEEK_API_KEY="fixture",
            DEEPSEEK_BASE_URL=env["ANTHROPIC_BASE_URL"] + "/anthropic",
            DSH_HOME=str(home / ".dsh"),
        )
    if managed:
        assert not dsh
        gateway = home / "gateway.py"
        shutil.copy(root / "scripts/shared/gateway.py", gateway)
        gateway.chmod(0o700)
        entry = home / "claude"
        entry.symlink_to(gateway)
        sock = socket.socket(socket.AF_UNIX)
        sock.bind(str(home / "service"))
        sock.listen()
        sock.settimeout(10)
        worker = home / "w"
        worker.mkdir(mode=0o700)
        (home / "provider.json").write_text(
            json.dumps(
                dict(
                    socket=str(home / "service"),
                    programs=dict(
                        claude=params["executable"],
                        arguments=dict(claude=["claude-agent-acp"]),
                    ),
                )
            )
        )
        params.update(
            executable=str(entry),
            adapter=dict(provider="gateway"),
            published=True,
            remoteWorkspace=True,
        )
        jobs = []

        def provide():
            for _ in range(launches):
                with sock.accept()[0] as client:
                    job = sp.Popen(
                        [sys.executable, "-I", gateway, "provide"],
                        cwd=worker,
                        env=dict(env, HOME=str(worker)),
                        stdin=client,
                        stdout=client,
                    )
                    jobs.append(job)

        listener = threading.Thread(target=provide, daemon=True)
        listener.start()
    for i in range(launches):
        proc = sp.Popen(
            [sys.executable, script, base64.b64encode(json.dumps(params).encode())],
            env=env,
            cwd=workspace,
            stdin=sp.PIPE,
            stdout=sp.PIPE,
            bufsize=0,
        )

        def until(kind, proc=proc):
            events = []
            end = time.monotonic() + 45
            while (
                time.monotonic() < end
                and select.select(
                    [proc.stdout], [], [], max(0, end - time.monotonic())
                )[0]
            ):
                line = proc.stdout.readline()
                if not line:
                    break
                event = json.loads(line)
                events.append(event)
                if event["type"] == kind:
                    return events
            raise AssertionError((kind, proc.poll(), str(events)[-650:]))

        try:
            events = until("loaded")
            print(
                params["agent"],
                "loaded",
                i,
                [
                    (field["title"], field["field"])
                    for v in events
                    if v["type"] == "controls"
                    for field in v["fields"]
                ],
                flush=True,
            )
            if i == 0:
                message = dict(
                    op="send",
                    text="REAL_NEW_MESSAGE",
                    requestId=str(uuid.uuid4()),
                    continuation=dict(
                        token="first", items=[dict(role="user", text="HISTORY_MARKER")]
                    ),
                )
                proc.stdin.write(json.dumps(message).encode() + b"\n")
                events = until("done")
                if branch_test:
                    cursor = next(
                        e.get("forkCursor")
                        for e in events
                        if e.get("kind") == "turnEnd"
                    )
                    assert cursor and cursor.startswith("after:"), cursor
                assert any(
                    b"HISTORY_MARKER" in body and b"REAL_NEW_MESSAGE" in body
                    for body in requests
                )
            if dsh and i == 1:
                assert not events[-1]["resumeOnly"], events[-1]
            if i != 2:
                assert "ATTEMPT_CLAUDE_OK" in str(events), str(events)[-400:]
            if i == 3:
                assert "REAL_NEW_MESSAGE" in str(events)
                print("PASS native cursor fork loaded with original content")
            if i == 1:
                assert "REAL_NEW_MESSAGE" in str(events)
                assert "HISTORY_MARKER" not in str(
                    [e for e in events if e.get("kind") == "userMessage"]
                )
        finally:
            proc.stdin.close()
            try:
                proc.wait(5)
            except sp.TimeoutExpired:
                proc.kill()
                proc.wait()
            proc.stdout.close()

        params.update(restoreOnly=True, fresh=False)
        if branch_test and i == 1:
            params.update(
                restoreOnly=False,
                fresh=True,
                branch=dict(source=params["id"], turn="acp:" + cursor),
                id=str(uuid.uuid4()),
            )
    if managed:
        listener.join(5)
        sock.close()
        assert len(jobs) == launches
        for job in jobs:
            assert job.wait(timeout=10) == 0
        assert not (home / ".claude").exists()
        print("PASS managed provider home with fixed upstream adapter")
    if not managed and not dsh and not branch_test:
        mapping = home / ".panetide" / "runtime" / ("claude-" + params["id"])
        sid = mapping.read_text()
        assert list((home / ".claude").rglob(sid + ".jsonl"))
        for checking in (True, False):
            data = dict(
                params,
                stop=True,
                delete=not checking,
                checkRemoval=checking,
                native=True,
            )
            response = sp.run(
                [sys.executable, script, base64.b64encode(json.dumps(data).encode())],
                env=env,
                cwd=workspace,
                capture_output=True,
                timeout=30,
                check=False,
            )
            assert response.returncode == 0, response.stderr[-400:]
            assert response.stdout.strip() == (b"ready" if checking else b"deleted")
            assert mapping.exists() == checking
            assert bool(list((home / ".claude").rglob(sid + ".jsonl"))) == checking
        print("PASS Claude ACP native deletion with a verified, disposable record")
    server.shutdown()
    print("PASS", params["agent"], "via ACP - entry point, import, prompt, resume")
