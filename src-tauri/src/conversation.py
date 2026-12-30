"""Short-lived, private binding shared by structured sessions and pt."""

import fcntl
import json
import os
import pathlib
import stat
import sys
import uuid


def conversation_file(chat):
    return (
        pathlib.Path.home()
        / ".panetide"
        / "locks"
        / ("live-" + uuid.UUID(str(chat)).hex)
    )


def live_binding(chat):
    path = conversation_file(chat)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd) as source:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_size > 8192
        ):
            raise ValueError("会话绑定无效")
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            data = json.load(source)
            if path.stat().st_ino != info.st_ino:
                raise ValueError("会话已切换")
            return data
        return None


def serve_conversation(params, lease_path, lock, session):
    import select
    import tempfile

    params["generation"] = uuid.uuid4().hex
    companion_path = lease_path.with_name("side-" + params["generation"])
    params["companionPath"] = str(companion_path)
    with tempfile.NamedTemporaryFile(
        mode="w", dir=lease_path.parent, delete=False
    ) as lease:
        fcntl.flock(lease, fcntl.LOCK_EX)
        try:
            json.dump(
                {
                    "owner": str(uuid.UUID(params["owner"])),
                    "generation": params["generation"],
                },
                lease,
            )
            lease.flush()
            os.replace(lease.name, lease_path)
            os.close(lock)
            if params.get("executable"):
                try:
                    serve_acp(params)  # noqa: F821 - supplied by the SSH runtime bundle
                except PermissionError:
                    sys.exit(86)
                except TimeoutError:
                    sys.exit(74)
                except (ValueError, KeyError, TypeError, OSError):
                    sys.exit(75)
                return
            with session as native:
                child = params["helper"]
                print(
                    json.dumps(
                        {
                            "type": "ready",
                            "thread": native,
                            "access": params.get("initialAccess"),
                        }
                    ),
                    flush=True,
                )
                while True:
                    inputs = select.select([0, child.stdout], [], [])[0]
                    for source in inputs:
                        data = os.read(
                            source if source == 0 else source.fileno(), 65536
                        )
                        if not data:
                            return
                        if source == 0:
                            view = memoryview(data)
                            while view:
                                written = child.stdin.write(view)
                                if not written:
                                    return
                                view = view[written:]
                        else:
                            sys.stdout.buffer.write(data)
                            sys.stdout.buffer.flush()
        finally:
            companion_path.unlink(missing_ok=True)
            if "expire_captures" in globals():
                expire_captures(params["id"])  # noqa: F821
            companion_path.with_suffix(".tmp").unlink(missing_ok=True)
            for path in (pathlib.Path(lease.name), lease_path):
                try:
                    if path.lstat().st_ino == os.fstat(lease.fileno()).st_ino:
                        path.unlink()
                except FileNotFoundError:
                    pass
