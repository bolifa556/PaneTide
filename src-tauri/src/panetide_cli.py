#!/usr/bin/env python3
"""PaneTide CLI. Installed by the desktop on a live device connection."""

import argparse
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import uuid
from pathlib import Path

ROOT = Path.home() / ".panetide"
HERE = Path(__file__).resolve()
LOCAL = HERE == Path(os.environ.get("PANETIDE_CLI", "")).resolve()
SESSION, _, LOCAL_CHAT = (
    os.environ.get("PANETIDE_CONTEXT", "").partition("/") if LOCAL else ("", "", "")
)


def local_packet(data):
    if LOCAL:
        data["session"] = str(uuid.UUID(SESSION))
    return json.dumps(data, ensure_ascii=False).encode()


def endpoint(owner=None):
    if LOCAL:
        return str(HERE.parent / "link")
    # A shared ACP provider exposes only a disposable local socket. A terminal
    # ticket may carry the real desktop route, which is not a container path.
    route = os.environ.get("PANETIDE_SHARED_ROUTE") or owner
    return str(ROOT / ("d-" + uuid.UUID(str(route)).hex + ".sock"))


def channel(owner=None, timeout=None):
    dest = endpoint(owner)
    if os.name == "nt" and LOCAL:
        port, proof = Path(dest).read_text(encoding="ascii").split("\n")
        if len(proof) != 32 or uuid.UUID(proof).hex != proof:
            raise ValueError("无效的会话入口")
        peer = socket.create_connection(("127.0.0.1", int(port)), timeout=5)
        peer.sendall(proof.encode("ascii"))
        peer.settimeout(timeout)
        return peer
    peer = socket.socket(socket.AF_UNIX)
    peer.settimeout(timeout)
    try:
        peer.connect(dest)
        return peer
    except OSError:
        peer.close()
        raise


def resolve_chat(explicit):
    if explicit:
        return uuid.UUID(explicit)
    if LOCAL:
        return uuid.UUID(LOCAL_CHAT)
    terminal = os.environ.get("PANETIDE_TERMINAL")
    if terminal:
        return uuid.UUID(terminal)
    bound = os.environ.get("PANETIDE_CHAT")
    raw_thread = os.environ.get("CODEX_THREAD_ID")
    if not raw_thread and not bound:
        raise ValueError("无法识别当前对话，请从 PaneTide 对话内运行 pt")
    thread = uuid.UUID(raw_thread) if raw_thread else None
    if bound:
        chat = uuid.UUID(bound)
        path = ROOT / "threads" / str(chat)
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 4096:
            raise ValueError("当前对话未关联，请重新连接")
        mapped = uuid.UUID(json.loads(path.read_text())["thread"])
        if thread and mapped != thread:
            generation = uuid.UUID(os.environ.get("PANETIDE_GENERATION", "")).hex
            side = ROOT / "locks" / ("side-" + generation)
            if side.is_symlink() or not side.is_file() or side.stat().st_size > 8192:
                raise ValueError("侧聊已断开")
            binding = json.loads(side.read_text())
            if binding.get("parent") != str(mapped) or str(thread) not in binding.get(
                "threads", []
            ):
                raise ValueError("对话身份不一致，请重新连接")
        return chat
    matches = []
    for path in (ROOT / "threads").iterdir():
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 4096:
            continue
        try:
            if json.loads(path.read_text()).get("thread") == str(thread):
                matches.append(uuid.UUID(path.name))
        except (OSError, ValueError, AttributeError):
            continue
    if len(matches) != 1:
        raise ValueError("无法唯一识别当前对话，请重新连接")
    return matches[0]


