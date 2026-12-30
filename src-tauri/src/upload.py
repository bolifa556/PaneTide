"""Read an exact-length upload from SSH stdin into a private, unique directory."""

import os
import pathlib
import sys
import hashlib
import uuid

os.umask(0o077)
chat, name, count = sys.argv[1:]
if (
    not name.strip(".")
    or len(name.encode()) > 255
    or not all(c.isalnum() or c in "-_." for c in name)
    or not count.isdecimal()
    or int(count) > 32 * 1024 * 1024
):
    sys.exit("无效的附件名称或大小")
root = pathlib.Path.home()
for part in (".panetide", "tmp", "uploads", str(uuid.UUID(chat))):
    root = root / part
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.getuid():
        sys.exit("附件目录不可用")
folder = root / (
    "pt-" + uuid.uuid4().hex[:24] + "-" + hashlib.sha256(name.encode()).hexdigest()[:16]
)
folder.mkdir(mode=0o700)
path = folder / name
created = False
try:
    with path.open("xb") as out:
        created = True
        remaining = int(count)
        while remaining:
            data = sys.stdin.buffer.read(min(remaining, 65536))
            if not data:
                raise EOFError
            out.write(data)
            remaining -= len(data)
except (EOFError, OSError):
    if created:
        path.unlink(missing_ok=True)
    folder.rmdir()
    sys.exit("附件传输未完成")
print(path)
