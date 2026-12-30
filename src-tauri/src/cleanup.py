"""Remove only PaneTide upload copies. Never recurse into user content."""

import contextlib
import hashlib
import os
import stat
import time
import uuid


@contextlib.contextmanager
def _private_dir(path, parent=None):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError
        yield fd
    finally:
        os.close(fd)


def _captures(directory, cutoff):
    with contextlib.suppress(OSError):
        with _private_dir("captures", directory) as folder:
            for name in os.listdir(folder):
                if name.startswith("capture-") and name.endswith(".jpg"):
                    info = os.stat(name, dir_fd=folder, follow_symlinks=False)
                    if (
                        info.st_uid == os.getuid()
                        and stat.S_ISREG(info.st_mode)
                        and info.st_nlink == 1
                        and info.st_mtime <= cutoff
                    ):
                        os.unlink(name, dir_fd=folder)
        os.rmdir("captures", dir_fd=directory)


def expire_captures(chat):
    with contextlib.suppress(OSError, ValueError):
        with (
            _private_dir(os.path.expanduser("~/.panetide")) as base,
            _private_dir("tmp", base) as tmp,
            _private_dir("uploads", tmp) as root,
            _private_dir(str(uuid.UUID(chat)), root) as directory,
        ):
            _captures(directory, time.time())


def _expire_files(parent, chat, cutoff):
    with _private_dir(chat, parent) as directory:
        _captures(directory, cutoff)
        for entry in os.listdir(directory):
            if not entry.startswith("pt-") or len(entry) != 44:
                continue
            try:
                with _private_dir(entry, directory) as folder:
                    names = os.listdir(folder)
                    if len(names) > 1 or os.fstat(folder).st_mtime > cutoff:
                        continue
                    if names:
                        name = names[0]
                        if not entry.endswith(
                            hashlib.sha256(name.encode()).hexdigest()[:16]
                        ):
                            continue
                        info = os.stat(name, dir_fd=folder, follow_symlinks=False)
                        if (
                            not stat.S_ISREG(info.st_mode)
                            or info.st_uid != os.getuid()
                            or info.st_mtime > cutoff
                            or info.st_nlink != 1
                        ):
                            continue
                        os.unlink(name, dir_fd=folder)
                os.rmdir(entry, dir_fd=directory)
            except OSError:
                continue
    os.rmdir(chat, dir_fd=parent)


def expire_uploads(deleted=None):
    now = time.time()
    try:
        with contextlib.ExitStack() as handles:
            base = handles.enter_context(
                _private_dir(os.path.expanduser("~/.panetide"))
            )
            tmp = handles.enter_context(_private_dir("tmp", base))
            root = handles.enter_context(_private_dir("uploads", tmp))
            if not deleted:
                # One sweep per hour even if many panes reconnect together.
                stamp = os.open(
                    ".sweep",
                    os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                    0o600,
                    dir_fd=root,
                )
                try:
                    info = os.fstat(stamp)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        return
                    if info.st_size and 0 <= now - info.st_mtime < 3600:
                        return
                    os.write(stamp, b"1")
                finally:
                    os.close(stamp)
            sockets = os.path.join(
                os.getenv("TMUX_TMPDIR") or "/tmp", f"tmux-{os.getuid()}"
            )
            for chat in [deleted] if deleted else os.listdir(root):
                try:
                    key = uuid.UUID(chat)
                    if str(key) != chat:
                        continue
                    try:
                        os.lstat(os.path.join(sockets, "panetide-r" + key.hex))
                        continue
                    except FileNotFoundError:
                        pass
                    _expire_files(root, chat, now if deleted else now - 86400)
                except (ValueError, OSError):
                    continue
    except OSError:
        pass
