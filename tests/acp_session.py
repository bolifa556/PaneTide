"""Run an explicitly selected OpenCode against a local, isolated fixture."""

import base64
import http.server
import json
import os
import select
import subprocess as sp
import sys
import tempfile
import threading
import uuid
from pathlib import Path

exe = Path(os.environ["PANETIDE_OPENCODE_TEST"]).resolve()
src = Path(__file__).resolve().parents[1] / "src-tauri/src"


png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
if os.environ.get("PANETIDE_LARGE_IMAGE") == "1":
    import struct
    import zlib

    def chunk(kind, data):
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data))
        )

    # A valid, uncompressed 1600 x 1600 RGB image beyond the old replay limit.
    header = struct.pack(">IIBBBBB", 1600, 1600, 8, 2, 0, 0, 0)
    row = b"\0" + b"\x24\x33\x66" * 1600
    raw = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(row * 1600, 0))
        + chunk(b"IEND", b"")
    )
    png = base64.b64encode(raw).decode("ascii")
seen_images = []


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        assert "chat/completions" in self.path
        buf = self.rfile.read(int(self.headers["content-length"]))
        for item in json.loads(buf)["messages"]:
            if item["role"] == "user" and isinstance(item["content"], list):
                seen_images.extend(
                    x.get("image_url", {}).get("url")
                    for x in item["content"]
                    if x.get("type") == "image_url"
                )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for msg in [dict(role="assistant", content="HELLO_ACP"), {}]:
            result = {
                "id": "chatcmpl_1",
                "model": "fixture",
                "object": "chat.completion.chunk",
                "created": 1234567,
                "choices": [
                    {"delta": msg, "index": 0, "finish_reason": None if msg else "stop"}
                ],
            }
            self.wfile.write(("data: " + json.dumps(result) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
config = {
    "enabled_providers": ["fixture"],
    "model": "fixture/fixture",
    "provider": {
        "fixture": {
            "npm": "@ai-sdk/openai-compatible",
            "options": {
                "baseURL": f"http://127.0.0.1:{server.server_port}/v1",
                "apiKey": "dummy",
            },
            "models": {
                "fixture": {
                    "name": "fixture",
                    "attachment": True,
                    "modalities": {"input": ["text", "image"], "output": ["text"]},
                }
            },
        }
    },
}
with tempfile.TemporaryDirectory(dir="/tmp") as f:
    root = Path(f)
    (root / ".panetide/runtime").mkdir(parents=True)
    runtime = root / "runtime.py"
    runtime.write_text(
        "PT_AGENTS = "
        + (src / "agent-registry.json").read_text()
        + "\n"
        + "\n".join(
            (src / (m + ".py")).read_text()
            for m in [
                "history",
                "prepare",
                "agent_session",
                "conversation",
                "acp_history",
                "acp",
                "attach",
            ]
        )
    )
    params = dict(
        id=str(uuid.uuid4()),
        owner=str(uuid.uuid4()),
        executable=str(exe),
        agent="opencode",
        cwd=f,
        structured=True,
        stop=False,
        takeover=False,
    )
    path = Path(
        sp.check_output(
            [
                sys.executable,
                src / "upload.py",
                params["id"],
                "sample.png",
                str(len(base64.b64decode(png))),
            ],
            env={"HOME": f},
            input=base64.b64decode(png),
        )
        .decode()
        .strip()
    )
    env = dict(
        HOME=f,
        PATH="/usr/bin:/bin",
        OPENCODE_CONFIG_CONTENT=json.dumps(config),
        OPENCODE_DISABLE_AUTOUPDATE="1",
        OPENCODE_DISABLE_MODELS_FETCH="1",
        HTTPS_PROXY="http://127.0.0.1:1",
        HTTP_PROXY="http://127.0.0.1:1",
        NO_PROXY="127.0.0.1",
    )
    for i in range(2):
        p = sp.Popen(
            [sys.executable, runtime, base64.b64encode(json.dumps(params).encode())],
            env=env,
            stdin=sp.PIPE,
            stdout=sp.PIPE,
            cwd=root,
            bufsize=0,
        )
        try:
            seen = []
            waiting = False
            while select.select([p.stdout], [], [], 18)[0]:
                line = p.stdout.readline()
                if not line:
                    raise RuntimeError("OpenCode ACP stream closed before its reply")
                msg = json.loads(line)
                print(i, msg)
                seen.append(msg)
                if msg["type"] == "loaded":
                    assert msg["imageInput"]
                    if i:
                        break
                    controls = next(r for r in seen if r["type"] == "controls")
                    mode = next(r for r in controls["fields"] if r["field"] == "mode")
                    assert mode["value"] == "build"
                    p.stdin.write(
                        json.dumps(
                            dict(op="configure", field=mode["key"], value="plan")
                        ).encode()
                        + b"\n"
                    )
                    waiting = True
                if waiting and msg["type"] == "controls" and not msg.get("saving"):
                    assert (
                        next(r["value"] for r in msg["fields"] if r["field"] == "mode")
                        == "plan"
                    )
                    waiting = False
                    p.stdin.write(
                        json.dumps(
                            {
                                "op": "send",
                                "text": "LOCAL_PROMPT",
                                "files": [dict(path=str(path), image=True)],
                            }
                        ).encode()
                        + b"\n"
                    )
                if msg["type"] == "done":
                    break
            assert "HELLO_ACP" in str(seen) and "LOCAL_PROMPT" in str(seen)
            expected, mime = png, "image/png"
            if os.environ.get("PANETIDE_LARGE_IMAGE") == "1":
                # OpenCode can optimize to PNG or JPEG depending on its version.
                # Compare every replay byte to what the model actually received,
                # and every live preview byte to the original upload.
                optimized = next(
                    v
                    for v in seen_images
                    if isinstance(v, str)
                    and v.startswith(
                        (
                            "data:image/jpeg;base64,/9j/",
                            "data:image/png;base64,iVBORw0KGgo",
                        )
                    )
                )
                if i:
                    header, expected = optimized.split(",", 1)
                    mime = header[5:].split(";", 1)[0]
                    assert base64.b64decode(expected, validate=True)
            else:
                assert "data:image/png;base64," + png in seen_images, [
                    v[:35] for v in seen_images if v
                ]
            photo = next(
                e for e in seen if e.get("images") and e["kind"] == "userMessage"
            )
            text = next(e for e in seen if e.get("text") == "LOCAL_PROMPT")
            assert text["id"] == photo["id"]
            picture = photo["images"][0]["id"]
            p.stdin.write(
                json.dumps(dict(op="image", id=picture, request="readback")).encode()
                + b"\n"
            )
            offset = 0
            data = bytearray()
            finished = False
            while not finished and select.select([p.stdout], [], [], 8)[0]:
                block = os.read(p.stdout.fileno(), 65536)
                assert block
                data.extend(block)
                while b"\n" in data:
                    line, _, data = data.partition(b"\n")
                    packet = json.loads(line)
                    if packet["type"] != "image" or packet.get("request") != "readback":
                        continue
                    assert packet.get("mime") == mime and packet.get("data")
                    size = len(packet["data"])
                    assert packet["data"] == expected[offset : offset + size]
                    offset += size
                    finished = packet["done"]
            assert finished and offset == len(expected)
            print(
                "OpenCode preview bytes matched",
                len(base64.b64decode(expected)),
                mime,
                "replay" if i else "live",
            )
        finally:
            p.stdin.close()
            p.wait(5)
