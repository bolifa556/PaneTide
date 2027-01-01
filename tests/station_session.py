"""Local structured transport against a private Codex home and a loopback model."""

import base64
import json
import os
import select
import socket
import time
import subprocess
import uuid


def exercise(temp, work, exe, bundle):
    packed = base64.b64encode(bundle.read_bytes()).decode()
    script = f"eval(require('node:zlib').gunzipSync(Buffer.from('{packed}','base64')).toString())"
    route, chat = str(uuid.uuid4()), str(uuid.uuid4())
    env = dict(
        os.environ,
        PANETIDE_CLI=str(temp / ".panetide/bin/panetide"),
        PANETIDE_CONTEXT=route + "/" + chat,
        PANETIDE_MACHINE=str(uuid.uuid4()),
    )
    options = dict(
        chat=chat,
        owner=route,
        cwd=str(work),
        executable=exe,
        context="Private station fixture",
    )

    def handoff(op):
        with socket.socket(socket.AF_UNIX) as endpoint:
            endpoint.settimeout(3)
            endpoint.connect(options["transferPath"])
            endpoint.sendall(op)
            return endpoint.recv(1)

    for attempt in range(2):
        options["transferPath"] = str(temp / ("station-" + str(attempt) + ".sock"))
        env["PANETIDE_BOOT"] = json.dumps(options)
        with subprocess.Popen(
            ["node", "--input-type=commonjs", "-e", script, "panetide-station"],
            cwd=work,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        ) as proc:

            def until(event):
                messages = []
                while select.select([proc.stdout], [], [], 16)[0]:
                    b = proc.stdout.readline()
                    if not b:
                        raise ValueError(
                            ("unexpected close", proc.poll(), proc.stderr.read(410))
                        )
                    msg = json.loads(b)
                    if msg["type"] == "notice":
                        raise ValueError(msg["message"])
                    messages.append(msg)
                    if msg["type"] == event:
                        return messages
                raise TimeoutError(event)

            try:
                ready = until("ready")[-1]
                history = until("loaded")
                if not attempt:
                    options["thread"] = ready["thread"]
                    proc.stdin.write(b'{"op":"models"}\n')
                    assert until("models")[-1]["models"]
                    deadline = time.monotonic() + 3
                    while (
                        not os.path.exists(options["transferPath"])
                        and time.monotonic() < deadline
                    ):
                        time.sleep(0.02)
                    assert handoff(b"s") == b"i"
                    proc.stdin.write(b'{"op":"send","text":"native station"}\n')
                    active = until("working")
                    assert handoff(b"c") == b"b"
                    assert "LOCAL_TEST_OK" in str(active + until("done"))
                    assert handoff(b"s") == b"i"
                    assert handoff(b"c") == b"y"
                    until("transferred")
                else:
                    assert ready["thread"] == options["thread"]
                    assert "native station" in str(history) and "LOCAL_TEST_OK" in str(
                        history
                    )
            finally:
                proc.stdin.close()
                proc.wait(6)
    print(
        "Station Codex: local launch, private native ID, model list, send and exact replay passed"
    )
