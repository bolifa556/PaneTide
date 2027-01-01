"""One isolated stdio client for the official device code login. No credentials cross IPC."""

import json
import os
import re
import select
import subprocess
import sys
import time
from urllib.parse import urlsplit


def start(program):
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("CODEX_THREAD_ID", "PANETIDE_CHAT", "PANETIDE_ROUTE")
    }
    p = subprocess.Popen(
        [program, "app-server", "--listen", "stdio://"],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
        cwd=os.path.expanduser("~"),
    )

    def send(**fields):
        p.stdin.write(json.dumps(fields).encode() + b"\n")

    login = None
    completed = False
    try:
        send(
            id=1,
            method="initialize",
            params=dict(
                clientInfo=dict(
                    name="panetide_login",
                    title="PaneTide",
                    version=globals().get("PT_APP_VERSION", "0.0.0"),
                )
            ),
        )
        deadline = time.monotonic() + 50
        data = bytearray()
        if os.name == "nt":
            from pt_windows import PipeReader

            pipes = PipeReader(0, p.stdout)
        while True:
            delay = max(0, deadline - time.monotonic())
            inputs = (
                pipes.wait(delay)
                if os.name == "nt"
                else select.select([0, p.stdout], [], [], delay)[0]
            )
            if not inputs or 0 in inputs:
                return 3
            chunk = (
                pipes.read(p.stdout.fileno())
                if os.name == "nt"
                else os.read(p.stdout.fileno(), 65536)
            )
            if not chunk:
                return 1
            data.extend(chunk)
            if len(data) > 1048576:
                return 1
            while b"\n" in data:
                line, _, data = data.partition(b"\n")
                packet = json.loads(line)
                if not isinstance(packet, dict):
                    continue
                if packet.get("id") in (1, 2) and "error" in packet:
                    return 2
                if packet.get("id") == 1 and "result" in packet:
                    send(method="initialized")
                    send(
                        id=2,
                        method="account/login/start",
                        params=dict(type="chatgptDeviceCode"),
                    )
                elif packet.get("id") == 2 and "result" in packet:
                    result = packet["result"]
                    login = result.get("loginId")
                    code = result.get("userCode", "")
                    url = result.get("verificationUrl", "")
                    parts = urlsplit(url)
                    if (
                        not login
                        or result.get("type") != "chatgptDeviceCode"
                        or not re.fullmatch("[a-zA-Z0-9-]{4,24}", code)
                        or parts.scheme != "https"
                        or parts.netloc
                        not in (
                            "auth.openai.com",
                            "chatgpt.com",
                            "www.chatgpt.com",
                            "openai.com",
                        )
                    ):
                        return 2
                    deadline = time.monotonic() + 900
                    print(json.dumps(dict(code=code, url=url)), flush=True)
                elif packet.get("method") == "account/login/completed":
                    update = packet.get("params", {})
                    if login and update.get("loginId") == login:
                        completed = update.get("success") is True
                        return 0 if completed else 1
    finally:
        try:
            if login and not completed:
                send(id=3, method="account/login/cancel", params={"loginId": login})
            p.stdin.close()
        except OSError:
            pass
        try:
            p.wait(2)
        except subprocess.TimeoutExpired:
            p.terminate()
            try:
                p.wait(2)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
        p.stdout.close()


if __name__ == "__main__":
    try:
        sys.exit(start(sys.argv[1]))
    except (ValueError, TypeError, OSError, KeyError, AttributeError):
        sys.exit(1)
