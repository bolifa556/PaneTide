"""Install our shared device CLI atomically without changing shell startup files."""

import errno
import fcntl
import os
import socket
import stat
import sys
import tempfile
from pathlib import Path

base = Path.home() / ".panetide"
directory = base / "bin"
os.umask(0o077)
removing = sys.argv[1:2] == ["remove"]
preparing = sys.argv[1:2] == ["prepare"]


def retire(route):
    """Only retire a disconnected endpoint from this device, under the directory lock."""
    if len(route) != 32 or not all(c in "0123456789abcdef" for c in route):
        sys.exit("无效的设备连接")
    path = base / f"d-{route}.sock"
    try:
        saved = path.lstat()
        if not stat.S_ISSOCK(saved.st_mode) or saved.st_uid != os.getuid():
            return False
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(0.2)
            if probe.connect_ex(str(path)) not in (errno.ENOENT, errno.ECONNREFUSED):
                return False
        if not os.path.samestat(saved, path.lstat()):
            return False
        path.unlink()
    except FileNotFoundError:
        pass
    except OSError:
        return False
    return True


for path in (base, directory):
    if removing and not path.exists():
        sys.exit(0)
    if not removing:
        path.mkdir(exist_ok=True)
    if (
        path.is_symlink()
        or path.stat().st_uid != os.getuid()
        or path.stat().st_mode & 0o022
    ):
        sys.exit("Unsafe CLI directory")
    if path == base:
        # Serialize different clients using the existing directory, no lockfile.
        lock = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        fcntl.flock(lock, fcntl.LOCK_EX)
        if preparing:
            if not retire(sys.argv[2]):
                sys.exit("回连路径正被使用，请断开原连接后重试")
            if len(sys.argv) == 4:
                # The previous session may still be finishing. Leave it alone.
                retire(sys.argv[3])
            sys.exit(0)
        if removing and len(sys.argv) == 3 and not retire(sys.argv[2]):
            sys.exit(0)
target = directory / "panetide"
alias = directory / "pt"
if os.path.lexists(alias) and (
    not alias.is_symlink() or os.readlink(alias) != "panetide"
):
    sys.exit("Unexpected file at PaneTide pt path")
data = sys.stdin.buffer.read()
marker = b'#!/usr/bin/env python3\n"""PaneTide CLI.'
if target.is_symlink() or (
    target.exists() and not target.read_bytes().startswith(marker)
):
    sys.exit("Unexpected file at PaneTide CLI path")
if not data.startswith(marker):
    sys.exit("Missing CLI")
if removing:
    # OpenSSH can leave a filesystem socket after cancel/exit. Never unlink
    # another desktop's socket. A live or ambiguous route keeps the helper.
    for path in base.glob("d-*.sock"):
        if path.is_symlink() or not path.is_socket():
            sys.exit(0)
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(0.2)
            if probe.connect_ex(str(path)) not in (errno.ENOENT, errno.ECONNREFUSED):
                sys.exit(0)
    if target.is_file() and target.read_bytes() == data:
        alias.unlink(missing_ok=True)
        target.unlink()
        try:
            directory.rmdir()
        except OSError:
            pass
    sys.exit(0)
if not target.exists() or target.read_bytes() != data or not os.access(target, os.X_OK):
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as output:
        output.write(data)
        os.fchmod(output.fileno(), 0o700)
    os.replace(output.name, target)

if not alias.is_symlink():
    try:
        alias.symlink_to("panetide")
    except FileExistsError:
        if not alias.is_symlink() or os.readlink(alias) != "panetide":
            raise
