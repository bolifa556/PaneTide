"""Run DeepSeek Harness against local Messages and Files APIs in a disposable home.

The built-in ACP profile in 0.4.0-rc.1 advertises text only. The second
fixture enables the vendor's image model in the disposable profile.
Neither branch uses the installed user's settings, key or workspace.
"""

import base64
import http.server
import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

src = Path(__file__).resolve().parents[1] / "src-tauri/src"
exe = Path(os.environ["PANETIDE_DSH_TEST"]).absolute()
png = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class Gateway(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        data = self.rfile.read(int(self.headers["content-length"]))
        if self.path.endswith("/files"):
            # This release re-encodes the sample as WebP before uploading.
            image = data.rsplit(b"\r\n\r\n", 1)[-1].split(b"\r\n--")[0]
            assert image[:4] == b"RIFF" and image[8:12] == b"WEBP"
            response = json.dumps(
                dict(
                    id="file-test",
                    type="file",
                    mime_type="image/webp",
                    size_bytes=len(image),
                    filename="sample.webp",
                    created_at=datetime.now(timezone.utc).isoformat(),
                )
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)
            return
        assert self.path.endswith("/messages")
        body = json.loads(data)
        assert body.get("stream")
        messages = body["messages"]
        assert "local prompt" in str(messages)
        assert ("file-test" in str(messages)) == self.server.images
        first = not self.server.sent
        self.server.sent += 1
        if not first:
            assert any(
                block.get("type") == "tool_result" and block.get("is_error")
                for m in messages
                if isinstance(m.get("content"), list)
                for block in m["content"]
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(kind, **fields):
            packet = json.dumps(dict(type=kind, **fields))
            self.wfile.write(f"event: {kind}\ndata: {packet}\n\n".encode())

        event(
            "message_start",
            message=dict(
                id="msg_01",
                type="message",
                role="assistant",
                content=[],
                model=body["model"],
                stop_reason=None,
                stop_sequence=None,
                usage=dict(input_tokens=85, output_tokens=1),
            ),
        )
        if first:
            command = dict(
                file_path=str(self.server.sample),
                content="fixture text",
                sandbox_permissions="workspace-write",
                justification="测试写入",
            )
            event(
                "content_block_start",
                index=0,
                content_block=dict(
                    type="tool_use", name="write", id="fixture-write", input={}
                ),
            )
            event(
                "content_block_delta",
                index=0,
                delta=dict(type="input_json_delta", partial_json=json.dumps(command)),
            )
        else:
            event(
                "content_block_start", index=0, content_block=dict(type="text", text="")
            )
            event(
                "content_block_delta",
                index=0,
                delta=dict(type="text_delta", text="HELLO_DSH"),
            )
        event("content_block_stop", index=0)
        event(
            "message_delta",
            delta=dict(
                stop_reason="tool_use" if first else "end_turn", stop_sequence=None
            ),
            usage=dict(output_tokens=6),
        )
        event("message_stop")


def run(home, server, images):
    server.images = images
    server.sent = 0
    server.sample = home / "proof.txt"
    env = dict(
        HOME=str(home),
        DSH_HOME=str(home / ".dsh"),
        TMPDIR=str(home),
        USER="fixture",
        LANG="en_US.UTF-8",
        PATH=str(Path(shutil.which("node")).parent) + ":/usr/bin:/bin",
        DEEPSEEK_API_KEY="fixture-only-local-test",
        DEEPSEEK_BASE_URL=f"http://127.0.0.1:{server.server_port}/anthropic",
        DSH_PERMISSION_MODE="read-only",
        PANETIDE_CLI=str(home / "pt"),
        HTTPS_PROXY="http://127.0.0.1:1",
        HTTP_PROXY="http://127.0.0.1:1",
        NO_PROXY="127.0.0.1",
    )
    params = dict(
        owner=str(uuid.uuid4()),
        id=str(uuid.uuid4()),
        executable=str(exe),
        agent="dsh",
        cwd=str(home),
    )
    files = []
    if images:
        profile = home / ".dsh/profiles/acp"
        profile.mkdir(parents=True)
        (profile / "package.json").write_text(
            json.dumps(
                dict(
                    name="dsh-profile-acp",
                    private=True,
                    dependencies={},
                    dsh=dict(
                        profile=dict(
                            bundles=[
                                "@deepseek-ai/dsh-base",
                                "@deepseek-ai/dsh-acp-app",
                            ]
                        )
                    ),
                )
            )
        )
        (profile / "cordis.yml").write_text("[]\n")
        (profile / "cordis.patch.yml").write_text(
            "- id: acp\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n"
        )
        image = home / "attachments" / uuid.uuid4().hex / "sample.png"
        image.parent.mkdir(parents=True)
        image.write_bytes(png)
        files.append(dict(image=True, path=str(image)))
    for resume in (False, True):
        with subprocess.Popen(
            [sys.executable, "-I", src / "acp.py", "panetide-station"],
            env=dict(env, PANETIDE_BOOT=json.dumps(params)),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=home,
            bufsize=0,
        ) as proc:

            def send(**inp):
                proc.stdin.write(json.dumps(inp).encode() + b"\n")

            try:
                seen = []
                changing = False
                while select.select([proc.stdout], [], [], 18)[0]:
                    line = proc.stdout.readline()
                    if not line:
                        break
                    m = json.loads(line)
                    seen.append(m)
                    op = m["type"]
                    if op == "ready":
                        assert not resume
                        params["thread"] = m["thread"]
                    elif op == "loaded":
                        assert m["imageInput"] is images and not m["resumeOnly"]
                        if resume:
                            assert any(
                                row.get("kind") == "agentMessage"
                                and row.get("text") == "HELLO_DSH"
                                for row in seen
                            )
                        if resume:
                            break
                        controls = next(
                            item["fields"]
                            for item in reversed(seen)
                            if item["type"] == "controls"
                        )
                        effort = next(
                            field for field in controls if field["field"] == "effort"
                        )
                        assert any(row["value"] == "low" for row in effort["choices"])
                        send(op="configure", field=effort["key"], value="low")
                        changing = True
                    elif changing and op == "controls" and not m.get("saving"):
                        assert any(
                            field["field"] == "effort" and field["value"] == "low"
                            for field in m["fields"]
                        )
                        changing = False
                        send(op="send", text="local prompt", files=files)
                    elif op == "approval":
                        assert (
                            m["text"] == "write\n" + str(server.sample)
                            and m["reason"] == "workspace-write · 测试写入"
                        )
                        choice = next(c for c in m["choices"] if not c["allow"])
                        send(
                            op="decide", id=m["id"], index=choice["index"], allow=False
                        )
                    elif op in ("done", "notice"):
                        break
                if resume:
                    assert seen[-1]["type"] == "loaded" and not any(
                        m["type"] == "delta" for m in seen
                    )
                else:
                    assert params["thread"] and server.sent == 2
                    assert any(
                        e["type"] == "delta" and e["text"] == "HELLO_DSH" for e in seen
                    )
                    assert any(
                        e["type"] == "usage" and 0 < e["used"] <= e["size"]
                        for e in seen
                    )
                    assert [
                        e["type"]
                        for e in seen
                        if e["type"] in ("approval", "resolved", "accepted", "done")
                    ] == ["approval", "resolved", "accepted", "done"]
                    assert not server.sample.exists()
            finally:
                proc.stdin.close()
                proc.wait(5)
    print(
        "PASS DSH",
        "image" if images else "text",
        "effort, reference-only approval, refusal, usage and resume",
    )


for mode in (False, True):
    with (
        tempfile.TemporaryDirectory(prefix="pt-dsh-", dir="/tmp") as tmp,
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as fixture,
    ):
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        try:
            run(Path(tmp), fixture, mode)
        finally:
            fixture.shutdown()
