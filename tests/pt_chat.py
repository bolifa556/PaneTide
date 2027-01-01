"""The CLI forwards structured, scoped requests, never arbitrary shell code."""

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path


def exercise(program):
    with (
        tempfile.TemporaryDirectory(dir="/tmp") as root,
        socket.socket(socket.AF_UNIX) as listener,
    ):
        source, target = uuid.uuid4(), uuid.uuid4()
        route = uuid.uuid4()
        home = Path(root)
        (home / ".panetide").mkdir(mode=0o700)
        cli = home / "pt"
        shutil.copyfile(program, cli)
        cli.chmod(0o700)
        env = dict(
            PATH=os.environ["PATH"],
            HOME=root,
            PANETIDE_SHARED_ROUTE=str(route),
            PANETIDE_TERMINAL=str(source),
        )
        listener.settimeout(3)
        listener.bind(str(home / ".panetide" / ("d-" + route.hex + ".sock")))
        listener.listen(1)
        for args, expected in (
            ([str(target)], {}),
            ([str(target), "--send", "讨论一下"], {"send": "讨论一下"}),
            (
                [str(target), "--wait", "--request", str(route)],
                {"wait": True, "request": str(route)},
            ),
            (
                [str(target), "--wait", "--timeout", "0", "--also", str(route)],
                {"timeout": 0, "also": [str(route)]},
            ),
            ([str(target), "--tools"], {"tools": True}),
            ([str(target), "--meta"], {"meta": True}),
            ([str(target), "工作区"], {"query": "工作区"}),
            ([str(target), "--turn", "56"], {"turn": 56}),
            ([str(target), "--cursor", "next"], {"cursor": "next"}),
            (
                ["read", str(target), "--last", "8", "--before", "-1"],
                {"last": 8, "before": -1},
            ),
            (["search", str(target), "工作区"], {"query": "工作区"}),
        ):
            with subprocess.Popen(
                [sys.executable, str(cli), "chat", *args],
                env=env,
                stdout=subprocess.PIPE,
            ) as p:
                with listener.accept()[0] as conn:
                    data = json.loads(conn.recv(8192))
                    assert data["tool"] == "chat"
                    assert data["chatId"] == str(source)
                    assert data["args"]["id"] == str(target)
                    for key, value in expected.items():
                        assert data["args"][key] == value
                    result = (
                        json.dumps({"state": "completed", "reply": "ok"})
                        if "wait" in expected
                        else "test"
                    )
                    conn.sendall(
                        (json.dumps(dict(ok=True, result=result)) + "\n").encode()
                    )
                assert p.communicate(timeout=3)[0] == (result + "\n").encode()
        for args in (
            [str(target), "--turn", "0"],
            [str(target), "--send", "  "],
            [str(target), "--wait", "--timeout", "-1"],
            [str(target), "--wait", "--also", str(target)],
            [str(source), "--send", "self"],
            [str(target), "--send", "x", "--wait"],
            [str(target), "--turn", "2", "--before", "3"],
            [str(target), "--cursor", ""],
            [str(target), " "],
            ["read", "/tmp/other"],
            ["delete", str(target)],
            ["search", str(target)],
            ["read", str(target), "--last", "0"],
        ):
            assert (
                subprocess.run(
                    [sys.executable, str(cli), "chat", *args],
                    env=env,
                    timeout=3,
                    stderr=subprocess.DEVNULL,
                    check=False,
                ).returncode
                != 0
            )


if __name__ == "__main__":
    exercise(Path(__file__).resolve().parents[1] / "src-tauri/src/panetide_cli.py")
    print("PASS pt chat scoped read, search and invalid input")
