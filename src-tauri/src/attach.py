# The SSH invocation owns either a framed conversation or a tmux attachment.
import base64
import contextlib
import errno
import fcntl
import json
import os
import pathlib
import shutil
import socket
import stat
import subprocess
import sys
import time
import uuid

# The desktop prepends history.py and prepare.py for the SSH invocation.

params = json.loads(base64.b64decode(sys.argv[1]))
os.umask(0o077)
target = "r" + uuid.UUID(params["id"]).hex
base = ["tmux", "-L", "panetide-" + target, "-f", "/dev/null"]


def run(*args):
    return subprocess.run(
        base + list(args),
        check=False,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )


def required(*args):
    result = run(*args)
    if result.returncode:
        print(result.stderr.strip() or "tmux operation failed", file=sys.stderr)
        sys.exit(73)
    return result.stdout.strip()


def attached():
    return run("list-clients", "-t", target, "-F", "#{client_pid}").stdout.strip()


def clear_stopped_socket():
    # Each PaneTide pane owns exactly one tmux server. Linux tmux can leave its listener
    # behind after kill-session. Never touch another chat, a symlink or a live listener.
    root = pathlib.Path(os.getenv("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}"
    path = root / ("panetide-" + target)
    try:
        if root.is_symlink() or root.stat().st_uid != os.getuid():
            return
        entry = path.lstat()
        if not stat.S_ISSOCK(entry.st_mode) or entry.st_uid != os.getuid():
            return
        for _ in range(6):
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(0.05)
                if probe.connect_ex(str(path)) == errno.ECONNREFUSED:
                    if os.path.samestat(entry, path.lstat()):
                        path.unlink()
                    return
            time.sleep(0.03)
    except OSError:
        pass


lockdir = pathlib.Path.home() / ".panetide" / "locks"
lockdir.mkdir(parents=True, exist_ok=True, mode=0o700)
# Lock only this chat's byte. Other chats must be free to boot in parallel.
lock = os.open(lockdir / "startup", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
fcntl.lockf(lock, fcntl.LOCK_EX, 1, int(target[1:9], 16))
structured = params.get("structured", False)
if "companion" in params:
    mapping = lockdir.parent / "threads" / str(uuid.UUID(params["id"]))
    if mapping.parent.is_symlink() or mapping.is_symlink() or not mapping.is_file():
        sys.exit("缺少可信的主对话关联")
    native = str(uuid.UUID(json.loads(mapping.read_text())["thread"]))
    if params.get("thread") and params["thread"] != native:
        sys.exit("主对话关联已变化")
    link(params["codex"], native, {"action": "delete", "child": params["companion"]})  # noqa: F821
    print("companion-deleted")
    sys.exit(0)
if "live_binding" in globals():
    # The startup lock prevents a new writer while our SSH channel drains.
    # A stale file by itself does not count as a live lease.
    deadline = time.monotonic() + 3
    while binding := live_binding(params["id"]):  # noqa: F821
        if not params.get("stop"):
            if (
                structured
                and binding.get("owner") == params.get("owner")
                and binding.get("device") == params.get("viewer", params.get("device"))
                and time.monotonic() < deadline
            ):
                time.sleep(0.06)
                continue
            if structured and params.get("canClaim") and binding.get("transfer"):
                await_transfer(params, binding, lock, int(target[1:9], 16))  # noqa: F821
                break
            sys.exit(72)
        if binding.get("owner") != params.get("owner"):
            sys.exit("此对话正在其他设备或窗口中使用，请先在那里关闭对话。")
        if time.monotonic() >= deadline:
            sys.exit("此对话仍在使用中，请先结束任务或移出工作区，再重试。")
        time.sleep(0.06)
exists = bool(shutil.which("tmux")) and run("has-session", "-t", target).returncode == 0
if structured and exists:
    sys.exit(72)
if params.get("watch"):
    if not exists:
        sys.exit("终端已关闭，请重新连接")
    os.environ["TERM"] = "xterm-256color"
    os.execvp(
        "tmux", base + ["attach-session", "-f", "read-only,ignore-size", "-t", target]
    )
owner = params["owner"]
device = params.get("device")
previous = params.get("previousRoute")
current = (
    run("show-options", "-qv", "-t", target, "@panetide_owner").stdout.strip()
    if exists
    else ""
)
same_owner = current == owner
if exists and device and not same_owner and not params.get("stop"):
    marker = run("show-options", "-qv", "-t", target, "@panetide_device").stdout.strip()
    # Bind the device to its route. Older clients may replace only the owner.
    # Legacy panes can be migrated only from this device's last known route.
    same_owner = bool(current) and (
        marker == f"{current}/{device}" if marker else current == previous
    )


def claiming():
    stamp = run("show-options", "-qv", "-t", target, "@panetide_handoff").stdout.strip()
    return stamp.isdigit() and 0 <= time.monotonic_ns() - int(stamp) < 1_000_000_000


if exists and not params["takeover"] and not same_owner and (attached() or claiming()):
    if params.get("stop"):
        sys.exit("此对话正在另一台设备上使用，请先确认接管。")
    print("PANETIDE_IN_USE", file=sys.stderr)
    sys.exit(72)
if params.get("stop"):
    checking = params.get("checkRemoval", False)
    deleting = checking or params.get("delete", False)
    mapping = lockdir.parent / "threads" / str(uuid.UUID(params["id"]))
    native = None
    is_acp = params.get("agent") in globals().get("ACP_ARGS", {})
    if deleting and params.get("native") and is_acp:
        if not params.get("structured") or exists:
            sys.exit("无法确认原生记录归属")
        binding_path = _agent_key(params["id"], params["agent"])  # noqa: F821
        try:
            saved = binding_path.lstat()
            if saved.st_uid != os.getuid() or saved.st_nlink != 1:
                raise ValueError
            acp_id = read_session(binding_path, params["agent"])  # noqa: F821
        except (OSError, ValueError):
            sys.exit("无法确认原生记录")
        delete_native_acp(params, acp_id)  # noqa: F821
        if not os.path.samestat(saved, binding_path.lstat()):
            sys.exit("对话关联已变化，已保留 PaneTide 记录")
    elif deleting and params.get("native"):
        if mapping.is_symlink() or mapping.parent.is_symlink():
            sys.exit("无法验证对话关联")
        if mapping.is_file():
            native = str(uuid.UUID(json.loads(mapping.read_text())["thread"]))
            if params.get("thread") and params["thread"] != native:
                sys.exit("原生对话编号不一致，已取消删除")
            if (
                exists
                and required("show-options", "-qv", "-t", target, "@panetide_thread")
                != native
            ):
                sys.exit("终端关联已改变，已取消删除")
        else:
            sys.exit("缺少会话映射，无法安全删除原生记录")
    if checking:
        if native:
            try:
                link(params["codex"], native, {"action": "delete", "checkOnly": True})  # noqa: F821
            except (RuntimeError, TimeoutError) as error:
                sys.exit(str(error))
        print("ready")
        sys.exit(0)
    if exists:
        required("kill-session", "-t", target)
    clear_stopped_socket()
    if deleting:
        if native:
            try:
                link(params["codex"], native, {"action": "delete"})  # noqa: F821
            except (RuntimeError, TimeoutError) as error:
                if "独立分支" in str(error):
                    sys.exit("独立分支仍在使用这段历史")
                if "仍在运行" in str(error) or "active writer" in str(error):
                    sys.exit(
                        "Codex 仍在使用此对话或侧聊，请结束任务或关闭占用窗口后重试。"
                    )
                sys.exit("原生记录删除未完成")
        if (
            not mapping.parent.is_symlink()
            and not mapping.is_symlink()
            and mapping.is_file()
        ):
            mapping.unlink()
        if is_acp:
            _agent_key(params["id"], params["agent"]).unlink(missing_ok=True)  # noqa: F821
        clear_terminal_folder(params["id"])  # noqa: F821
        expire_uploads(str(uuid.UUID(params["id"])))  # noqa: F821
        print("deleted")
    else:
        expire_uploads()  # noqa: F821
    sys.exit(0)
if exists and required("display-message", "-p", "-t", target, "#{pane_dead}") == "1":
    required("kill-session", "-t", target)
    exists = False
if not exists:
    if params.get("workspaceAccount"):
        account = params["workspaceAccount"]
        if not all(c.isalnum() or c in "-_" for c in account):
            sys.exit("无效账户")
        params["cwd"] = str(pathlib.Path.home() / "PaneTide" / account / "workspace")
    if not os.path.isdir(params["cwd"]):
        if structured:
            sys.exit(80)
        sys.exit("找不到工作目录，请恢复原目录后重新连接。")
    if "executable" in params:
        session = contextlib.nullcontext()
    else:
        thread = params.get("thread")
        if structured:
            thread = mapped_thread(params["id"], thread)  # noqa: F821 - supplied by the SSH runtime bundle
            if not thread and params.get("restoreOnly"):
                sys.exit(77)
        elif not thread and not params.get("fresh"):
            thread = mapped_thread(params["id"])  # noqa: F821
        context = params.get("context", "") if not thread else ""
        try:
            import tomllib

            config = (
                pathlib.Path(
                    os.getenv("CODEX_HOME", str(pathlib.Path.home() / ".codex"))
                )
                / "config.toml"
            )
            if not thread and config.is_file():
                pre = tomllib.loads(config.read_text()).get(
                    "developer_instructions", ""
                )
                if pre:
                    context = pre + "\n" + context
        except (ImportError, OSError, ValueError):
            pass
        session = subscription(params, thread, context)  # noqa: F821
    if structured:
        serve_conversation(params, conversation_file(params["id"]), lock, session)  # noqa: F821 - supplied by the SSH runtime bundle
        sys.exit(0)
    with session as native_id:
        args = (
            agent_command(params)  # noqa: F821
            if "executable" in params
            else tui_command(  # noqa: F821
                params["id"], native_id, params["codex"], params["daemonSocket"]
            )
        )
        if (
            params.get("agent") in globals().get("PT_AGENTS", {})
            and params["agent"] != "codex"
        ):
            args = [
                "/usr/bin/env",
                "PATH=" + tool_path(),  # noqa: F821 - supplied by the SSH runtime bundle
                "PANETIDE_TERMINAL=" + params["id"],
                *args,
            ]
        size = shutil.get_terminal_size((100, 30))
        # Passing argv as separate elements prevents tmux from evaluating a shell string.
        required(
            "new-session",
            "-d",
            "-s",
            target,
            "-x",
            str(size.columns),
            "-y",
            str(size.lines),
            "-c",
            params["cwd"],
            *args,
        )
        if native_id:
            # Preserve model and effort when narrow panes clip the right of the status row.
            required(
                "set-option",
                "-t",
                target,
                "set-titles-string",
                "PaneTide:#{pane_title}",
            )
            required("set-option", "-t", target, "set-titles", "on")
            required("set-option", "-t", target, "@panetide_thread", native_id)
            required(
                "set-option", "-t", target, "@panetide_socket", params["daemonSocket"]
            )
        required("set", "-g", "status", "off")
        required("set", "-as", "terminal-features", ",xterm-256color:RGB")
        required("set", "-s", "escape-time", "10")
        required("set", "-g", "history-limit", "5000")
        required("set", "-g", "set-clipboard", "off")
        required("set", "-g", "allow-rename", "off")
        required("set", "-g", "default-terminal", "tmux-256color")
        required("set-window-option", "-t", target, "remain-on-exit", "failed")
        # Keep the startup subscription alive until the native TUI is interactive.
        deadline = time.monotonic() + 23
        while "executable" not in params and time.monotonic() < deadline:
            pane = run("capture-pane", "-p", "-t", target)
            if pane.returncode or "Pane is dead" in pane.stdout:
                break
            if any(
                hint in pane.stdout
                for hint in (
                    "for agents",
                    "for commands",
                    "GPT-",
                    "Read Only ·",
                    "Workspace ·",
                    "Full Access ·",
                )
            ):
                break
            time.sleep(0.18)
if "codex" in params:
    access = params.get("initialAccess") if not exists else None
    if exists:
        # Ordinary reattachments use the native status row with no RPC.
        info = state(base)  # noqa: F821
        thread = (info or {}).get("@panetide_thread")
        if thread and thread == params.get("thread") and info["@panetide_socket"]:
            cfg = terminal_folder(params["id"]) / "config.toml"  # noqa: F821
            native_status = False
            with contextlib.suppress(OSError):
                if (
                    not cfg.is_symlink()
                    and cfg.is_file()
                    and cfg.stat().st_size < 16384
                ):
                    native_status = (
                        b'status_line = ["permissions", "approval-mode"'
                        in cfg.read_bytes()
                    )
            if not native_status:
                access = query_status(  # noqa: F821
                    info["@panetide_socket"], [], sys.argv[2], access_thread=thread
                ).get("access")
    if access in ("read", "full", "workspace", "ask", "auto", "custom"):
        # Display metadata only. Never place this in tmux input or the conversation.
        os.write(1, f"\x1b]8783;panetide-access={access}\x07".encode())
# A single route can detach and re-open a terminal. A delayed close for the
# first attachment must never end its replacement on the same route.
if params.get("channel"):
    required(
        "set-option",
        "-t",
        target,
        "@panetide_channel",
        str(uuid.UUID(params["channel"])),
    )
else:
    required("set-option", "-u", "-t", target, "@panetide_channel")
required("set-option", "-t", target, "@panetide_owner", owner)
if device:
    required("set-option", "-t", target, "@panetide_device", f"{owner}/{device}")
else:
    required("set-option", "-u", "-t", target, "@panetide_device")
# Cover the short gap between releasing the advisory lock at exec and tmux attaching.
required("set-option", "-t", target, "@panetide_handoff", str(time.monotonic_ns()))
# Use a fixed array index on our private tmux server to avoid appending
# another item on each reconnect. Older tmux may not support OSC 8 yet.
run("set", "-s", "terminal-features[99]", "xterm-256color:hyperlinks")
os.environ["TERM"] = "xterm-256color"
os.execvp(
    "tmux",
    base
    + [
        "attach-session",
        "-d",
        "-t",
        target,
        ";",
        "set-option",
        "-u",
        "-t",
        target,
        "@panetide_handoff",
    ],
)
