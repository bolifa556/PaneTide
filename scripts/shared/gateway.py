#!/usr/bin/python3 -I
"""A per-installation Linux entrypoint. Published tools never invoke a shell.
The systemd endpoint hands a connected Unix socket to accept(). No per-user config.
"""

import contextlib
import fcntl
import hashlib
import json
import os
import queue
import re
import secrets
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

BASE = Path(__file__).resolve().parent
HOME = Path.home()
RUNTIME = HOME / ".panetide" / "runtime"
MAX = 65536


def read_bytes(fd, n, deadline=None):
    result = bytearray()
    while len(result) < n:
        if deadline is not None:
            timeout = deadline - time.monotonic()
            if timeout <= 0 or not select.select([fd], [], [], timeout)[0]:
                raise TimeoutError("运行环境响应超时")
        chunk = os.read(fd, n - len(result))
        if not chunk:
            raise EOFError
        result.extend(chunk)
    return bytes(result)


def write_all(fd, data):
    data = memoryview(data)
    while data:
        data = data[os.write(fd, data) :]


def header(fd, timeout=15):
    deadline = time.monotonic() + timeout
    (n,) = struct.unpack("!I", read_bytes(fd, 4, deadline))
    if not 0 < n <= 8192:
        raise ValueError("invalid request")
    result = json.loads(read_bytes(fd, n, deadline))
    if not isinstance(result, dict):
        raise TypeError("运行环境响应无效")
    return result


responded = False


def send_header(fd, data):
    global responded
    if fd == 1:
        responded = True
    buf = json.dumps(data).encode()
    write_all(fd, struct.pack("!I", len(buf)) + buf)


def copy_fd(src, dst, close=None):
    try:
        while data := os.read(src, MAX):
            write_all(dst, data)
    except OSError:
        pass
    finally:
        if close:
            with contextlib.suppress(OSError):
                close()


def spawn(func, *args):
    task = threading.Thread(target=func, args=args, daemon=True)
    task.start()
    return task


def pipe_stdio(sock):
    spawn(copy_fd, 0, sock.fileno(), lambda: sock.shutdown(socket.SHUT_WR))
    copy_fd(sock.fileno(), 1)


def listen_tcp():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen(16)
    return s


def listen_file(path):
    if path.is_socket() and path.lstat().st_uid == os.getuid():
        path.unlink()
    s = socket.socket(socket.AF_UNIX)
    s.bind(str(path))
    os.chmod(path, 0o600)
    s.listen(16)
    return s


