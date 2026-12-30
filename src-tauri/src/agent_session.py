"""Open only the native session bound to this PaneTide chat. No transcript copies."""

import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import uuid


def _opencode_session(exe, cwd):
    # The CLI owns the database. ACP creates an empty session without a prompt.
    import selectors
    import time

    with (
        subprocess.Popen(
            [exe, "acp"],
            cwd=cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        ) as child,
        selectors.DefaultSelector() as selector,
    ):
        try:
            selector.register(child.stdout, selectors.EVENT_READ)
            deadline = time.monotonic() + 12
            pending = b""
            for seq, method, params in (
                (1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}}),
                (2, "session/new", {"cwd": cwd, "mcpServers": []}),
            ):
                request = dict(jsonrpc="2.0", id=seq, method=method, params=params)
                child.stdin.write(json.dumps(request).encode() + b"\n")
                while time.monotonic() < deadline:
                    if b"\n" not in pending:
                        if not selector.select(max(0, deadline - time.monotonic())):
                            raise TimeoutError
                        block = os.read(child.stdout.fileno(), 65536)
                        if not block or len(pending) + len(block) > 1048576:
                            raise ValueError
                        pending += block
                        continue
                    line, pending = pending.split(b"\n", 1)
                    msg = json.loads(line)
                    if msg.get("id") == seq and "method" not in msg:
                        result = msg["result"]
                        break
                else:
                    raise TimeoutError
            return result["sessionId"]
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=0.4)
            except subprocess.TimeoutExpired:
                child.kill()


def _agent_key(chat, kind="opencode"):
    catalog = globals().get("PT_AGENTS") or json.loads(
        pathlib.Path(__file__).with_name("agent-registry.json").read_text()
    )
    if catalog.get(kind, {}).get("protocol") != "acp":
        raise ValueError("未知 Agent")
    return (
        pathlib.Path.home()
        / ".panetide"
        / "runtime"
        / (kind + "-" + str(uuid.UUID(chat)))
    )


def agent_command(params):
    exe, cwd = params["executable"], params["cwd"]
    args = ["/usr/bin/env", exe]
    kind = params.get("agent")
    if kind not in ("claude", "opencode"):
        return args
    chat = str(uuid.UUID(params["id"]))

    def query(flag):
        return subprocess.run(
            [exe, flag],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            timeout=8,
            check=True,
        ).stdout

    try:
        if kind == "opencode":
            key = _agent_key(chat)
            if key.is_symlink() or key.parent.is_symlink():
                raise ValueError
            if key.exists():
                if not key.is_file() or key.stat().st_size > 128:
                    raise ValueError
                session = key.read_text()
            else:
                flags = query("--help")
                if "--session" not in flags or " acp " not in flags:
                    return args
                session = _opencode_session(exe, cwd)
                if not re.fullmatch(r"ses_[a-zA-Z0-9_-]{8,100}", session):
                    raise ValueError
                with tempfile.NamedTemporaryFile(
                    "w", dir=key.parent, delete=False
                ) as tmp:
                    tmp.write(session)
                try:
                    os.link(tmp.name, key)
                finally:
                    os.unlink(tmp.name)
            if not re.fullmatch(r"ses_[a-zA-Z0-9_-]{8,100}", session):
                raise ValueError
            return args + ["--session", session]
        flags = query("--help")
        if "--session-id" not in flags or "--resume" not in flags:
            return args
        root = pathlib.Path(
            os.environ.get("CLAUDE_CONFIG_DIR", pathlib.Path.home() / ".claude")
        )
        exists = any(
            f.is_file() and not f.is_symlink()
            for f in (root / "projects").glob("*/" + chat + ".jsonl")
        )
        return args + ["--resume" if exists else "--session-id", chat]
    except (
        OSError,
        ValueError,
        KeyError,
        subprocess.SubprocessError,
        TypeError,
        AttributeError,
    ):
        sys.exit("无法确认原生会话，请检查 Agent 版本、登录状态和工作目录。")


def native_titles(kind, exe, chats):
    """Explicit refresh only. No transcript scanning, no index entries for unowned IDs."""
    import time

    allowed = {str(uuid.UUID(chat)): cwd for chat, cwd in chats.items()}
    out = {}
    deadline = time.monotonic() + 10

    def add(key, title):
        if key in allowed and isinstance(title, str) and title.strip():
            out[key] = " ".join(title.split())[:72]

    def query(cwd, *args):
        return subprocess.run(
            [exe, *args],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            errors="replace",
            check=True,
            timeout=max(0.01, deadline - time.monotonic()),
        ).stdout

    if kind == "claude":
        root = pathlib.Path(
            os.environ.get("CLAUDE_CONFIG_DIR", pathlib.Path.home() / ".claude")
        )
        for path in (root / "projects").glob("*/sessions-index.json"):
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 4194304:
                continue
            for item in json.loads(path.read_bytes()).get("entries", []):
                add(
                    item.get("sessionId"),
                    item.get("customTitle") or item.get("summary"),
                )
    elif kind == "opencode":
        entries = {}
        for chat in allowed:
            path = _agent_key(chat)
            if not path.is_symlink() and path.is_file() and path.stat().st_size <= 128:
                entries[path.read_text()] = chat
        if entries:
            for item in json.loads(
                query(None, "--standalone", "session", "list", "--format", "json")
            ):
                add(entries.get(item["id"]), item.get("title"))
    return out


if __name__ == "__main__" and len(sys.argv) > 1 and sys.argv[1] == "native-titles":
    try:
        print(json.dumps(native_titles(**json.load(sys.stdin)), ensure_ascii=False))
    except (
        OSError,
        ValueError,
        subprocess.SubprocessError,
        KeyError,
        TypeError,
        AttributeError,
    ):
        sys.exit("无法读取 Agent 会话索引，请检查程序版本和登录状态。")
    sys.exit(0)
