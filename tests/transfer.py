"""Check pt's binary sender/receiver independently of vendor accounts."""

import importlib.util
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

program = Path("src-tauri/src/panetide_cli.py").resolve()
spec = importlib.util.spec_from_file_location("pt", program)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as root:
    here = Path(root)
    tool = here / "pt"
    tool.symlink_to(program)
    chat = str(uuid.uuid4())

    def run(*args):
        return subprocess.run(
            [sys.executable, tool, "--chat", chat, "cp", *args],
            cwd=root,
            capture_output=True,
            timeout=12,
        )

    src = here / "原图 1"
    src.mkdir()
    data = os.urandom(6 * 1024 * 1024 + 103)
    (src / "chunk").write_bytes(data)
    (src / "empty").mkdir()
    dest = here / "copy"
    assert run(src, dest).returncode != 0 and not dest.exists()
    assert run("-r", src, dest).returncode == 0
    assert (dest / "chunk").read_bytes() == data and (dest / "empty").is_dir()
    assert run(src / "chunk", dest / "chunk").returncode != 0
    assert run("-r", src, src / "new").returncode != 0
    (src / "sym").symlink_to(dest / "chunk")
    assert (
        run("-r", src, here / "unsafe").returncode != 0
        and not (here / "unsafe").exists()
    )
    for packet in (
        b'["file",[],150]\nabc',
        b'["dir",[]]\n["file",["..","bad"],0]\n',
        b'["file",[],0]\n["end","wrong"]\n["done"]\n',
    ):
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-c",
                module.COPY_WORKER,
                "write",
                "dest",
                "1",
                "file",
            ],
            cwd=root,
            input=packet,
            capture_output=True,
        )
        assert (
            result.returncode != 0
            and not (here / "dest").exists()
            and not (here / "bad").exists()
        )
    assert not list(here.glob(".pt-copy-*"))
print("pt cp verified: binary, trees, no-clobber, truncated stream, links and cleanup")