def relay(reader, writer, listen=None, connect=None, main=None, flow=False):
    # Stream zero carries ACP stdio. Other streams are individual local sockets.
    sockets = {}
    gate = threading.Lock()

    def emit(which, data):
        with gate:
            write_all(writer, struct.pack("!II", which, len(data)) + data)

    # A fast download must not block the reverse channel that authorizes
    # its destination. Bound outstanding frames separately for each socket.
    ack = 1 << 31
    reset = 1 << 30
    window = 4
    read_done, write_done = 1, 2
    closed_both = read_done | write_done

    def abort_stream(key):
        # Unknown empty streams are ignored by older relays. They still get
        # their ordinary EOF. A current relay can also release blocked credit.
        with contextlib.suppress(OSError):
            if flow:
                emit(key | reset, b"")
            emit(key, b"")

    def attach(key, sock, announce=False):
        credit = threading.BoundedSemaphore(window)
        inbox = queue.Queue(window + 1)
        # The requester can finish writing before the reply starts. Keep the
        # other direction live, including any response frames waiting to drain.
        done = 0
        lock = threading.Lock()

        def finish(side, notify=False):
            nonlocal done
            with lock:
                done |= side
                if done != closed_both or sockets.pop(key, None) is None:
                    return
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
            sock.close()
            if flow:
                with contextlib.suppress(queue.Full):
                    inbox.put_nowait(b"")
                with contextlib.suppress(ValueError):
                    credit.release()
            if notify:
                abort_stream(key)

        sockets[key] = (sock, credit, inbox, finish)

        def drain():
            try:
                while data := inbox.get():
                    sock.sendall(data)
                    emit(key | ack, b"")
                sock.shutdown(socket.SHUT_WR)
                finish(write_done)
            except OSError:
                finish(closed_both, notify=True)

        def output():
            try:
                while True:
                    if flow:
                        while not credit.acquire(timeout=1):
                            if sock.fileno() < 0:
                                return
                    data = sock.recv(MAX)
                    if key not in sockets:
                        return
                    emit(key, data)
                    if not data:
                        finish(read_done)
                        return
            except OSError:
                finish(closed_both, notify=True)

        if announce:
            emit(key, b"\x00")
        if flow:
            spawn(drain)
        spawn(output)

    def accept():
        k = 0
        while True:
            try:
                sock, _ = listen.accept()
            except OSError:
                return
            if len(sockets) >= 32:
                sock.close()
                continue
            k += 1
            attach(k, sock, announce=True)

    def pump():
        try:
            while True:
                k, size = struct.unpack("!II", read_bytes(reader, 8))
                if size > MAX:
                    raise ValueError("invalid frame")
                buf = read_bytes(reader, size)
                if k == 0 and main:
                    if not buf:
                        return
                    write_all(main[1], buf)
                    continue
                if flow and k & ack:
                    entry = sockets.get(k ^ ack)
                    if entry:
                        # A close can wake a blocked sender just as the final
                        # acknowledgement arrives. Keep other channels alive.
                        with contextlib.suppress(ValueError):
                            entry[1].release()
                    continue
                if flow and k & reset:
                    entry = sockets.get(k ^ reset)
                    if entry:
                        entry[3](closed_both)
                    continue
                entry = sockets.get(k)
                if not entry:
                    if not connect or buf != b"\x00" or len(sockets) >= 32:
                        continue
                    try:
                        attach(k, connect())
                    except OSError:
                        abort_stream(k)
                    continue
                s, _, inbox, finish = entry
                try:
                    if flow:
                        inbox.put_nowait(buf)
                    elif buf:
                        s.sendall(buf)
                    else:
                        s.shutdown(socket.SHUT_WR)
                        finish(write_done)
                except (OSError, queue.Full):
                    finish(closed_both, notify=True)
        except (EOFError, OSError, ValueError):
            pass
        finally:
            for _, _, _, finish in list(sockets.values()):
                finish(closed_both)

    if listen:
        spawn(accept)
    if not main:
        return pump()
    closed = threading.Event()

    def channels():
        try:
            pump()
        finally:
            closed.set()

    def forward():
        try:
            while chunk := os.read(main[0], MAX):
                emit(0, chunk)
            emit(0, b"")
        except OSError:
            pass
        finally:
            closed.set()

    spawn(channels)
    spawn(forward)
    closed.wait()


def unix(path):
    s = socket.socket(socket.AF_UNIX)
    s.connect(str(path))
    return s


def client(op, payload=b"", **args):
    try:
        sock = unix(config()["socket"])
    except PermissionError:
        raise RuntimeError("当前 SSH 用户没有使用此 Agent 的权限") from None
    except (FileNotFoundError, ConnectionRefusedError):
        raise RuntimeError("此 Agent 服务未运行，请检查服务器上的运行环境") from None
    try:
        send_header(sock.fileno(), dict(op=op, size=len(payload), **args))
        if payload:
            sock.sendall(payload)
        reply = header(
            sock.fileno(), 52 if op == "quota" else 12 if op in ("exec", "ws") else 30
        )
        if reply.get("error"):
            raise RuntimeError(reply["error"])
        return sock, reply
    except BaseException:
        sock.close()
        raise


def config():
    return json.loads((BASE / "provider.json").read_text())


