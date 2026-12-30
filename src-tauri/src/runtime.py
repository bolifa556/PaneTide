"""Check or populate the per-user cache. Only PaneTide's client supplies programs."""

import hashlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path

# In the SSH bundle these functions are already defined in the prelude.
if __name__ == "__main__" and "catalog_snapshot" not in globals():
    from catalog import catalog_snapshot


def private(path):
    path.mkdir(mode=0o700, exist_ok=True)
    if path.is_symlink() or path.stat().st_uid != os.getuid() or not path.is_dir():
        sys.exit("无法确认 PaneTide 目录归属，请检查 " + str(path))
    return path


def retire_bundles(cache, current):
    """Only expire intact, content-addressed launchers after a multi-client grace period."""
    cutoff = time.time() - 7 * 86400
    for entry in cache.glob("*.py"):
        try:
            if entry == current or len(entry.stem) != 64 or entry.is_symlink():
                continue
            info = entry.stat()
            if (
                not entry.is_file()
                or info.st_uid != os.getuid()
                or info.st_nlink != 1
                or info.st_size >= 1048576
                or max(info.st_mtime, info.st_atime) > cutoff
            ):
                continue
            blob = entry.read_bytes()
            if (
                blob.startswith(b"import sys,base64\nsys.argv.append(")
                and hashlib.sha256(blob).hexdigest() == entry.stem
                and os.path.samestat(info, entry.lstat())
            ):
                entry.unlink()
        except OSError:
            continue


os.umask(0o077)
digest = sys.argv[1]
home = Path.home()
cache = private(private(home / ".panetide") / "runtime")
path = cache / (digest + ".py")
if sys.argv[2] == "install":
    data = sys.stdin.buffer.read(1024 * 1024)
    if hashlib.sha256(data).hexdigest() != digest:
        sys.exit("启动文件校验失败，请重新连接")
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)
    retire_bundles(cache, path)
    print("ok")
else:
    if not sys.argv[2].startswith("user-"):
        sys.exit("无效的启动请求")
    account = sys.argv[2][5:]
    if not account or not all(c.isalnum() or c in "-_" for c in account):
        sys.exit("账号名无效")
    if "expire_uploads" in globals():
        expire_uploads()  # noqa: F821
    personal = private(private(private(home / "PaneTide") / account) / "workspace")
    ready = (
        path.is_file()
        and not path.is_symlink()
        and path.stat().st_size < 1024 * 1024
        and hashlib.sha256(path.read_bytes()).hexdigest() == digest
    )
    if ready:
        retire_bundles(cache, path)
    reply = {"ready": ready, "personal": str(personal)}
    if len(sys.argv) > 3 and sys.argv[3]:
        reply["catalog"] = catalog_snapshot(sys.argv[3])
    print(json.dumps(reply))
