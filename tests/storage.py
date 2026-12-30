import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

script = Path(__file__).resolve().parents[1] / "src-tauri/src/storage.py"
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp) / ".panetide"
    account = root / "users/test"
    account.mkdir(parents=True)
    profile = dict(account="test", version=1, devices=[{"route": "one"}])
    (account / "profile.json").write_text(json.dumps(profile))
    cache = root / "cache"
    cache.mkdir()
    data = cache / ("models-" + "d" * 64 + ".json")
    data.write_text("{}")
    file = Path(temp) / "important"
    file.write_text("important")
    (cache / ("version-" + "e" * 64 + ".json")).symlink_to(file)
    runtime = root / "runtime"
    runtime.mkdir()
    content = b"import sys,base64\nsys.argv.append(1)"
    launcher = runtime / (hashlib.sha256(content).hexdigest() + ".py")
    launcher.write_bytes(content)

    def run(action, ok=True, owner="one"):
        proc = subprocess.run(
            [sys.executable, script],
            env=dict(os.environ, HOME=temp),
            input=json.dumps(
                dict(account="test", owner=owner, action=action, version=1)
            ),
            capture_output=True,
            text=True,
        )
        assert (proc.returncode == 0) == ok, proc.stderr
        if ok:
            return json.loads(proc.stdout)

    assert run("stat")["cache"] == 2
    run("clean", False, "two")
    assert data.exists()
    assert run("clean")["cache"] == 0 and not data.exists()
    other = root / "users/other"
    other.mkdir()
    run("remove", False)
    assert launcher.exists()
    other.rmdir()
    run("remove")
    assert (
        not launcher.exists()
        and file.read_text() == "important"
        and (account / "profile.json").exists()
    )
    cache.rename(root / "backup")
    cache.symlink_to(Path(temp))
    run("clean", False)
print("storage isolation OK")