def chat_owner(chat):
    if LOCAL:
        return None
    if os.environ.get("PANETIDE_SHARED_ROUTE"):
        return uuid.UUID(os.environ["PANETIDE_SHARED_ROUTE"])
    route = os.environ.get("PANETIDE_ROUTE")
    if route:
        import fcntl

        path = ROOT / "locks" / ("live-" + chat.hex)
        with os.fdopen(
            os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        ) as lease:
            try:
                fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                binding = json.loads(lease.read(8192))
                generation = os.environ.get("PANETIDE_GENERATION")
                if (
                    binding["owner"] == route
                    and (not generation or binding.get("generation") == generation)
                    and path.stat().st_ino == os.fstat(lease.fileno()).st_ino
                ):
                    return uuid.UUID(route)
        raise ValueError("会话连接已失效，请重新连接")
    session = "r" + chat.hex
    owner = uuid.UUID(
        subprocess.check_output(
            [
                "tmux",
                "-L",
                "panetide-" + session,
                "show-options",
                "-qv",
                "-t",
                session,
                "@panetide_owner",
            ],
            timeout=3,
            text=True,
        ).strip()
    )
    return owner


def request(chat, op, args):
    owner = chat_owner(chat)
    data = local_packet({"chatId": str(chat), "tool": op, "args": args})
    if len(data) > 65535:
        raise ValueError("Request too large")
    with channel(owner, None if op == "server_ssh" else 160) as conn:
        conn.sendall(data + b"\n")
        # server_ssh is already bounded per pipe, before JSON escaping.
        # Two 8 MiB pipes, up to six JSON characters per control byte.
        limit = (2 * 8 * 6 + 1 if op == "server_ssh" else 1) * 1024 * 1024
        reply = json.loads(conn.makefile("rb").readline(limit))
    if reply.get("ok") is not True:
        raise ValueError(reply.get("result", "Device unavailable"))
    return reply


def receive_exact(sock, length):
    parts = bytearray()
    while len(parts) < length:
        data = sock.recv(length - len(parts))
        if not data:
            raise ValueError("终端已断开，无法确认执行结果。未自动重试。")
        parts.extend(data)
    return parts


def interact(sock, interactive):
    # Frames carry input and output only. The target already holds the approved command.
    import select
    import shutil
    import signal
    import struct

    source = sys.stdin.fileno()
    resize = threading.Event()
    interrupt = threading.Event()
    stopped = threading.Event()

    def send(tag, data=b""):
        sock.sendall(struct.pack("!BI", tag, len(data)) + data)

    def dimensions():
        cols, rows = shutil.get_terminal_size()
        send(3, struct.pack("!HH", min(cols, 800), min(rows, 400)))

    def upload():
        eof = False
        try:
            while not stopped.is_set():
                if interactive and resize.is_set():
                    resize.clear()
                    dimensions()
                if interrupt.is_set():
                    interrupt.clear()
                    send(4)
                if eof:
                    stopped.wait(0.2)
                elif os.name == "nt" or select.select([source], [], [], 0.2)[0]:
                    chunk = os.read(source, 32768)
                    send(1 if chunk else 2, chunk)
                    eof = not chunk
        except OSError:
            if not stopped.is_set():
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    old = None
    previous = {}
    try:
        if interactive and os.name != "nt" and os.isatty(source):
            import termios
            import tty

            old = termios.tcgetattr(source)
            tty.setraw(source)
            previous[signal.SIGWINCH] = signal.signal(
                signal.SIGWINCH, lambda *_: resize.set()
            )
        if interactive:
            dimensions()
        previous[signal.SIGINT] = signal.signal(
            signal.SIGINT, lambda *_: interrupt.set()
        )
        threading.Thread(target=upload, daemon=True).start()
        while True:
            tag, n = struct.unpack("!BI", receive_exact(sock, 5))
            if tag == 13 and n == 4:
                return min(255, struct.unpack("!I", receive_exact(sock, 4))[0])
            if tag not in (11, 12) or n > 32768:
                raise ValueError("终端返回了无效数据")
            stream = sys.stdout.buffer if tag == 11 else sys.stderr.buffer
            stream.write(receive_exact(sock, n))
            stream.flush()
    finally:
        stopped.set()
        if old is not None:
            termios.tcsetattr(source, termios.TCSADRAIN, old)
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def connect(chat, fields, command, tool="terminal_connect"):
    fields["mode"] = "pty" if command is None else "exec"
    if command is not None:
        fields["command"] = command
    if LOCAL and tool == "workspace":
        ws = json.loads(os.environ.get("PANETIDE_WORKSPACE", "{}"))
        if "server" in fields or ws.get("kind") == "server":
            with channel(timeout=160) as sock:
                sock.sendall(
                    local_packet(
                        {
                            "workspaceStream": {
                                "tool": tool,
                                "args": fields,
                                "chatId": str(chat),
                            }
                        }
                    )
                    + b"\n"
                )
                if sock.recv(1) != b"1":
                    raise ValueError(
                        sock.recv(1024).decode(errors="replace") or "工作区已断开"
                    )
                sock.settimeout(None)
                return interact(sock, command is None)
        if not ws or (
            ws.get("kind") == "device"
            and ws.get("id") == os.environ.get("PANETIDE_MACHINE")
        ):
            if ws:
                os.chdir(ws["path"])
            if os.name == "nt":
                program = ["powershell.exe", "-NoLogo", "-NoProfile"]
                if command is not None:
                    program.extend(["-Command", command])
                return subprocess.call(program)
            shell = os.environ.get("SHELL") or "/bin/sh"
            os.execv(
                shell, [shell, "-i"] if command is None else [shell, "-c", command]
            )
    info = json.loads(request(chat, tool, fields)["result"])
    if info.get("terminal") != 1:
        raise ValueError("目标设备需要更新 PaneTide")
    if "tunnel" in info:
        path = chat_owner(chat)
        header = {"proxy": str(uuid.UUID(info["tunnel"]))}
    else:
        path = uuid.UUID(info["route"])
        header = {"reverse": str(uuid.UUID(info["reverse"]))}
    with channel(path, 8) as sock:
        sock.sendall(local_packet(header) + b"\n")
        if sock.recv(1) != b"1":
            raise ValueError("终端授权已失效，请检查目标设备的终端控制")
        sock.settimeout(None)
        if sys.stderr.isatty() and "device" in fields:
            print("个人设备 · " + fields["device"], file=sys.stderr)
        return interact(sock, command is None)


