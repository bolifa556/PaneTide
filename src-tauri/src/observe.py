"""One pass over this account's detached tmux sockets. Never infer idleness from silence."""

import base64
import errno
import gzip
import json
import os
import re
import socket
import stat
import subprocess
import sys
import uuid
from pathlib import Path

# In the SSH bundle these functions are already defined in the prelude.
if __name__ == "__main__" and "catalog_snapshot" not in globals():
    from catalog import catalog_snapshot, shared_catalog
    from history import native_inputs
    from server_scope import encode_snapshot, scoped_write, sync_snapshot


def query_status(socket_path, threads, packed, *, catalog=False, access_thread=None):
    # Query an existing official daemon only; never start one to inspect a terminal.
    try:
        path = Path(socket_path)
        st = path.lstat()
        if (
            not stat.S_ISSOCK(st.st_mode)
            or st.st_uid != os.getuid()
            or st.st_mode & 0o077
        ):
            return {}
        script = gzip.decompress(base64.b64decode(packed)).decode()
        result = subprocess.run(
            ["node", "--input-type=commonjs", "-e", script],
            input=json.dumps(
                {
                    "socket": socket_path,
                    "observe": list(threads),
                    "catalog": catalog,
                    "accessThread": access_thread,
                }
            )
            + "\n",
            capture_output=True,
            text=True,
            timeout=1.5 if access_thread else 7,
            check=True,
            env={k: v for k, v in os.environ.items() if not k.startswith("NODE_")},
        )
        data = json.loads(result.stdout)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}


def command(base, *args):
    try:
        return subprocess.check_output(
            [*base, *args],
            text=True,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            timeout=2,
        ).rstrip("\n")
    except (subprocess.SubprocessError, ValueError, OSError):
        return ""


def state(base, extra=()):
    fields = [
        "session_attached",
        "pane_dead",
        "pane_current_command",
        "cursor_x",
        "cursor_y",
        "@panetide_thread",
        "@panetide_socket",
        "@panetide_handoff",
        "@panetide_owner",
        "pane_pid",
        "pane_in_mode",
        *extra,
    ]
    line = command(
        base, "display-message", "-p", "|".join("#{" + key + "}" for key in fields)
    )
    info = dict(zip(fields, line.split("|")))
    if len(info) != len(fields):
        return None
    return info


def input_history(request):
    chat = str(uuid.UUID(request["chat"]))
    base = ["tmux", "-L", "panetide-r" + uuid.UUID(chat).hex, "-f", "/dev/null"]
    before = state(base)
    if (
        not before
        or before["@panetide_owner"] != request["owner"]
        or before["session_attached"] != "1"
        or before["pane_dead"] != "0"
        or before["@panetide_handoff"]
        or not before["@panetide_thread"]
        or (request.get("thread") and request["thread"] != before["@panetide_thread"])
    ):
        return None
    result = native_inputs(chat, before["@panetide_thread"])
    after = state(base)
    if not after or any(
        after[key] != before[key]
        for key in (
            "@panetide_owner",
            "@panetide_thread",
            "@panetide_handoff",
            "pane_pid",
            "session_attached",
            "pane_dead",
        )
    ):
        return None
    return result


def scrollback(request):
    """Read complete physical lines *above* the live screen without entering copy mode."""
    name = "panetide-r" + uuid.UUID(request["chat"]).hex
    base = ["tmux", "-L", name, "-f", "/dev/null"]
    fields = ("history_size", "pane_width")
    before = state(base, fields)
    if (
        not before
        or before["@panetide_owner"] != request["owner"]
        or not before["@panetide_thread"]
        or (request.get("thread") and before["@panetide_thread"] != request["thread"])
        or before["pane_width"] != str(request["cols"])
        or before["session_attached"] != "1"
        or before["pane_dead"] != "0"
        or before["pane_in_mode"] != "0"
        or before["@panetide_handoff"]
    ):
        return None
    count = int(before["history_size"])
    if count == 0:
        return []
    if not 0 < count <= 5000:
        return None
    # -p writes only to stdout. Never copy to a tmux buffer or local file.
    raw = subprocess.check_output(
        [*base, "capture-pane", "-p", "-e", "-S", str(-count), "-E", "-1"],
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        timeout=2,
    )
    rows = raw.decode().removesuffix("\n").split("\n")
    after = state(base, fields)
    if (
        len(rows) != count
        or not after
        or any(
            before[key] != after[key]
            for key in (
                "@panetide_owner",
                "@panetide_thread",
                "@panetide_handoff",
                "pane_pid",
                "pane_width",
                "pane_dead",
                "session_attached",
                "pane_in_mode",
                "history_size",
            )
        )
    ):
        return None
    return rows