def private_runtime():
    root = HOME / ".panetide" / "public"
    root.mkdir(mode=0o700, exist_ok=True, parents=True)
    if (
        root.is_symlink()
        or root.stat().st_uid != os.getuid()
        or root.stat().st_mode & 0o077
    ):
        raise RuntimeError("启动组件的运行目录权限不正确")
    return root


def legacy_qoder_project(session, runtime, stable):
    """Recover only a matching old gateway directory, never a caller's path."""
    if not isinstance(session, str) or not re.fullmatch(r"[0-9a-f-]{36}", session):
        return
    try:
        if str(uuid.UUID(session)) != session:
            return
    except ValueError:
        return
    prefix = re.sub(r"[^a-zA-Z0-9]", "-", str(runtime) + "/")
    projects = HOME / ".qoder-cn" / "projects"
    if not projects.is_dir() or projects.is_symlink():
        return
    current = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(stable))
    if not current.is_symlink() and (current / (session + ".jsonl")).is_file():
        return
    for project in projects.glob(prefix + "tmp????????"):
        suffix = project.name[len(prefix) :]
        if not re.fullmatch(r"tmp[a-z0-9_-]{8}", suffix) or project.is_symlink():
            continue
        record = project / (session + ".jsonl")
        if record.is_file() and not record.is_symlink():
            # In Qoder's project key an underscore becomes a hyphen.
            return runtime / suffix.replace("-", "_")


@contextlib.contextmanager
def acp_folder(kind, req, temporary):
    # Model discovery and older launchers still receive an isolated scratch dir.
    key = req.get("workspace")
    if not key:
        yield temporary
        return
    if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key):
        raise ValueError("Invalid workspace")
    root = HOME / ".panetide" / "workspaces"
    root.mkdir(mode=0o700, exist_ok=True)
    if (
        root.is_symlink()
        or root.stat().st_uid != os.getuid()
        or root.stat().st_mode & 0o077
    ):
        raise PermissionError()
    path = root / key
    if kind == "qoder" and req.get("session"):
        path = legacy_qoder_project(req["session"], private_runtime(), path) or path
    # A connection's pt socket, route and executable always stay private to
    # that connection. Release empty directories only after the last user.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with contextlib.ExitStack() as stack:
        parent = os.open(path.parent, flags)
        stack.callback(os.close, parent)
        fcntl.flock(parent, fcntl.LOCK_EX)
        path.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(path, flags)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError()
        fcntl.flock(fd, fcntl.LOCK_SH)
        fcntl.flock(parent, fcntl.LOCK_UN)
        try:
            yield path
        finally:
            with contextlib.suppress(OSError):
                fcntl.flock(parent, fcntl.LOCK_EX)
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if os.path.samestat(path.lstat(), info):
                    path.rmdir()


def codex_ws(session):
    path = private_runtime() / ("codex-" + uuid.UUID(session).hex) / "backend"
    root = path.parent.lstat()
    if (
        not stat.S_ISDIR(root.st_mode)
        or root.st_uid != os.getuid()
        or root.st_mode & 0o077
    ):
        raise RuntimeError("Codex 运行目录不可用")
    # Codex may point the public name to its own private, hashed Unix path.
    path = path.resolve(strict=True)
    m = path.lstat()
    if not stat.S_ISSOCK(m.st_mode) or m.st_uid != os.getuid() or m.st_mode & 0o077:
        raise RuntimeError("Codex 会话端点不可用")
    return path


def terminate(child):
    if child.poll() is not None:
        return
    child.terminate()
    try:
        child.wait(timeout=4)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def server_env():
    # These subprocesses multiplex I/O. Tokio otherwise reserves a worker
    # for every logical CPU, even on a large shared compute node. Keep an
    # explicit administrator preference and leave small hosts unchanged.
    env = os.environ.copy()
    cpus = (
        len(os.sched_getaffinity(0))
        if hasattr(os, "sched_getaffinity")
        else os.cpu_count()
    )
    if cpus and cpus > 8:
        env.setdefault("TOKIO_WORKER_THREADS", "4")
    return env


