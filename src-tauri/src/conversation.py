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
                raise ValueError("会话已切换") from None
            return data
        return None


def transfer_socket(chat, generation):
    token = uuid.UUID(generation).hex
    return conversation_file(chat).with_name("handoff-" + token)


def transfer_status(chat, binding, claim=False):
    import socket

    if not binding.get("transfer"):
        return "unsupported"
    path = transfer_socket(chat, binding["generation"])
    try:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(0.65)
            client.connect(str(path))
            client.sendall(b"c" if claim else b"s")
            return {b"b": "busy", b"i": "idle", b"y": "released"}.get(
                client.recv(1), "unsupported"
            )
    except OSError:
        return "unsupported"


def await_transfer(params, binding, lock, position):
    """Wait on this read-only SSH channel. Never hold startup while waiting.
    A claim is bound to the observed generation and checked again in the
    writer's own event loop before it releases the original subscription.
    """
    import select
    import time

    def state(status):
        print(
            json.dumps(
                dict(
                    type="lease",
                    state=status,
                    ownerDevice=binding.get("device") or binding.get("owner"),
                )
            ),
            flush=True,
        )

    chat = params["id"]
    previous = None
    fcntl.lockf(lock, fcntl.LOCK_UN, 1, position)
    while True:
        if live_binding(chat) != binding:
            state("closed")
            sys.exit(72)
        current = transfer_status(chat, binding)
        if current != previous:
            state(current)
            previous = current
        if not select.select([0], [], [], 3 if current == "busy" else 8)[0]:
            continue
        line = sys.stdin.buffer.readline(8192)
        if not line:
            sys.exit(0)
        if not line.endswith(b"\n"):
            sys.exit(72)
        if json.loads(line).get("op") != "claim":
            continue
        fcntl.lockf(lock, fcntl.LOCK_EX, 1, position)
        if live_binding(chat) != binding:
            state("closed")
            sys.exit(72)
        if transfer_status(chat, binding, True) == "released":
            deadline = time.monotonic() + 4
            while live_binding(chat):
                if time.monotonic() >= deadline:
                    sys.exit(72)
                time.sleep(0.05)
            params["restoreOnly"] = True
            print(json.dumps(dict(type="acquired")), flush=True)
            return
        fcntl.lockf(lock, fcntl.LOCK_UN, 1, position)
        previous = None


def serve_conversation(params, lease_path, lock, session):
    import select
    import tempfile

    params["generation"] = uuid.uuid4().hex
    companion_path = lease_path.with_name("side-" + params["generation"])
    params["companionPath"] = str(companion_path)
    endpoint = transfer_socket(params["id"], params["generation"])
    allow = params.get("canClaim") and len(os.fsencode(endpoint)) < 104
    if allow:
        params["transferPath"] = str(endpoint)
    with tempfile.NamedTemporaryFile(
        mode="w", dir=lease_path.parent, delete=False
    ) as lease:
        fcntl.flock(lease, fcntl.LOCK_EX)
        try:
            json.dump(
                {
                    "owner": str(uuid.UUID(params["owner"])),
                    "device": params.get("viewer", params.get("device")),
                    "generation": params["generation"],
                    "transfer": bool(allow),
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
            if allow:
                endpoint.unlink(missing_ok=True)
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
