"""Prepare thread defaults on the native Codex daemon, over an SSH channel."""

import contextlib
import json
import os
import pathlib
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid


def tool_path():
    directory = str(pathlib.Path.home() / ".panetide" / "bin")
    existing = os.environ.get("PATH") or os.defpath
    return os.pathsep.join(dict.fromkeys([directory, *existing.split(os.pathsep)]))


def session_command(node, packed):
    # Linux limits individual exec arguments to about 128 KiB. Keep stdin
    # available for the framed protocol and decompress the signed-in client's
    # own bundled program only after exec.
    return [
        node,
        "--input-type=commonjs",
        "-e",
        "require('node:vm').runInThisContext(require('node:zlib').gunzipSync(Buffer.from(process.argv.pop(),'base64')).toString())",
        packed,
    ]


def private_socket(exe, request=None, *, start=True):
    published = (
        pathlib.Path(exe).is_symlink()
        and pathlib.Path(exe).resolve().name == "gateway.py"
    )

    def daemon(action):
        try:
            reply = subprocess.run(
                [exe, "app-server", "daemon", action],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=16 if published else 12,
                check=False,
            )
            if reply.returncode:
                # 0.180 exits 1 rather than returning a JSON state when the socket is absent.
                reason = reply.stderr.lower()
                if (
                    action == "version"
                    and b"connect" in reason
                    and (b"no such file" in reason or b"connection refused" in reason)
                ):
                    return {"status": "notRunning"}
                if published:
                    message = reply.stderr.decode(errors="replace").strip()
                    if message and message.isprintable() and len(message) <= 150:
                        sys.exit(message)
                reply.check_returncode()
            return json.loads(reply.stdout)
        except (subprocess.SubprocessError, ValueError, OSError):
            sys.exit("无法查询 Codex 本机后台，请检查服务器上的 Codex 版本与运行权限。")

    info = daemon("version")
    if start and info.get("status") in {"notRunning", "stopped"}:
        daemon("start")
        info = daemon("version")
    if info.get("status") != "running" or not info.get("socketPath"):
        sys.exit("服务器上已登录的 Codex 后台未就绪。")
    path = pathlib.Path(info["socketPath"]).resolve(strict=True)
    st = path.stat()
    if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        sys.exit("无法确认 Codex 的私有套接字。")
    if request is not None and info.get("environment"):
        request["executionEnvironment"] = info["environment"]
    return str(path)


def remember(chat, thread, created, test_owner):
    directory = pathlib.Path.home() / ".panetide" / "threads"
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    if directory.is_symlink() or directory.stat().st_uid != os.getuid():
        sys.exit("本机映射目录不可用。")
    path = directory / str(uuid.UUID(chat))
    if path.exists():
        if path.is_symlink() or json.loads(path.read_text()).get("thread") != thread:
            sys.exit("会话关联已变化，请同步历史后再试。")
        return
    with tempfile.NamedTemporaryFile("w", dir=directory, delete=False) as tmp:
        record = {"thread": thread}
        if test_owner:
            record.update({"createdHere": created, "testOwner": test_owner})
        json.dump(record, tmp)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)