def provide_exec(exe):
    # A provider's global daemon retains *every* registered executor, even
    # after a disconnect. Give each active login a scoped app-server instead.
    # Its store and sign-in remain native. No socket is shared across logins.
    secret = uuid.uuid4().hex
    root = private_runtime() / ("codex-" + secret)
    root.mkdir(mode=0o700)
    path = root / "backend"
    try:
        with (
            listen_tcp() as s,
            subprocess.Popen(
                [exe, "app-server", "--listen", "unix://" + str(path)],
                env=server_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                cwd=HOME,
            ) as backend,
        ):
            try:
                for _ in range(160):
                    if backend.poll() is not None:
                        raise RuntimeError("Codex 未能启动")
                    if path.is_socket() and path.stat().st_mode & 0o077 == 0:
                        break
                    time.sleep(0.05)
                else:
                    raise RuntimeError("Codex 启动超时，请检查运行环境")
                codex_ws(secret)
                send_header(1, {"port": s.getsockname()[1], "session": secret})
                channel = spawn(relay, 0, 1, s)
                while channel.is_alive() and backend.poll() is None:
                    channel.join(1)
            finally:
                terminate(backend)
    finally:
        path.unlink(missing_ok=True)
        with contextlib.suppress(OSError):
            root.rmdir()


def index_for(exe, data):
    # App metadata only. Never pass a caller-supplied database or executable.
    import runpy

    module = runpy.run_path(str(BASE / "index.py"))
    mode = data.get("mode")
    if mode == "lookup":
        return module["published_lookup"](data)
    if mode not in ("catalog", "snapshot"):
        raise ValueError()
    result = {}
    if mode == "snapshot":
        if "probe" not in data:
            data["known"] = {
                str(uuid.UUID(k)): str(uuid.UUID(v))
                for k, v in data.get("known", {}).items()
                if v
            }
        result = module["sync_snapshot"](
            {
                k: v
                for k, v in data.items()
                if k in ("projects", "known", "confirmed", "probe")
            }
        )
        if result.get("retry"):
            return result
    catalog = module["catalog_snapshot"](exe, data.get("revision"))
    if catalog:
        if not catalog.get("models"):
            models = module["draft_models"](exe)
            if models:
                catalog["models"] = models
        result["catalog"] = catalog
    return result


