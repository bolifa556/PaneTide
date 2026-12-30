"""Simulate two unrelated server homes. Neither contains a preinstalled PaneTide helper."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

helper = Path(__file__).resolve().parents[1] / "src-tauri/src/runtime.py"
data = b"# client-bundled fixture\n"
key = hashlib.sha256(data).hexdigest()


def run(home, mode, block=b"", ok=True):
    result = subprocess.run(
        [sys.executable, str(helper), key, mode],
        input=block,
        capture_output=True,
        env={**os.environ, "HOME": str(home)},
        check=False,
    )
    assert (result.returncode == 0) == ok, result.stderr
    return result.stdout


with tempfile.TemporaryDirectory() as temp:
    root = Path(temp).resolve()
    for n in ["first", "second"]:
        home = root / n
        home.mkdir()
        reply = json.loads(run(home, "user-测试"))
        assert not reply["ready"]
        folder = Path(reply["personal"])
        assert folder == home / "PaneTide/测试/workspace" and folder.is_dir()
        assert folder.stat().st_mode & 0o077 == 0
        run(home, "install", b"incomplete", False)
        run(home, "install", data)
        entry = home / ".panetide/runtime" / (key + ".py")
        assert entry.read_bytes() == data
        old = b"import sys,base64\nsys.argv.append('test')"
        stale = entry.with_name(hashlib.sha256(old).hexdigest() + ".py")
        stale.write_bytes(old)
        extra = entry.with_name("a" * 64 + ".py")
        extra.write_bytes(old)
        for candidate in [extra, stale]:
            os.utime(candidate, (100, 100))
        before = entry.stat().st_mtime_ns
        assert json.loads(run(home, "user-测试"))["ready"]
        assert entry.stat().st_mtime_ns == before
        assert not stale.exists() and extra.exists()
        entry.write_bytes(b"corrupt")
        assert not json.loads(run(home, "user-测试"))["ready"]
        run(home, "install", data)
        assert entry.read_bytes() == data
        run(home, "user-../other", ok=False)
        (home / "PaneTide/alias").symlink_to(root)
        run(home, "user-alias", ok=False)
        assert not (root / "workspace").exists()
    print(
        "Verified first install, warm reuse, repair, server switching and symlink rejection"
    )
