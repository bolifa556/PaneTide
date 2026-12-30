"""Isolated Codex fixture. No user state or upstream API."""

import json
import pathlib
import tempfile
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

seen = []
hold = threading.Event()
hold.set()


class Fixture(BaseHTTPRequestHandler):
    response_text = "OK"

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not self.path.endswith("/responses"):
            self.send_error(404)
            return
        seen.append(body)
        hold.wait(10)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        item = dict(
            id="m",
            type="message",
            role="assistant",
            status="completed",
            content=[dict(type="output_text", text=self.response_text, annotations=[])],
        )
        for packet in [
            dict(
                type="response.created",
                response={"id": "local", "status": "in_progress"},
            ),
            dict(type="response.output_item.done", output_index=0, item=item),
            dict(
                type="response.completed",
                response=dict(
                    id="local",
                    status="completed",
                    output=[item],
                    usage=dict(input_tokens=20, output_tokens=2, total_tokens=22),
                ),
            ),
        ]:
            self.wfile.write(("data: " + json.dumps(packet) + "\n\n").encode())
        self.wfile.flush()


@contextmanager
def loopback():
    with (
        tempfile.TemporaryDirectory(prefix="pt-composer-", dir="/tmp") as tmp,
        ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as provider,
    ):
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        work = pathlib.Path(tmp).resolve()
        home = work / "codex"
        home.mkdir()
        sock = work / "test.sock"
        url = "http://127.0.0.1:%d/v1" % provider.server_port
        env = dict(
            HOME=str(work),
            CODEX_HOME=str(home),
            PATH="/usr/bin:/bin",
            OPENAI_BASE_URL=url,
            OPENAI_API_KEY="local-placeholder",
            HTTP_PROXY="http://127.0.0.1:1",
            HTTPS_PROXY="http://127.0.0.1:1",
            NO_PROXY="127.0.0.1",
        )
        (home / "config.toml").write_text(f"""
    model_provider = "fixture"
    model = "gpt-6"
    sandbox_mode = "workspace-write"
    approval_policy = "on-request"
    check_for_update_on_startup = false
    [model_providers.fixture]
    name = "Offline test"
    base_url = "{url}"
    wire_api = "responses"
    supports_websockets = false
    [projects."{work}"]
    trust_level = "trusted"
    """)
        try:
            yield work, home, sock, env
        finally:
            hold.set()
            provider.shutdown()