def provider(programs):
    req = header(0)
    op = req.get("op")
    if op in ("index", "ws", "exec") and "codex" not in programs:
        raise ValueError()
    if op == "index":
        n = req["size"]
        if not isinstance(n, int) or not 0 < n <= 4194304:
            raise ValueError()
        data = json.loads(read_bytes(0, n, time.monotonic() + 15))
        result = index_for(programs["codex"], data)
        send_header(1, {"code": 0})
        return write_all(1, json.dumps(result).encode())
    if op == "ws":
        sock = unix(codex_ws(req["session"]))
        send_header(1, {})
        return pipe_stdio(sock)
    if op == "exec":
        return provide_exec(programs["codex"])
    if op == "clean":
        # Only the CLI's exact-id operation is published. Never accept options,
        # filters, paths, fragments or a bulk list from the caller.
        sid = req["session"]
        if req["kind"] != "antigravity" or str(uuid.UUID(sid)) != sid:
            raise ValueError()
        exe = programs["antigravity"]

        def clean(flag):
            out = subprocess.run(
                [exe, "conversations", "clean", flag, sid],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=10,
                check=False,
            )
            if out.returncode or len(out.stdout) > 65536:
                raise ValueError()
            return out.stdout.decode(errors="replace")

        preview = clean("--dry-run")
        if "Matched 1 conversation(s)" not in preview or re.findall(
            r"(?m)^\s*([a-f0-9-]{36})[ \t]", preview
        ) != [sid]:
            raise ValueError()
        if "Deleted 1 conversation(s)" not in clean("--yes"):
            raise ValueError()
        send_header(1, {"deleted": sid})
        return
    if op == "acp":
        kind = req["kind"]
        exe = programs[kind]
        args = programs["arguments"][kind]
        if kind == "antigravity" and args == ["acp", "--process-per-session"]:
            args = ["acp"]
        with tempfile.TemporaryDirectory(dir=private_runtime()) as directory:
            folder = Path(directory)
            (folder / "bin").mkdir()
            (folder / "bin" / "pt").symlink_to(Path(__file__).absolute())
            route = uuid.uuid4()
            (folder / ".panetide").mkdir()
            endpoint = folder / ".panetide" / ("d-" + route.hex + ".sock")
            env = dict(
                os.environ,
                PATH=str(folder / "bin") + ":" + os.environ["PATH"],
                PANETIDE_PUBLIC=str(folder),
            )
            marker = {
                "antigravity": "ANTIGRAVITY_ROOT_CONVERSATION_ID",
                "dsh": "DSH_SESSION_ID",
            }.get(kind)
            scoped = req.get("sessionRoute") is True and bool(marker)
            if scoped:
                env["PANETIDE_TOOL_SESSION"] = marker
            cmd = [exe, *args]
            if kind == "claude":
                # Launch the adapter beside the CLI in the provider's context.
                # Only the fixed provider manifest supplies executable paths.
                env.update(CLAUDE_CODE_EXECUTABLE=exe, CLAUDE_AGENT_ACP_PROTOCOL="v1")
                cmd = ["node", str(BASE / "claude.mjs")]
            link = listen_file(endpoint)
            (folder / "route").write_text(str(route))
            with (
                acp_folder(kind, req, folder) as cwd,
                subprocess.Popen(
                    cmd,
                    cwd=cwd,
                    env=env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                ) as p,
            ):
                try:
                    flow = req.get("flow") is True
                    send_header(
                        1, {"cwd": str(cwd), "flow": flow, "sessionRoute": scoped}
                    )
                    relay(
                        0,
                        1,
                        listen=link,
                        main=(p.stdout.fileno(), p.stdin.fileno()),
                        flow=flow,
                    )
                finally:
                    p.stdin.close()
                    try:
                        p.wait(3)
                    except subprocess.TimeoutExpired:
                        terminate(p)
        return
    kind = req["kind"]
    exe = programs[kind]
    options = {
        "version": ["--version"],
        "usage": ["usage", "--json"],
        "login": ["login", "status"] if kind == "codex" else ["login", "--status"],
    }
    if kind == "qoder":
        options["login"] = ["status", "--output", "json"]
    if kind == "claude":
        options["login"] = ["auth", "status"]
    if kind == "antigravity":
        options["cleanHelp"] = ["conversations", "clean", "--help"]
    if op == "usage" and kind != "antigravity":
        raise ValueError()
    if op == "quota":
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                str(BASE / "quota.py"),
                exe,
                str((private_runtime() if kind == "qoder" else BASE) / "cache"),
                kind,
            ],
            capture_output=True,
            check=False,
            timeout=48,
        )
    else:
        result = subprocess.run(
            [exe, *options[op]],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=25,
        )
    if kind in ("qoder", "claude") and op == "login":
        key = "logged_in" if kind == "qoder" else "loggedIn"
        active = json.loads(result.stdout).get(key)
        if not isinstance(active, bool):
            raise ValueError()
        send_header(1, {"code": 0 if active else 1})
        return write_all(1, json.dumps({key: active}).encode())
    send_header(1, {"code": result.returncode})
    write_all(1, result.stdout or result.stderr)


