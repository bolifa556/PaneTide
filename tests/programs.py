"""Agent discovery is read-only and never executes a program to identify a directory."""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

script = Path(__file__).resolve().parents[1] / "src-tauri/src/programs.py"
with tempfile.TemporaryDirectory() as temp:
    base = Path(temp)
    folder = base / "bin"
    folder.mkdir()
    code = folder / "codex"
    code.write_text("#!/bin/sh\nexit 2")
    code.chmod(0o700)
    (folder / "private.txt").write_text("fixture")

    def check(path, choose=True, ok=True):
        request = {"kind": "codex", "request": {"path": str(path)}, "choose": choose}
        process = subprocess.run(
            [sys.executable, script],
            input=json.dumps(request),
            capture_output=True,
            check=False,
            text=True,
        )
        assert (process.returncode == 0) == ok, process.stderr
        if ok:
            return json.loads(process.stdout)

    assert check(folder, False)["files"] == ["codex"]
    page = check(code, False)
    assert page["selected"] == "codex" and page["path"] == str(folder)
    check(folder / "private.txt", False, ok=False)
    assert check(base) == check(folder) == check(code) == str(code)
    check(folder / "private.txt", ok=False)
    (base / "codex").write_text("fixture")
    (base / "codex").chmod(0o700)
    assert set(check(base)) == {str(base / "codex"), str(code)}
print("program picker: file, directory, permissions and ambiguous choices OK")
with tempfile.TemporaryDirectory() as temp:
    apps = Path(temp)
    app = apps / "ChatGPT.app"
    exe = app / "Contents/Resources/codex-cli/bin/codex"
    exe.parent.mkdir(parents=True)
    exe.write_text("#!/bin/sh\nexit 2")
    exe.chmod(0o700)
    assert check(app) == check(apps) == str(exe)
# One explicit scan per environment. No recursive scans or execution.
with tempfile.TemporaryDirectory() as temp:
    import os

    root = Path(temp)
    cd = root / "tools/codex/bin/codex"
    qa = root / ".local/bin/qodercn"
    custom = root / "work-kit/bin/agy"
    for item in [cd, qa, custom, root / "other/private/agy"]:
        item.parent.mkdir(exist_ok=True, parents=True)
        item.write_text('#!/bin/sh\ntouch "$HOME/unexpected"\n')
        item.chmod(0o700)
    (qa.parent / "qoderclicn").symlink_to(qa)
    data = json.dumps({"find": True, "kind": "codex", "request": {"path": "~"}})
    result = json.loads(
        subprocess.check_output(
            [sys.executable, script],
            input=data,
            text=True,
            env={**os.environ, "HOME": temp, "PATH": str(qa.parent)},
        )
    )
    assert str(cd) in result["codex"]
    assert str(custom) in result["antigravity"]
    assert [x for x in result["qoder"] if Path(x).resolve() == qa.resolve()] == [
        str(qa.parent / "qoderclicn")
    ]
    assert not (root / "unexpected").exists()
    assert str(root / "other/private/agy") not in result.get("antigravity", [])
    print("Lightweight program inventory and aliases OK")
