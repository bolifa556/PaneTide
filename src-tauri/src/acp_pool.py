"""One private ACP stdio owner per installation, login and execution context.

Only programs with a verified shell session identifier are eligible. Each
adapter owns its own transcript, draft/approval state and filesystem client.
The pool only remaps request ids and routes session-scoped frames.
"""

import asyncio
import contextlib
import fcntl
import hashlib
import json
import os
import resource
import signal
import socket
import uuid
from pathlib import Path

ACP_LIMIT = 46 * 1024 * 1024
# The process must never inherit the first conversation's pt credentials.
ACP_PRIVATE = (
    "PANETIDE_CLI",
    "PANETIDE_CONTEXT",
    "PANETIDE_WORKSPACE",
    "PANETIDE_TERMINAL",
    "PANETIDE_CHAT",
    "PANETIDE_GENERATION",
    "PANETIDE_ACP_SESSION",
    "PANETIDE_PUBLIC",
)
# OpenCode waits for plugin package installation before initializing. Only
# use its official hook when the host already has the local plugin runtime.
OPENCODE_HOOK = 'export const PaneTide = async () => ({"shell.env": async ({sessionID}, {env}) => {if(sessionID) env.PANETIDE_NATIVE_SESSION=sessionID}})'
ACP_TOOL = """#!/usr/bin/env python3
import json,os,socket,sys
from pathlib import Path
def resolve():
    sid=os.environ.get({variable!r})
    if not sid:
        sys.exit("无法识别当前会话")
    with socket.socket(socket.AF_UNIX) as link:
        link.settimeout(3)
        link.connect(str(Path(__file__).parent/"router"))
        link.sendall(json.dumps(dict(route=sid)).encode()+b"\\n")
        row=json.loads(link.makefile("rb").readline(65536))
    if not row or not row.get("tool"):
        sys.exit("此对话已断开")
    os.environ.update(row["env"])
    tool=str(Path(row["tool"]).with_name(Path(sys.argv[0]).name))
    os.execv(tool,[tool,*sys.argv[1:]])
try:
    resolve()
except (ValueError,OSError):
    sys.exit("当前对话的工具连接不可用")
"""


