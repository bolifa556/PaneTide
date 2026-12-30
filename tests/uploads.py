"""Use a temporary SSH home to verify private, exact-length attachment writes."""

import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

helper = Path(__file__).resolve().parents[1] / "src-tauri/src/upload.py"
chat = str(uuid.uuid4())
payload = bytes(range(256)) * 560

with tempfile.TemporaryDirectory() as temp:
    home = Path(temp).resolve()

    def send(name, size=None, ok=True):
        if size is None:
            size = len(payload)
        result = subprocess.run(
            [sys.executable, str(helper), chat, name, str(size)],
            input=payload,
            capture_output=True,
            env={**os.environ, "HOME": str(home)},
            check=False,
        )
        assert (result.returncode == 0) == ok, result.stderr
        if ok:
            return Path(result.stdout.decode().strip())
        return None

    first = send("设计稿.png")
    other = send("设计稿.png")
    assert first != other
    for item in (first, other):
        assert item.read_bytes() == payload
        assert item.parent.parent == home / ".panetide" / "tmp" / "uploads" / chat
        assert item.stat().st_mode & 0o077 == 0
        assert item.parent.stat().st_mode & 0o077 == 0
    send("partial.png", len(payload) + 1, False)
    send("../outside", ok=False)
    send(".", ok=False)
    send(str(home / "bad"), ok=False)
    send("too-large", 32 * 1024 * 1024 + 1, False)
    send("negative", -1, False)
    assert len(list(first.parent.parent.iterdir())) == 2
    chat = str(uuid.uuid4())
    (first.parent.parent.parent / chat).symlink_to(home)
    send("symlink", ok=False)
    assert not (home / "bad").exists()
    import time

    sys.path.insert(0, str(helper.parent))
    from cleanup import expire_uploads

    os.environ.update(HOME=str(home), TMUX_TMPDIR=str(home))
    old = time.time() - 90000
    for item in (first, first.parent):
        os.utime(item, (old, old))
    session = first.parent.parent.name
    socket = home / f"tmux-{os.getuid()}" / ("panetide-r" + uuid.UUID(session).hex)
    socket.parent.mkdir()
    socket.touch()
    expire_uploads()
    assert first.exists()
    socket.unlink()
    (first.parent.parent.parent / ".sweep").unlink()
    expire_uploads()
    assert not first.exists() and other.exists()
    other.unlink()
    other.symlink_to(helper)
    expire_uploads(session)
    assert other.is_symlink()
    other.unlink()
    other.write_bytes(payload)
    expire_uploads(session)
    assert not other.exists() and helper.exists()