# Transfer workers run in the authenticated terminal, including when a
# personal device has no SSH server. Keep stdin/stdout binary and diagnostics
# on stderr. An interrupted sender never produces a commit record.
COPY_WORKER = r"""
import os,sys,stat,json,tempfile,hashlib,shutil,signal
from pathlib import Path
mode,raw,recurse,base=sys.argv[1:]
p=Path(raw).expanduser()
if not p.name:sys.exit("请选择具体的文件或目录")
def name(path):
    if not isinstance(path,str) or not path or path in ('.','..') or '/' in path or '\\' in path or not path.isprintable() or (os.name=="nt" and (":" in path or path.endswith((" ",".")))):
        raise ValueError("文件名无效")
    return path
def frame(row):
    sys.stdout.buffer.write((json.dumps(row,ensure_ascii=True)+'\n').encode())
def read():
    line=sys.stdin.buffer.readline(32769)
    if not line.endswith(b'\n') or len(line)>32768:raise ValueError("传输中断或文件名过长")
    return json.loads(line)
def send(item,parts):
    m=item.lstat()
    if os.name=="nt" and item.is_junction():raise ValueError("不复制目录连接")
    if stat.S_ISDIR(m.st_mode):
        if recurse!='1':raise ValueError("复制目录需要 -r")
        frame(["dir",parts])
        with os.scandir(item) as stream:
            for entry in stream:
                if entry.name.startswith('.pt-copy-'):raise ValueError("目录正在传输，请勿复制到自身内部")
                send(item/entry.name,parts+[name(entry.name)])
        return
    if not stat.S_ISREG(m.st_mode):raise ValueError("不复制链接或特殊文件 · "+str(item))
    with os.fdopen(os.open(item,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0)|getattr(os,"O_BINARY",0)),'rb') as f:
        if not os.path.samestat(m,os.fstat(f.fileno())):raise ValueError("来源文件发生变化")
        frame(["file",parts,m.st_size])
        digest=hashlib.sha256()
        left=m.st_size
        while left:
            b=f.read(min(left,262144))
            if not b:raise ValueError("来源文件被截断")
            sys.stdout.buffer.write(b)
            digest.update(b)
            left-=len(b)
        if m.st_mtime_ns!=os.fstat(f.fileno()).st_mtime_ns:raise ValueError("传输期间来源文件已修改")
        frame(["end",digest.hexdigest()])
def receive(path):
    if path.is_symlink():raise ValueError("请选择真实目录")
    if path.is_dir():path=path/name(base)
    if path.is_symlink() or path.exists():raise ValueError("目标已存在，请指定新文件名 · "+str(path))
    if not path.parent.is_dir():raise ValueError("目标目录不存在 · "+str(path.parent))
    with tempfile.TemporaryDirectory(dir=path.parent,prefix='.pt-copy-') as temp:
        start=Path(temp)/'content'
        total=0
        while True:
            row=read()
            if row==["done"]:break
            typ,parts=row[:2]
            if not isinstance(parts,list) or len(parts)>256:raise ValueError("路径无效")
            dest=start.joinpath(*(name(part) for part in parts))
            if typ=="dir" and recurse=='1':dest.mkdir(mode=0o700)
            elif typ=="file" and type(row[2]) is int and row[2]>=0:
                digest=hashlib.sha256()
                left=row[2]
                with dest.open('xb') as file:
                    while left:
                        b=sys.stdin.buffer.read(min(left,262144))
                        if not b:raise ValueError("传输已中断")
                        file.write(b)
                        digest.update(b)
                        total+=len(b)
                        left-=len(b)
                if read()!=["end",digest.hexdigest()]:raise ValueError("文件校验未通过")
            else:raise ValueError("传输数据无效")
        if not start.exists() or sys.stdin.buffer.read(1):raise ValueError("传输数据不完整")
        if start.is_file():os.link(start,path)
        elif not os.path.lexists(path):os.rename(start,path)
        else:raise ValueError("目标目录已存在")
        print(str(path),total,"bytes")
def stop(*args):raise SystemExit(130)
for sig in {signal.SIGTERM,getattr(signal,"SIGHUP",signal.SIGTERM)}:signal.signal(sig,stop)
os.umask(0o077)
try:
    if mode=="read":
        name(p.name)
        send(p,[])
        frame(["done"])
    else:receive(p)
except (OSError,ValueError,TypeError,IndexError) as exc:sys.exit(str(exc))
"""


