"""Check discovery using local fixture executables and a private PATH."""

import io
import json
import os
import runpy
import tempfile
from pathlib import Path
from unittest.mock import patch

probe = Path(__file__).resolve().parents[1] / "src-tauri/src/probe.py"


def executable(path, body):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o700)


def scan(**request):
    data = json.dumps({"root": "auto", **request})
    stdout = io.StringIO()
    # Exclude real agent installations in /usr/bin and /usr/local/bin.
    original = Path.is_file
    with (
        patch("sys.stdin", io.StringIO(data)),
        patch("sys.stdout", stdout),
        patch.object(
            Path, "is_file", lambda path: home in path.parents and original(path)
        ),
    ):
        runpy.run_path(str(probe))
    assert "private-token" not in stdout.getvalue()
    return json.loads(stdout.getvalue())


with (
    tempfile.TemporaryDirectory() as tmp,
    patch.dict(os.environ, {"HOME": tmp, "PATH": tmp}),
):
    home = Path(tmp)
    assert scan()["agents"] == []
    (home / "Project").mkdir()
    executable(home / "tmux", "exit 0")
    executable(home / "node", "echo v24.20.0")
    executable(
        home / "codex",
        'if [ "$1" = "--version" ]; then echo codex-cli 0.180.0; else echo private-token; exit 1; fi',
    )
    (home / "bin").mkdir()
    (home / "bin/codex").symlink_to(home / "codex")
    executable(home / ".local/bin/claude", "echo '2.1.0 (Claude Code)'")
    executable(home / "qoder", "echo 1.2.3")
    executable(home / ".opencode/bin/opencode", "exit 1")
    assert scan()["agents"] == []
    result = scan(
        registered=[
            (p.name, str(p))
            for p in (
                home / "codex",
                home / "bin/codex",
                home / ".local/bin/claude",
                home / "qoder",
                home / ".opencode/bin/opencode",
            )
        ]
    )
    assert result["root"] == str(home / "Project")
    assert len(result["agents"]) == 4
    agents = {a["kind"]: a for a in result["agents"]}
    assert "登录" in agents["codex"]["problem"]
    assert agents["claude"]["version"] == "2.1.0"
    assert agents["qoder"]["version"] == "1.2.3"
    assert agents["opencode"]["problem"]
    executable(
        home / "qoder",
        """if [ "$1" = --version ]; then echo 1.2.7; else echo '{"logged_in":false,"token":"private-token"}'; fi""",
    )
    q = scan(kind="qoder", path=str(home / "qoder"))["agents"][0]
    assert q["signedOut"] and "登录" in q["problem"]
    executable(
        home / "qoder",
        """if [ "$1" = --version ]; then echo 1.2.7; else echo '{"logged_in":true,"token":"private-token"}'; fi""",
    )
    assert not scan(kind="qoder", path=str(home / "qoder"))["agents"][0]["problem"]
    exe = home / "custom tools/codex"
    executable(exe, "echo codex-cli 0.181.0")
    manual = scan(kind="codex", path="~/custom tools/codex")["agents"]
    assert (
        len(manual) == 1 and manual[0]["path"] == str(exe) and not manual[0]["problem"]
    )
    assert scan(kind="codex", preferred=str(exe))["agents"] == []
    # Multiple accounts use the same binary. Only security checks stay live.
    calls = home / "calls"
    executable(exe, 'echo "$1" >> "$HOME/calls"; echo codex-cli 1.2.3')
    assert scan(kind="codex", path=str(exe))["agents"][0]["version"] == "1.2.3"
    assert scan(kind="codex", path=str(exe))["agents"][0]["version"] == "1.2.3"
    assert calls.read_text().splitlines() == ["--version", "login", "login"]
    executable(exe, 'echo "$1" >> "$HOME/calls"; echo codex-cli 1.2.30')
    assert scan(kind="codex", path=str(exe))["agents"][0]["version"] == "1.2.30"
    assert calls.read_text().count("--version") == 2
    assert all(
        b"private-token" not in f.read_bytes()
        for f in (home / ".panetide/cache").glob("*.json")
    )
    try:
        scan(kind="codex", path=str(exe) + " --version")
    except SystemExit as error:
        assert "未找到" in str(error)
    else:
        raise AssertionError("command line accepted as path")
print("Agent discovery fixtures passed")
