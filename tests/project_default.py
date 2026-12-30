"""Run the same default project creation code used over SSH in a temporary home."""

from pathlib import Path
import os
import subprocess
import tempfile
import json
import sys

script = Path(__file__).resolve().parents[1] / "src-tauri/src/directories.py"
with tempfile.TemporaryDirectory() as home:

    def create(name, ok=True):
        p = subprocess.run(
            [sys.executable, script],
            env=dict(os.environ, HOME=home),
            input=json.dumps(dict(account="fixture", project=name)),
            text=True,
            capture_output=True,
        )
        assert (p.returncode == 0) == ok
        if ok:
            return json.loads(p.stdout)

    path = Path(home).resolve() / "PaneTide/fixture/projects/测试"
    assert create("测试") == dict(path=str(path), exists=False)
    (path / "untouched").write_text("sample")
    assert create("测试")["exists"]
    assert (path / "untouched").read_text() == "sample"
    (path.parent / "link").symlink_to(path)
    for invalid in ("..", "../out", "link", "", "a/b"):
        create(invalid, False)