@contextlib.contextmanager
def subscription(params, thread, context):
    linked = pathlib.Path(params["codex"]).parent / ".panetide-node"
    node = str(linked) if linked.is_file() else shutil.which("node")
    if not node:
        sys.exit("服务器工作环境缺少 Node.js 18 或更新版本。")
    socket_path = private_socket(params["codex"], params)
    params["daemonSocket"] = socket_path
    request = {
        "socket": socket_path,
        "executionEnvironment": params.get("executionEnvironment"),
        "structured": params.get("structured", False),
        "owner": params.get("owner"),
        "generation": params.get("generation"),
        "companionPath": params.get("companionPath"),
        "transferPath": params.get("transferPath"),
        "cwd": params["cwd"],
        "thread": thread,
        "chat": params["id"],
        "context": context,
        "project": params.get("project"),
        "toolPath": tool_path(),
    }
    branch = params.get("branch")
    if not thread and branch and branch.get("turn"):
        source = mapped_thread(branch["source"])  # noqa: F821 - supplied by the SSH runtime bundle
        if not source:
            sys.exit(77)
        request["fork"] = {"threadId": source, "lastTurnId": branch["turn"]}
    env = {
        key: value for key, value in os.environ.items() if not key.startswith("NODE_")
    }
    with subprocess.Popen(
        session_command(node, sys.argv[2]),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0 if request["structured"] else -1,
        env=env,
        cwd=pathlib.Path.home(),
    ) as helper:
        try:
            helper.stdin.write(json.dumps(request).encode() + b"\n")
            helper.stdin.flush()
            if not select.select([helper.stdout], [], [], 30)[0]:
                sys.exit("Codex 后台准备会话超时。")
            response = json.loads(helper.stdout.readline(1024) or b"{}")
            if response.get("error") == "busy":
                sys.exit(72)
            if response.get("error") == "missing":
                sys.exit("原始会话已被移除，未创建替代会话。")
            if response.get("error") == "timeout":
                print("Codex 工作区响应超时，请重新连接。", file=sys.stderr)
                sys.exit(74)
            if not response.get("thread"):
                sys.exit("Codex 无法准备会话，请检查本机后台版本或工作区。")
            native_id = str(uuid.UUID(response["thread"]))
            if thread and native_id != thread:
                sys.exit("原生会话 ID 不匹配。")
            remember(params["id"], native_id, not thread, params.get("testOwner"))
            params["initialAccess"] = response.get("access")
            if request["structured"]:
                params["helper"] = helper
            yield native_id
        finally:
            helper.stdin.close()
            try:
                helper.wait(timeout=1)
            except subprocess.TimeoutExpired:
                helper.kill()


def tui_command(chat, native_id, codex, socket_path):
    # One native history file per PaneTide chat. The CLI and its shared backend
    # still use the same login, daemon socket, packages and thread database.
    root = pathlib.Path(
        os.getenv("CODEX_HOME", pathlib.Path.home() / ".codex")
    ).resolve()
    home = terminal_folder(chat)  # noqa: F821
    for folder in (home.parent, home):
        folder.mkdir(mode=0o700, exist_ok=True)
        info = folder.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
        ):
            sys.exit("终端配置目录权限异常。")
    config = home / "config.toml"
    # A -c flag would detach CLI 0.180 from the shared daemon.
    legacy = f'# PaneTide {home.name}\n[history]\npersistence = "save-all"\nmax_bytes = 1048576\n'
    missing = not os.path.lexists(config)
    # Upgrade only our exact previous template. Never rewrite a custom TUI config.
    if missing or (
        not config.is_symlink()
        and config.is_file()
        and config.stat().st_size == len(legacy)
        and config.read_bytes() == legacy.encode()
    ):
        with tempfile.NamedTemporaryFile("w", dir=home, delete=False) as tmp:
            tmp.write(
                legacy
                + '[tui]\nterminal_title = ["model-with-reasoning"]\n'
                + 'status_line = ["permissions", "approval-mode", "model-with-reasoning"]\n'
            )
        try:
            if missing:
                with contextlib.suppress(FileExistsError):
                    os.link(tmp.name, config)
            else:
                os.replace(tmp.name, config)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp.name)
    history = home / "history.jsonl"
    if config.is_symlink() or not config.is_file() or history.is_symlink():
        sys.exit("终端配置或输入历史路径异常。")
    if history.exists() and (not history.is_file() or history.stat().st_nlink != 1):
        sys.exit("输入历史不是当前对话的独立文件。")
    for name in (
        "packages",
        "auth.json",
        "installation_id",
        "models_cache.json",
        "sessions",
        "archived_sessions",
        "session_index.jsonl",
    ):
        link = home / name
        try:
            link.symlink_to(root / name)
        except FileExistsError:
            if not link.is_symlink() or os.readlink(link) != str(root / name):
                sys.exit("终端配置与当前 Codex 目录不匹配。")
    return [
        "/usr/bin/env",
        "PATH=" + tool_path(),
        "CODEX_HOME=" + str(home),
        "CODEX_SQLITE_HOME=" + os.getenv("CODEX_SQLITE_HOME", str(root)),
        codex,
        "resume",
        "--no-alt-screen",
        # The CLI may choose its embedded backend when CODEX_HOME points
        # at a per-chat directory. Join the exact verified subscription.
        "--remote",
        "unix://" + socket_path,
        native_id,
    ]