def acp_line(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode() + b"\n"


class AcpLane:
    def __init__(self, writer, context):
        self.writer = writer
        self.context = context
        self.session = None
        self.initialized = False
        self.active = False
        self.questions = set()

    def send(self, frame):
        if self.writer.is_closing():
            return
        # The adapter keeps draining even for background conversations. A hung
        # peer cannot take over the stdout reader and stall unrelated approvals.
        if self.writer.transport.get_write_buffer_size() > ACP_LIMIT:
            self.writer.close()
            return
        self.writer.write(frame)


class AcpRouter:
    def __init__(self, child):
        self.child = child
        self.clients = set()
        self.sessions = {}
        self.workers = {}
        self.pending = {}
        self.sequence = 0
        self.workspace = None
        self.negotiated = None
        self.closed = asyncio.Event()
        self.timer = None
        self.warm = False
        self.supervised = False
        self.writing = asyncio.Lock()
        self.deferred = None

    def write(self, data):
        # Internal replies and close notifications may arrive from the reader
        # while an image is streaming. They must never split a JSON-RPC line.
        if self.deferred is not None:
            self.deferred.append(data)
        else:
            try:
                self.child.stdin.write(data)
            except (OSError, RuntimeError):
                self.closed.set()

    def register(self, method, client, original):
        self.sequence += 1
        self.pending[self.sequence] = (client, original, method)
        return self.sequence

    def call(self, method, params, client=None, original=None):
        ident = self.register(method, client, original)
        self.write(
            acp_line(dict(jsonrpc="2.0", id=ident, method=method, params=params))
        )

    def bind(self, lane, sid):
        if not isinstance(sid, str) or not sid or len(sid) > 160:
            raise ValueError()
        if (
            lane.session
            and lane.session != sid
            or sid in self.workers
            or self.sessions.get(sid, lane) is not lane
        ):
            raise ValueError()
        lane.session = sid
        self.sessions[sid] = lane

    def forward(self, lane, msg):
        method = msg.get("method")
        params = msg.get("params") or {}
        ident = msg.get("id")
        if method == "initialize":
            if lane.initialized:
                raise ValueError()
            lane.initialized = True
            if self.workspace:
                lane.send(self.workspace)
            if self.negotiated is not None:
                lane.send(acp_line(dict(jsonrpc="2.0", id=ident, **self.negotiated)))
            else:
                lane.init_id = ident
                if not self.sequence:
                    self.call(method, params)
            return
        if not lane.initialized or self.negotiated is None:
            raise ValueError()
        if not method:
            if ident not in lane.questions:
                raise ValueError()
            lane.questions.remove(ident)
            self.write(acp_line(msg))
            return
        if method in ("session/load", "session/resume"):
            self.bind(lane, params.get("sessionId"))
        elif method == "session/new":
            if lane.session or any(
                v[0] is lane and v[2] == method for v in self.pending.values()
            ):
                raise ValueError()
        elif method in ("session/list", "quota/status"):
            if not lane.session or (method == "quota/status" and params):
                raise ValueError()
        elif not lane.session or params.get("sessionId") != lane.session:
            raise ValueError()
        if method == "session/prompt":
            lane.active = True
        if "id" in msg:
            self.call(method, params, lane, ident)
        else:
            self.write(acp_line(msg))

    async def images(self, lane, msg):
        params = msg["params"]
        if not lane.session or lane.session != params["sessionId"]:
            raise ValueError()
        ctx = lane.context
        root = (
            Path(ctx["tool"]).parent / "attachments"
            if ctx.get("local")
            else Path.home() / ".panetide/tmp/uploads" / ctx["chat"]
        )
        with contextlib.ExitStack() as opened:
            # Both adapters run in the same user and filesystem. Open every
            # input with the same no-follow and size checks before sending.
            try:
                documents = params.get("documents") or []
                resources = {
                    i: Path(path).as_uri()
                    for i, path in enumerate(params["files"])
                    if i in documents
                }
                files = [
                    opened.enter_context(
                        uploaded_image(Path(path), root, IMAGE_LIMIT, i in resources)  # noqa: F821
                    )
                    for i, path in enumerate(params["files"])
                ]
                if not files or not isinstance(params["text"], str):
                    raise ValueError()
            except (ValueError, OSError):
                lane.send(
                    acp_line(
                        dict(
                            jsonrpc="2.0",
                            id=msg["id"],
                            error=dict(code=-32602, message="无法读取对话附件"),
                        )
                    )
                )
                return
            ident = self.register("session/prompt", lane, msg["id"])
            lane.active = True
            self.deferred = []
            try:
                for data in image_prompt_parts(  # noqa: F821 - bundled with acp.py
                    ident,
                    lane.session,
                    files,
                    params["text"],
                    resources,
                    params.get("audio") is True,
                ):
                    self.child.stdin.write(data)
                    await self.child.stdin.drain()
            except (OSError, RuntimeError):
                # Never append another conversation to a broken JSON frame.
                self.closed.set()
                raise
            finally:
                rest, self.deferred = self.deferred, None
                if not self.closed.is_set():
                    for data in rest:
                        self.write(data)

    def receive(self, packet):
        msg = json.loads(packet)
        if "method" in msg:
            if msg["method"] == "panetide/workspace":
                self.workspace = packet
                for lane in self.clients:
                    if lane.initialized:
                        lane.send(packet)
                return
            params = msg.get("params") or {}
            if not isinstance(params, dict):
                return
            sid = params.get("sessionId")
            if (
                sid is None
                and msg["method"] == "quota/status_update"
                and "id" not in msg
            ):
                # A provider-wide window is shared only within this same
                # process. User input, approvals and history always need a session.
                for client in self.clients:
                    if client.session:
                        client.send(packet)
                return
            if not isinstance(sid, str):
                return
            lane = self.sessions.get(sid) or self.workers.get(sid)
            if lane:
                update = params.get("update") or {}
                if not isinstance(update, dict):
                    return
                if (
                    msg["method"] == "session/update"
                    and update.get("sessionUpdate") == "subagent_update"
                ):
                    child = update.get("sessionId")
                    if (
                        not isinstance(child, str)
                        or not 0 < len(child) <= 160
                        or child in self.sessions
                        or self.workers.get(child, lane) is not lane
                    ):
                        return
                    self.workers[child] = lane
                if "id" in msg:
                    lane.questions.add(msg["id"])
                lane.send(packet)
            elif "id" in msg:
                self.write(
                    acp_line(
                        dict(
                            jsonrpc="2.0",
                            id=msg["id"],
                            error=dict(code=-32001, message="No active session"),
                        )
                    )
                )
            return
        request = self.pending.pop(msg.get("id"), None)
        if not request:
            return
        lane, original, method = request
        if method == "initialize":
            self.negotiated = {k: v for k, v in msg.items() if k in ("result", "error")}
            for peer in self.clients:
                if peer.initialized:
                    peer.send(
                        acp_line(
                            dict(jsonrpc="2.0", id=peer.init_id, **self.negotiated)
                        )
                    )
            return
        if method == "session/new" and isinstance(msg.get("result"), dict):
            sid = msg["result"].get("sessionId")
            if lane not in self.clients:
                if sid and sid not in self.sessions:
                    self.call("session/close", dict(sessionId=sid))
                return
            try:
                self.bind(lane, sid)
            except ValueError:
                lane.writer.close()
                return
        if lane not in self.clients:
            return
        if method == "session/prompt":
            lane.active = any(
                peer is lane and op == "session/prompt"
                for peer, _, op in self.pending.values()
            )
            self.warm = (
                not lane.active
                and (msg.get("result") or {}).get("stopReason") == "end_turn"
            )
        if method == "session/list" and isinstance(msg.get("result"), dict):
            rows = msg["result"].get("sessions") or []
            msg["result"] = {
                "sessions": [r for r in rows if r.get("sessionId") == lane.session]
            }
        msg["id"] = original
        lane.send(acp_line(msg))

    async def output(self):
        try:
            while packet := await self.child.stdout.readline():
                self.receive(packet)
                if self.deferred is None:
                    await self.child.stdin.drain()
        finally:
            self.closed.set()

    def remove(self, lane):
        self.clients.discard(lane)
        self.workers = {
            sid: peer for sid, peer in self.workers.items() if peer is not lane
        }
        if lane.session and self.sessions.get(lane.session) is lane:
            self.sessions.pop(lane.session)
            for ident in lane.questions:
                self.write(
                    acp_line(
                        dict(
                            jsonrpc="2.0",
                            id=ident,
                            error=dict(code=-32001, message="Session closed"),
                        )
                    )
                )
            if lane.active:
                self.write(
                    acp_line(
                        dict(
                            jsonrpc="2.0",
                            method="session/cancel",
                            params=dict(sessionId=lane.session),
                        )
                    )
                )
            self.call("session/close", dict(sessionId=lane.session))
        for key, (client, _, method) in tuple(self.pending.items()):
            if client is lane:
                if method == "session/new":
                    self.pending[key] = (None, None, method)
                else:
                    del self.pending[key]
        if not self.clients:
            # The lease, tools and session have already been released. A
            # healthy worker can reuse its model catalog on a quick return.
            delay = 180 if self.supervised and self.warm and not lane.active else 0.35
            self.timer = asyncio.get_running_loop().call_later(delay, self.closed.set)

    async def connect(self, reader, writer):
        lane = None
        try:
            first = await asyncio.wait_for(reader.readline(), 5)
            if len(first) > 65536 or self.closed.is_set():
                return
            hello = json.loads(first)
            if "route" in hello:
                peer = self.sessions.get(hello["route"])
                writer.write(acp_line(peer.context if peer else None))
                await writer.drain()
                return
            uuid.UUID(hello["chat"])
            if self.timer:
                self.timer.cancel()
            lane = AcpLane(writer, hello)
            self.clients.add(lane)
            writer.write(b"ready\n")
            while packet := await reader.readline():
                async with self.writing:
                    msg = json.loads(packet)
                    if msg.get("method") == "panetide/images":
                        await self.images(lane, msg)
                    else:
                        self.forward(lane, msg)
                    await self.child.stdin.drain()
        except (
            OSError,
            ValueError,
            TypeError,
            KeyError,
            AttributeError,
            asyncio.TimeoutError,
        ):
            pass
        finally:
            writer.close()
            if lane:
                self.remove(lane)

    async def serve(self, listener):
        self.timer = asyncio.get_running_loop().call_later(12, self.closed.set)
        async with await asyncio.start_unix_server(
            self.connect, sock=listener, limit=ACP_LIMIT
        ):
            task = asyncio.create_task(self.output())
            try:
                await self.closed.wait()
            finally:
                for peer in self.clients:
                    peer.writer.close()
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


async def acp_host(listener, cmd, cwd, env, lifetime=None):
    child = await asyncio.create_subprocess_exec(
        *cmd,
        cwd=cwd,
        env=env,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=ACP_LIMIT,
        start_new_session=True,
    )
    try:
        router = AcpRouter(child)
        if lifetime is not None:
            asyncio.get_running_loop().add_reader(lifetime, router.closed.set)
            router.supervised = True
        await router.serve(listener)
    finally:
        if lifetime is not None:
            asyncio.get_running_loop().remove_reader(lifetime)
            os.close(lifetime)
        child.stdin.close()
        for delay, sig in ((1.5, signal.SIGTERM), (0.6, signal.SIGKILL)):
            try:
                await asyncio.wait_for(child.wait(), delay)
                break
            except asyncio.TimeoutError:
                if child.returncode is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, sig)