def clear_socket(path):
    try:
        entry = path.lstat()
        if entry.st_uid != os.getuid() or not stat.S_ISSOCK(entry.st_mode):
            return
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(0.1)
            if sock.connect_ex(str(path)) == errno.ECONNREFUSED and os.path.samestat(
                entry, path.lstat()
            ):
                path.unlink()
                return True
    except OSError:
        pass
    return False


def observe(request, packed):
    directory = Path(os.getenv("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}"
    if (
        not directory.is_dir()
        or directory.is_symlink()
        or directory.stat().st_uid != os.getuid()
    ):
        return {}
    result = {}
    found = {}
    sockets = {}
    for key, chat in request.items():
        uid = uuid.UUID(key)
        name = "panetide-r" + uid.hex
        path = directory / name
        if not path.is_socket() or path.is_symlink():
            continue
        base = ["tmux", "-L", name, "-f", "/dev/null"]
        info = state(base)
        if not info:
            # A socket can outlive its listener. A timed-out lookup is not proof
            # that the conversation has ended.
            if not clear_socket(path):
                result[key] = "unknown"
            continue
        if info["@panetide_owner"] != chat.get("route"):
            result[key] = "other" if info["session_attached"] != "0" else "detached"
            continue
        if info["pane_dead"] != "0":
            result[key] = "failed"
            continue
        thread = info["@panetide_thread"]
        if not thread or (chat.get("thread") and chat["thread"] != thread):
            result[key] = "unknown"
            continue
        if not re.fullmatch(r"[a-f0-9-]{36}", thread):
            continue
        found[key] = thread
        sockets.setdefault(info["@panetide_socket"], set()).add(thread)
    if not found:
        return result
    statuses = {}
    for sock, threads in list(sockets.items())[:2]:
        statuses.update(query_status(sock, threads, packed))
    for key, thread in found.items():
        result[key] = statuses.get(thread, "unknown")
    return result


if __name__ == "__main__" and sys.argv[1] == "inputs":
    print(json.dumps(input_history(json.load(sys.stdin)), ensure_ascii=False))
    sys.exit(0)


if __name__ == "__main__" and sys.argv[1] == "scrollback":
    data = json.dumps(scrollback(json.load(sys.stdin)), ensure_ascii=False)
    # Keep complete rows nearest the live screen within the SSH response limit.
    if len(data.encode()) >= 3_900_000:
        rows = json.loads(data)
        size = 2
        for index in range(len(rows) - 1, -1, -1):
            size += len(json.dumps(rows[index], ensure_ascii=False).encode()) + 2
            if size >= 3_900_000:
                data = json.dumps(rows[index + 1 :], ensure_ascii=False)
                break
    print(data)
    sys.exit(0)

if __name__ == "__main__" and sys.argv[1] == "observe":
    print(json.dumps(observe(json.load(sys.stdin), sys.argv[2])))
    sys.exit(0)

if __name__ == "__main__" and sys.argv[1] == "native-edit":
    try:
        print(json.dumps(scoped_write(json.load(sys.stdin))))
    except (RuntimeError, ValueError, OSError, TimeoutError) as err:
        sys.exit(str(err) or "Codex 同步超时")
    sys.exit(0)

if __name__ == "__main__" and sys.argv[1] == "sync":
    request = json.load(sys.stdin)
    result = sync_snapshot(request)
    if result.get("retry"):
        print(json.dumps(result))
        sys.exit(0)
    change = (
        request.get("codex")
        and not ("public_provider" in globals() and public_provider(request["codex"]))  # noqa: F821 - bundled catalog
        and catalog_snapshot(  # noqa: F821
            request["codex"], request.get("revision")
        )
    )
    if change:
        result["catalog"] = change
    print(encode_snapshot(result))
    sys.exit(0)

if __name__ == "__main__" and sys.argv[1] == "catalog":
    request = json.load(sys.stdin)
    target = "r" + uuid.UUID(request["chat"]).hex
    info = state(["tmux", "-L", "panetide-" + target, "-f", "/dev/null"])
    if not info or info["@panetide_owner"] != request["owner"]:
        sys.exit("请先连接当前终端")
    result = shared_catalog(
        request["codex"],
        lambda: query_status(info["@panetide_socket"], [], sys.argv[2], catalog=True),
    )
    print(json.dumps(result))
    sys.exit(0)