def run_acp(kind):
    scope = os.environ.get("PANETIDE_ACP_WORKSPACE")
    extra = {}
    if scope:
        key = json.dumps([os.getuid(), str(HOME), scope]).encode()
        extra["workspace"] = hashlib.sha256(key).hexdigest()
        if kind == "qoder":
            sid = os.environ.get("PANETIDE_ACP_SESSION")
            if sid:
                extra["session"] = sid
    router = os.environ.get("PANETIDE_ACP_ROUTER")
    conn, msg = client("acp", kind=kind, flow=True, sessionRoute=bool(router), **extra)
    if router and not msg.get("sessionRoute"):
        conn.close()
        raise RuntimeError("不支持按会话分配工具")
    write_all(
        1,
        json.dumps(
            {
                "jsonrpc": "2.0",
                "method": "panetide/workspace",
                "params": {"cwd": msg["cwd"]},
            }
        ).encode()
        + b"\n",
    )
    route = uuid.UUID(os.environ["PANETIDE_ROUTE"])
    chat = None if router else str(uuid.UUID(os.environ["PANETIDE_TERMINAL"]))

    # Bound channel. The agent never chooses another chat's owner or route.
    def connect():
        a, b = socket.socketpair()

        def forward():
            with b, unix(HOME / ".panetide" / ("d-" + route.hex + ".sock")) as dest:
                line = b.makefile("rb", buffering=0).readline(65536)
                data = json.loads(line)
                if "chatId" in data:
                    if router:
                        with unix(router) as mapping:
                            mapping.settimeout(3)
                            mapping.sendall(
                                json.dumps(dict(route=data["chatId"])).encode() + b"\n"
                            )
                            context = json.loads(mapping.makefile("rb").readline(65536))
                            if not context:
                                return
                            data["chatId"] = str(uuid.UUID(context["chat"]))
                    else:
                        data["chatId"] = chat
                elif set(data) not in ({"reverse"}, {"proxy"}):
                    return
                dest.sendall(json.dumps(data).encode() + b"\n")
                spawn(
                    copy_fd,
                    b.fileno(),
                    dest.fileno(),
                    lambda: dest.shutdown(socket.SHUT_WR),
                )
                copy_fd(dest.fileno(), b.fileno())

        spawn(forward)
        return a

    a, b = socket.socketpair()

    def forward_acp():
        try:
            for line in sys.stdin.buffer:
                if b'"session/' in line:
                    event = json.loads(line)
                    if event.get("method") in (
                        "session/new",
                        "session/options",
                        "session/fork",
                        "session/load",
                        "session/resume",
                    ):
                        event["params"]["cwd"] = msg["cwd"]
                        line = json.dumps(event).encode() + b"\n"
                b.sendall(line)
        finally:
            b.shutdown(socket.SHUT_WR)

    spawn(forward_acp)
    relay(
        conn.fileno(),
        conn.fileno(),
        connect=connect,
        main=(a.fileno(), 1),
        flow=msg.get("flow") is True,
    )


def forward_ws(listener, active, session):
    def connect(sock):
        active.add(sock)
        try:
            with sock, client("ws", session=session)[0] as backend:
                spawn(
                    copy_fd,
                    sock.fileno(),
                    backend.fileno(),
                    lambda: backend.shutdown(socket.SHUT_WR),
                )
                copy_fd(backend.fileno(), sock.fileno())
        finally:
            active.discard(sock)

    while True:
        peer, _ = listener.accept()
        spawn(connect, peer)


def paths():
    key = hashlib.sha256(str(BASE).encode()).hexdigest()[:12]
    root = RUNTIME / ("shared-" + key)
    root.mkdir(mode=0o700, exist_ok=True, parents=True)
    if (
        root.is_symlink()
        or root.stat().st_uid != os.getuid()
        or root.stat().st_mode & 0o077
    ):
        raise RuntimeError("共享连接目录不可用")
    return root, root / "app.sock", root / "endpoint.json"