def start_acp_host(folder, cmd, cwd, env, variable):
    path = folder / "router"
    path.unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(str(path))
    listener.listen(16)
    info = path.lstat()
    # Never inherit an adapter's stdin/out, conversation lock, or credentials.
    pid = os.fork()
    if pid:
        listener.close()
        os.waitpid(pid, 0)
        return
    try:
        os.setsid()
        if os.fork():
            os._exit(0)
        lifetime = env.pop("PANETIDE_ACP_LIFETIME", None)
        # Antigravity needs another model service handshake after a cold
        # launch. Retain only the scoped router supervised by this SSH bus.
        lifetime = (
            int(lifetime)
            if lifetime and variable == "ANTIGRAVITY_ROOT_CONVERSATION_ID"
            else None
        )
        keep = {listener.fileno()}
        if lifetime is not None:
            keep.add(lifetime)
            os.set_inheritable(lifetime, False)
        start = 0
        for fd in sorted(keep):
            os.closerange(start, fd)
            start = fd + 1
        os.closerange(
            start, min(1048576, resource.getrlimit(resource.RLIMIT_NOFILE)[0])
        )
        for _ in range(3):
            os.open(os.devnull, os.O_RDWR)
        if not env.get("PANETIDE_ACP_WORKSPACE"):
            tool = folder / "pt"
            tool.unlink(missing_ok=True)
            with tool.open("x") as f:
                f.write(ACP_TOOL.format(variable=variable))
            tool.chmod(0o700)
            (folder / "panetide").unlink(missing_ok=True)
            (folder / "panetide").symlink_to("pt")
            env["PATH"] = str(folder) + ":" + env["PATH"]
        if variable == "PANETIDE_NATIVE_SESSION":
            hook = folder / "session.mjs"
            hook.unlink(missing_ok=True)
            with hook.open("x") as f:
                f.write(OPENCODE_HOOK)
            config = json.loads(env.get("OPENCODE_CONFIG_CONTENT") or "{}")
            config.setdefault("plugin", []).append(hook.as_uri())
            env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
        env["PANETIDE_ACP_ROUTER"] = str(path)
        asyncio.run(acp_host(listener, cmd, cwd, env, lifetime))
    finally:
        with contextlib.suppress(OSError):
            if os.path.samestat(path.lstat(), info):
                for name in ("router", "pt", "panetide", "session.mjs"):
                    (folder / name).unlink(missing_ok=True)
                folder.rmdir()
        os._exit(0)


