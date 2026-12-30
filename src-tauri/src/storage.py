"""Run via the authenticated SSH host. No RPC accepts a filesystem path."""

import contextlib
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path

req = json.load(sys.stdin)
user = req["account"]
action = req["action"]
if not re.fullmatch(r"[\w-]+", user) or action not in ("stat", "clean", "remove"):
    sys.exit("存储请求无效")
root = Path.home() / ".panetide"
with contextlib.ExitStack() as stack:

    def directory(name, parent=None, optional=False):
        try:
            fd = os.open(
                name, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent
            )
        except FileNotFoundError:
            if optional:
                return None
            raise
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            sys.exit("存储目录权限异常")
        return fd

    def regular(folder, name):
        info = os.stat(name, dir_fd=folder, follow_symlinks=False)
        return (
            info
            if stat.S_ISREG(info.st_mode)
            and info.st_uid == os.getuid()
            and info.st_nlink == 1
            else None
        )

    def read(folder, name, limit):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        with os.fdopen(fd, "rb") as f:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                sys.exit("文件类型异常")
            return f.read(limit + 1)

    base = directory(root)
    users = directory("users", base)
    folder = directory(user, users)
    fcntl.flock(folder, fcntl.LOCK_EX)
    profile = json.loads(read(folder, "profile.json", 4000000))
    if profile.get("account") != user or not any(
        d.get("route") == req["owner"] for d in profile.get("devices", [])
    ):
        sys.exit("账号已变化，请重连")
    shared = os.listdir(users) != [user] or "profiles" in os.listdir(base)
    if action == "remove" and (
        shared or req["version"] != profile["version"] or len(profile["devices"]) > 1
    ):
        sys.exit("仍有其他账户、关联设备或配置变化，已保留共享组件")
    total = cached = runtime = 0
    for name in set(os.listdir(folder)) & {"profile.json", "index.db"}:
        info = regular(folder, name)
        if info:
            total += info.st_size
    for kind, pattern in (
        ("cache", r"(?:models|version|quota|menu)-[a-f0-9]{64}\.json"),
        ("runtime", r"[a-f0-9]{64}\.py"),
    ):
        fd = directory(kind, base, True)
        if fd is None:
            continue
        for name in os.listdir(fd):
            if not re.fullmatch(pattern, name):
                continue
            info = regular(fd, name)
            if not info:
                continue
            if kind == "runtime":
                if info.st_size > 1024 * 1024:
                    continue
                blob = read(fd, name, 1024 * 1024)
                if (
                    not blob.startswith(b"import sys,base64\nsys.argv.append(")
                    or hashlib.sha256(blob).hexdigest() != name[:-3]
                ):
                    continue
            if not shared and (
                (action == "clean" and kind == "cache")
                or (action == "remove" and kind == "runtime")
            ):
                if os.path.samestat(info, regular(fd, name)):
                    os.unlink(name, dir_fd=fd)
            elif not shared:
                total += info.st_size
                if kind == "cache":
                    cached += info.st_size
                else:
                    runtime += info.st_size
    print(
        json.dumps(
            dict(
                path=str(root),
                bytes=total,
                cache=cached,
                runtime=runtime,
                shared=shared,
            )
        )
    )