def daemon():
    root, path, info = paths()
    lock = (root / "lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    info.unlink(missing_ok=True)
    sock, port = client("exec")
    listener = listen_tcp()
    addr = listener.getsockname()
    listener.close()
    token = secrets.token_urlsafe(32)
    exe = config()["executor"]
    env = {**server_env(), "CODEX_HOME": str(root)}
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with subprocess.Popen(
        [
            exe,
            "exec-server",
            "--listen",
            "ws://127.0.0.1:" + str(addr[1]),
            "--ws-auth",
            "capability-token",
            "--ws-token-sha256",
            hashlib.sha256(token.encode()).hexdigest(),
        ],
        cwd=HOME,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
    ) as proc:
        try:
            for _ in range(60):
                if proc.poll() is not None:
                    raise RuntimeError("执行组件启动失败")
                try:
                    socket.create_connection(addr, timeout=0.4).close()
                    break
                except OSError:
                    time.sleep(0.05)
            else:
                raise RuntimeError("工作区执行组件启动超时")
            listener = listen_file(path)
            active = set()
            pump = spawn(
                relay,
                sock.fileno(),
                sock.fileno(),
                None,
                lambda: socket.create_connection(addr),
            )
            spawn(forward_ws, listener, active, port["session"])
            with info.with_suffix(".tmp").open("w") as f:
                json.dump(
                    {
                        "pid": os.getpid(),
                        "socketPath": str(path),
                        "status": "running",
                        "environment": {
                            "environmentId": "pt-workspace",
                            "connectTimeoutMs": 7000,
                            "execServerUrl": "ws://127.0.0.1:" + str(port["port"]),
                            "authBearerToken": token,
                        },
                    },
                    f,
                )
            os.replace(info.with_suffix(".tmp"), info)
            # Report startup only, never send session credentials to a log.
            print("ready", flush=True)
            last = time.monotonic()
            while pump.is_alive() and proc.poll() is None:
                time.sleep(2)
                if active:
                    last = time.monotonic()
                if time.monotonic() - last > 150:
                    break
        finally:
            info.unlink(missing_ok=True)
            info.with_suffix(".tmp").unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            terminate(proc)


def report(start):
    root, path, info = paths()
    with (root / "startup").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)

        def read():
            try:
                current = json.loads(info.read_text())
                if not path.is_socket():
                    return None
                os.kill(current["pid"], 0)
                return current
            except (OSError, ValueError):
                return None

        result = read()
        if not result and start:
            p = subprocess.Popen(
                [sys.executable, "-I", str(BASE / "gateway.py"), "daemon"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            with p.stdout:
                if not select.select([p.stdout], [], [], 14)[0]:
                    terminate(p)
                    raise RuntimeError("工作区启动超时，请检查运行环境及执行组件")
                state = p.stdout.readline(1024).decode(errors="replace").strip()
            result = read()
            if not result:
                raise RuntimeError(
                    state.removeprefix("error ")
                    if state.startswith("error ")
                    else "无法启动工作区执行组件"
                )
        print(json.dumps(result or {"status": "stopped"}))


def main():
    os.umask(0o077)
    kind = Path(sys.argv[0]).name
    args = sys.argv[1:]
    if kind == "gateway.py":
        if args == ["daemon"]:
            return daemon()
        if args == ["provide"]:
            return provider(config()["programs"])
        raise ValueError()
    if kind == "pt":
        folder = Path(os.environ["PANETIDE_PUBLIC"])
        os.environ.update(
            HOME=str(folder),
            PANETIDE_TERMINAL=str(
                uuid.UUID(os.environ[os.environ["PANETIDE_TOOL_SESSION"]])
            )
            if os.environ.get("PANETIDE_TOOL_SESSION")
            else str(uuid.uuid4()),
            PANETIDE_SHARED_ROUTE=(folder / "route").read_text(),
        )
        os.environ.pop("PANETIDE_ROUTE", None)
        os.execv(sys.executable, [sys.executable, "-I", str(BASE / "pt"), *args])
    if kind == "codex":
        if args[:2] == ["app-server", "daemon"] and args[2:] in (
            ["version"],
            ["start"],
        ):
            return report(args[2] == "start")
        if args[:1] == ["sandbox"]:
            os.execv(config()["executor"], [config()["executor"], *args])
    if kind == "antigravity" and len(args) == 2 and args[0] == "panetide-clean":
        sid = args[1]
        chat = str(uuid.UUID(os.environ["PANETIDE_TERMINAL"]))
        path = RUNTIME / ("antigravity-" + chat)
        if (
            str(uuid.UUID(sid)) != sid
            or path.parent.is_symlink()
            or path.parent.parent.is_symlink()
        ):
            raise ValueError()
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as src:
            st = os.fstat(fd)
            if (
                not stat.S_ISREG(st.st_mode)
                or st.st_uid != os.getuid()
                or st.st_nlink != 1
                or src.read(161) != sid.encode()
            ):
                raise ValueError()
        peer, reply = client("clean", kind=kind, session=sid)
        peer.close()
        if reply.get("deleted") != sid:
            raise ValueError()
        print("deleted")
        return
    registered = config()["programs"]["arguments"].get(kind)
    legacy = kind == "antigravity" and registered in (
        ["acp"],
        ["acp", "--process-per-session"],
    )
    if args == registered or (
        legacy and args in (["acp"], ["acp", "--process-per-session"])
    ):
        return run_acp(kind)
    if kind == "codex" and args == ["app-server"]:
        local_node = BASE / ".panetide-node"
        node = str(local_node) if local_node.is_file() else shutil.which("node")
        if not node:
            raise RuntimeError("找不到 Node.js，请检查服务器上的运行环境")
        os.execv(
            node,
            [node, str(BASE / "rpc.cjs"), str(BASE / "codex")],
        )
    op = {
        ("--version",): "version",
        ("status", "--output", "json"): "login",
        ("auth", "status"): "login",
        ("login", "status"): "login",
        ("login", "--status"): "login",
        ("conversations", "clean", "--help"): "cleanHelp",
        ("usage", "--json"): "usage",
        ("panetide-quota",): "quota",
        ("panetide-index",): "index",
    }.get(tuple(args))
    if not op:
        raise ValueError("此程序不提供此操作")
    peer, result = client(
        op, kind=kind, payload=sys.stdin.buffer.read(4194305) if op == "index" else b""
    )
    with peer:
        copy_fd(peer.fileno(), 1)
    return result["code"]


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (
        OSError,
        RuntimeError,
        ValueError,
        KeyError,
        TypeError,
        EOFError,
        subprocess.TimeoutExpired,
    ) as e:
        reason = "运行环境连接已关闭"
        if isinstance(e, (TimeoutError, RuntimeError)):
            reason = str(e)
        elif isinstance(e, subprocess.TimeoutExpired):
            reason = "此 Agent 响应超时，请检查网络和运行状态"
        elif isinstance(e, FileNotFoundError):
            reason = "找不到此程序或运行组件，请检查服务器登记路径"
        elif isinstance(e, PermissionError):
            reason = "此程序不可执行，请检查程序及目录权限"
        elif isinstance(e, (ValueError, KeyError, TypeError)):
            reason = "运行环境不支持这项操作，请检查程序及组件版本"
        if (
            sys.argv[1:] == ["provide"]
            and not responded
            and Path(sys.argv[0]).name == "gateway.py"
        ):
            with contextlib.suppress(OSError):
                send_header(1, {"error": reason})
        elif sys.argv[1:] == ["daemon"] and Path(sys.argv[0]).name == "gateway.py":
            with contextlib.suppress(OSError):
                print("error " + reason, flush=True)
        else:
            print(reason, file=sys.stderr)
        sys.exit(1)