@contextlib.contextmanager
def acp_connection(params, env, args, variable, local):
    # The opaque group is minted by the desktop or its SSH broker. Tool scopes
    # at different accounts, launchers, workspaces or app lifetimes never mix.
    exe = Path(params["executable"])
    group = params.get("pool") or env.get("PANETIDE_ACP_GROUP")
    pooled = variable and group and hasattr(os, "fork")
    if params["agent"] == "opencode" and pooled:
        config = (
            Path(env.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "opencode"
        )
        ready = config / "node_modules/@opencode-ai/plugin/package.json"
        try:
            options = json.loads(env.get("OPENCODE_CONFIG_CONTENT") or "{}")
            if (
                not ready.is_file()
                or not isinstance(options.get("plugin", []), list)
                or params.get("published")
                or env.get("OPENCODE_PURE")
            ):
                pooled = False
        except (ValueError, AttributeError):
            pooled = False
    if params.get("published") and variable:
        try:
            config = json.loads((exe.parent / "provider.json").read_text())
            if config.get("sessionRoutes", {}).get(params["agent"]) != variable:
                pooled = False
                if config["programs"]["arguments"][params["agent"]] == [
                    "acp",
                    "--process-per-session",
                ]:
                    args = ["acp", "--process-per-session"]
        except (OSError, KeyError, ValueError, TypeError):
            pooled = False
    if not pooled:
        yield None, args
        return
    tool = env.get("PANETIDE_CLI") if local else str(Path.home() / ".panetide/bin/pt")
    context = dict(
        tool=tool,
        chat=params["id"],
        local=local,
        env={k: env[k] for k in ACP_PRIVATE if k in env},
    )
    common = {k: v for k, v in env.items() if k not in ACP_PRIVATE}
    if local and tool:
        common["PATH"] = os.pathsep.join(
            d for d in env["PATH"].split(os.pathsep) if d != str(Path(tool).parent)
        )
    st = exe.stat()
    key = [
        group,
        params["agent"],
        str(exe),
        st.st_ino,
        st.st_mtime_ns,
        params["owner"],
        params["cwd"],
        params.get("remoteWorkspace"),
        params.get("workspaceScope"),
        {
            k: v
            for k, v in common.items()
            if k.startswith(
                ("XDG_", "ANTIGRAVITY_", "AGY_", "DSH_", "DEEPSEEK_", "OPENCODE_")
            )
            or k in ("HOME", "PATH")
        },
    ]
    name = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()[:32]
    folder = Path("/tmp") / ("panetide-acp-" + str(os.getuid()) + "-" + name)
    with socket.socket(socket.AF_UNIX) as link:
        link.settimeout(8)
        folder.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise PermissionError()
            fcntl.flock(fd, fcntl.LOCK_EX)
            path = folder / "router"
            try:
                link.connect(str(path))
            except (FileNotFoundError, ConnectionRefusedError):
                start_acp_host(
                    folder, [str(exe), *args], params["cwd"], common, variable
                )
                link.connect(str(path))
        finally:
            os.close(fd)
        link.sendall(acp_line(context))
        with link.makefile("rb", buffering=0) as output, link.makefile("wb") as pipe:
            if output.readline(16) != b"ready\n":
                raise OSError("ACP connection closed")
            link.settimeout(None)
            from types import SimpleNamespace

            yield SimpleNamespace(stdin=pipe, stdout=output, shared_images=True), args