def copy_files(args, chat):
    import shlex

    parser = argparse.ArgumentParser(
        prog="pt cp",
        description="pt cp [-r] [@设备:]来源 [@设备:]目标，@workspace: 表示项目。仅创建新文件。",
    )
    parser.add_argument("-r", action="store_true")
    parser.add_argument("source")
    parser.add_argument("destination")
    opt = parser.parse_args(args)

    def side(value):
        if not value.startswith("@"):
            return None, value
        prefix = next((p for p in ("@server:", "@device:") if value.startswith(p)), "@")
        label, sep, path = value[len(prefix) :].partition(":")
        if not label or not sep or not path:
            parser.error("目标格式为 @设备:路径")
        return prefix + label, path

    source, original = side(opt.source)
    dest, final = side(opt.destination)
    if not original.strip() or not final.strip():
        parser.error("请选择文件路径")
    if (
        opt.r
        and dest == source
        and not dest
        and Path(original).resolve() in Path(final).resolve().parents
    ):
        parser.error("不能将目录复制到自身内部")

    def command(machine, mode, path):
        vector = [
            "python3",
            "-I",
            "-c",
            COPY_WORKER,
            mode,
            path,
            "1" if opt.r else "0",
            Path(original).name,
        ]
        if not machine:
            vector[0] = sys.executable
            return vector
        target = [] if machine == "@workspace" else [machine]
        return [
            sys.executable,
            sys.argv[0],
            "--chat",
            str(chat),
            *target,
            shlex.join(vector),
        ]

    sender = subprocess.Popen(
        command(source, "read", original),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
    )
    receiver = None
    try:
        receiver = subprocess.Popen(command(dest, "write", final), stdin=sender.stdout)
        sender.stdout.close()
        result = receiver.wait()
        if result and sender.poll() is None:
            sender.terminate()
        return result or sender.wait()
    finally:
        for task in (receiver, sender):
            if task and task.poll() is None:
                task.terminate()
                try:
                    task.wait(2)
                except subprocess.TimeoutExpired:
                    task.kill()
                    task.wait()


