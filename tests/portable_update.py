"""Exercise an in-place upgrade without replacing the installed application."""

import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import uuid
import zipfile

source = Path(__file__).resolve().parents[1] / "src-tauri/src/platform/update.py"
mod = runpy.run_path(str(source))


def write(folder, version, ok):
    (folder / "resources").mkdir(parents=True)
    app = folder / "PaneTide"
    app.write_text(
        "#!/bin/sh\n"
        + (
            'case "$1" in --panetide-update=*) printf "'
            + version
            + '" > ".panetide-update-'
            + chr(36)
            + '{1#*=}/healthy";; esac\n'
            if ok
            else "exit 7\n"
        )
    )
    app.chmod(0o755)
    (folder / "resources/bundle.json").write_text(
        json.dumps(
            {"files": {"PaneTide": hashlib.sha256(app.read_bytes()).hexdigest()}}
        )
    )
    (folder / "resources/bundle.sig").write_bytes(b"fixture-" + version.encode())


def check(ok):
    with tempfile.TemporaryDirectory() as t:
        root = Path(t) / "应用 folder"
        write(root, "1.0.0", True)
        (root / "Notes.txt").write_text("mine")
        display = root / "runtime/WebView2"
        display.mkdir(parents=True)
        (display / ".panetide-cab").write_text("asset")
        (display / "msedge.dll").write_bytes(b"local runtime")
        token = str(uuid.uuid4())
        stage = root / (".panetide-update-" + token)
        write(stage / "next", "2.0.0", ok)
        before = (root / "PaneTide").read_bytes()
        try:
            mod["switch"](stage, "2.0.0", 99999999, token)
        except ValueError as e:
            assert not ok and "启动" in str(e)
        assert (root / "Notes.txt").read_text() == "mine"
        assert (display / ".panetide-cab").read_text() == "asset"
        assert (display / "msedge.dll").read_bytes() == b"local runtime"
        assert ((root / "PaneTide").read_bytes() != before) == ok
        assert (stage / "complete").read_text() == token
        assert (stage / "healthy").exists() == ok


if __name__ == "__main__":
    if sys.platform != "win32":
        check(True)
        check(False)
    with tempfile.TemporaryDirectory() as t:
        folder = Path(t)
        with zipfile.ZipFile(folder / "package.zip", "w") as z:
            z.writestr("PaneTide/../outside", "no")
        try:
            mod["unpack"](folder)
        except ValueError:
            pass
        else:
            raise AssertionError("path traversal")
        assert not (folder / "outside").exists()
    print(
        "PASS update, failed start rollback, unrelated user data and unsafe archive paths"
    )