def main(argv):
    if Path(sys.argv[0]).name == "pt" or (
        LOCAL and os.name == "nt" and os.getenv("PANETIDE_ENTRY") == "pt"
    ):
        pt = argparse.ArgumentParser(
            prog="pt",
            description="pt [@目标] [命令]，pt list [--json]，pt cp [-r] 来源 目标，pt chat ID [关键词]，pt [@目标] browser|desktop help",
        )
        pt.add_argument("--chat", help=argparse.SUPPRESS)
        pt.add_argument("--browser", choices=["chrome", "edge"])
        pt.add_argument("--title", help="本次操作的简短说明")
        pt.add_argument("parts", nargs=argparse.REMAINDER)
        opts = pt.parse_args(argv)
        args = opts.parts
        chat = resolve_chat(opts.chat)
        target = None
        if args and args[0].startswith("@"):
            name = args.pop(0)[1:]
            if not name:
                pt.error("请指定设备名或 ID")
            target = json.loads(request(chat, "locate", {"name": name})["result"])
        if args[:1] == ["--title"]:
            if len(args) < 3 or opts.title:
                pt.error("请提供一条操作说明")
            opts.title = args[1]
            args = args[2:]
        if not target and args[:1] == ["chat"]:
            parser = argparse.ArgumentParser(
                prog="pt chat", description="查阅引用的对话、发送协商消息或等待对应回复"
            )
            # Old prompts can still name read/search. All requests use the same tool.
            values = args[1:]
            alias = values.pop(0) if values[:1] in (["read"], ["search"]) else None
            parser.add_argument("id", type=uuid.UUID)
            parser.add_argument("query", nargs="?")
            parser.add_argument("--last", type=int, default=10)
            group = parser.add_mutually_exclusive_group()
            group.add_argument("--before", type=int)
            group.add_argument("--turn", type=int)
            group.add_argument("--cursor")
            group.add_argument("--send", help="向用户指定的对话发送一条消息")
            group.add_argument(
                "--wait", action="store_true", help="等待最近一条或指定请求的回复"
            )
            parser.add_argument(
                "--request", type=uuid.UUID, help="指定等待或重试投递的请求编号"
            )
            parser.add_argument(
                "--timeout", type=int, help="最长等待秒数，0 为立即查询，默认 120"
            )
            parser.add_argument(
                "--also",
                action="append",
                type=uuid.UUID,
                default=[],
                help="同时等待另一条对话，可重复",
            )
            parser.add_argument(
                "--after", type=int, help="等待指定回执游标之后的新状态"
            )
            parser.add_argument(
                "--meta", action="store_true", help="仅查看对话记录状态"
            )
            parser.add_argument(
                "--tools", action="store_true", help="包含公开工具记录及压缩摘要"
            )
            action = parser.parse_args(values)
            if action.request and not (action.wait or action.send is not None):
                parser.error("--request 仅用于发送或等待")
            if (
                action.also or action.after is not None or action.timeout is not None
            ) and not action.wait:
                parser.error("--also、--after 和 --timeout 仅用于等待")
            if action.after is not None and (action.after < 0 or not action.request):
                parser.error("--after 需要有效的游标及 --request")
            if (
                (action.meta or action.tools)
                and (alias or action.wait or action.send is not None)
                or (
                    action.meta
                    and (
                        action.tools
                        or action.query
                        or action.cursor
                        or action.turn
                        or action.before is not None
                    )
                )
            ):
                parser.error("请单独查阅对话记录或状态")
            if action.send is not None or action.wait:
                if (
                    alias
                    or action.query
                    or action.last != 10
                    or str(action.id) == str(chat)
                ):
                    parser.error("请指定另一条对话，发送和等待不能同时查阅历史")
                fields = dict(id=str(action.id))
                if action.send is not None:
                    if not action.send.strip() or len(action.send.encode()) > 32768:
                        parser.error("消息不能为空或超过 32 KB")
                    fields["send"] = action.send
                    fields["request"] = str(action.request or uuid.uuid4())
                    print(request(chat, "chat", fields)["result"])
                    return 0
                if action.timeout is not None and not 0 <= action.timeout <= 120:
                    parser.error("等待时间为 0 到 120 秒")
                if action.also:
                    targets = [action.id, *action.also]
                    if (
                        len(targets) > 8
                        or len(set(targets)) != len(targets)
                        or chat in targets
                    ):
                        parser.error("请选择最多 8 条不同的其他对话")
                    fields["also"] = [str(t) for t in action.also]
                if action.after is not None:
                    fields["after"] = action.after
                fields.update(
                    wait=True,
                    timeout=action.timeout if action.timeout is not None else 120,
                    request=str(action.request) if action.request else None,
                )
                print(request(chat, "chat", fields)["result"])
                return 0
            if alias and (alias == "search") != bool(action.query):
                parser.error("请用 pt chat ID [关键词]")
            if action.query is not None and not action.query.strip():
                parser.error("关键词不能为空")
            if action.turn is not None and not 1 <= action.turn <= 2**63 - 1:
                parser.error("轮次从 1 开始")
            if action.before is not None and not -(2**63) <= action.before < 2**63:
                parser.error("无效的分页位置")
            if action.cursor is not None and (not action.cursor or action.query):
                parser.error("续读请使用 pt chat ID --cursor 游标")
            if not 1 <= action.last <= 100:
                parser.error("--last 支持每页 1 到 100 轮")
            fields = dict(
                id=str(action.id),
                last=action.last,
                before=action.before,
                query=action.query,
                turn=action.turn,
                cursor=action.cursor,
                legacySeq=bool(alias),
                meta=action.meta,
                tools=action.tools,
            )
            print(request(chat, "chat", fields)["result"])
            return 0
        if not target and args and args[0] == "cp":
            return copy_files(args[1:], chat)
        if not target and args == ["list", "--json"]:
            print(request(chat, "device_directory", {})["result"])
            return 0
        if not target and args == ["list"]:
            print(request(chat, "devices", {})["result"])
            return 0
        if args and args[0] in ("help", "desktop", "browser", "info"):
            if target and target["kind"] != "device":
                pt.error("浏览器与电脑控制需要个人设备")
            argv = ["--chat", str(chat)]
            if opts.title:
                argv += ["--title", opts.title]
            if opts.browser:
                argv += ["--browser", opts.browser]
            if target:
                argv += ["--device", target["id"]]
            argv += args
        else:
            if len(args) > 1 or opts.browser:
                pt.error("请把整条命令放在引号内")
            command = args[0] if args else None
            if not target:
                return connect(chat, {}, command, "workspace")
            if target["kind"] == "server":
                return connect(chat, {"server": target["id"]}, command, "workspace")
            if LOCAL and target["id"] == os.environ.get("PANETIDE_MACHINE"):
                os.chdir(Path.home())
                shell = os.environ.get("SHELL") or "/bin/sh"
                os.execv(
                    shell, [shell, "-i"] if command is None else [shell, "-c", command]
                )
            return connect(chat, {"device": target["id"]}, command)
    parser = argparse.ArgumentParser(
        prog="panetide",
        description="个人电脑用 device，服务器用 server。先用 devices 确认名称或 ID。",
        epilog="panetide devices | panetide device NAME [COMMAND] | panetide server NAME COMMAND",
    )
    parser.add_argument("--chat")
    parser.add_argument("--title")
    parser.add_argument("--device", help="Target for info, browser or desktop")
    parser.add_argument("--browser", choices=["edge", "chrome"])
    parser.add_argument(
        "group",
        choices=["devices", "info", "help", "browser", "desktop", "device", "server"],
    )
    parser.add_argument("args", nargs=argparse.REMAINDER)
    opts = parser.parse_args(argv)
    group = opts.group
    if group in ("device", "server") and opts.args == ["--help"]:
        parser.print_help()
        return 0
    chat = resolve_chat(opts.chat)
    fields = {}
    if opts.device:
        fields["device"] = opts.device
    if group in ("device", "server"):
        if (
            opts.device is not None
            or opts.browser
            or len(opts.args) not in (1, 2)
            or not opts.args[0].strip()
        ):
            parser.error("请指定目标名称或 ID，并将命令放在引号内")
        name = opts.args[0]
        command = opts.args[1] if len(opts.args) == 2 else None
        if group == "device":
            return connect(chat, {"device": name}, command)
        if not command:
            parser.error("服务器操作需要指定命令")
        result = request(chat, "server_ssh", {"server": name, "command": command})
        if sys.stderr.isatty():
            print("服务器 · " + name, file=sys.stderr)
        print(result["result"], end="")
        return 0
    if group in ("browser", "desktop"):
        if not opts.args or opts.args == ["help"] or opts.args == ["--help"]:
            fields["plugin"] = group
            op = "help"
        else:
            op = group + "_" + opts.args[0]
            pairs = iter(opts.args[1:])
            for pair in pairs:
                if pair == "--title":
                    if opts.title:
                        parser.error("请只提供一条操作说明")
                    opts.title = next(pairs, None)
                    if not opts.title:
                        parser.error("缺少操作说明")
                    continue
                k, sep, v = pair.partition("=")
                if not sep or k in fields or k in ("device", "browser", "_ptTitle"):
                    parser.error("Expected unique name=value arguments")
                fields[k] = v
            title = (opts.title or "").strip()
            if 0 < len(title) <= 60 and all(ch.isprintable() for ch in title):
                fields["_ptTitle"] = title
            if group == "browser" and opts.browser:
                fields["browser"] = opts.browser
    else:
        if opts.args:
            parser.error("Unexpected arguments")
        op = "device_info" if group == "info" else group
    reply = request(chat, op, fields)
    result = reply["result"]
    if op == "help" and "plugin" in fields:
        result = result.replace(fields["plugin"] + "_", fields["plugin"] + " ")
        print("Pass fields as name=value. ? means optional.")
    print(result)
    if reply.get("image"):
        data = base64.b64decode(reply["image"], validate=True)
        if not data.startswith(b"\xff\xd8") or len(data) > 562500:
            raise ValueError("Invalid screenshot")
        # Keep captures with their owning conversation, away from the public
        # temporary directory. Upload cleanup owns this tree on the server.
        folder = (
            HERE.parent / "attachments"
            if LOCAL
            else ROOT / "tmp" / "uploads" / str(chat)
        ) / "captures"
        if not LOCAL:
            for d in [ROOT / "tmp", ROOT / "tmp" / "uploads", folder.parent]:
                d.mkdir(exist_ok=True, mode=0o700)
                if (
                    d.is_symlink()
                    or d.stat().st_uid != os.getuid()
                    or d.stat().st_mode & 0o077
                ):
                    raise ValueError("截图目录不可用")
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        if folder.is_symlink() or (
            os.name != "nt" and folder.stat().st_uid != os.getuid()
        ):
            raise ValueError("截图目录不可用")
        os.chmod(folder, 0o700)
        with tempfile.NamedTemporaryFile(
            prefix="capture-", suffix=".jpg", delete=False, dir=folder
        ) as f:
            f.write(data)
            print(f.name)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (ConnectionRefusedError, FileNotFoundError):
        sys.exit("设备未连接，请检查 PaneTide 和终端控制")
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
