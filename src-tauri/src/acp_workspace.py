"""ACP client capabilities, bound to one active prompt and its local working directory."""

import contextlib
import difflib
import os
import re
import shlex
import signal
import stat
import subprocess
import uuid
from pathlib import Path


class AcpWorkspace:
    methods = frozenset(
        {
            "fs/read_text_file",
            "fs/write_text_file",
            "terminal/create",
            "terminal/output",
            "terminal/wait_for_exit",
            "terminal/kill",
            "terminal/release",
        }
    )
    # Byte budgets are for one JSON-RPC message and a terminal's scrolling tail.
    file_limit = 4 * 1024 * 1024

    def __init__(self, session, env):
        self.chat = session
        self.root = Path(session.cwd).resolve(strict=True)
        self.virtual = None
        self.env = env.copy()
        self.pending = {}
        self.tasks = {}

    def resolve(self, name, directory=False):
        if (
            not isinstance(name, str)
            or not name
            or len(name) > 4096
            or not name.isprintable()
        ):
            raise ValueError("缺少工作区路径")
        path = Path(name)
        if self.virtual and path.is_relative_to(self.virtual):
            path = path.relative_to(self.virtual)
        if not path.is_absolute():
            path = self.root / path
        if not path.is_relative_to(self.root) or self.root.parent == self.root:
            raise ValueError("仅允许当前工作区内的路径")
        relative = path.relative_to(self.root)
        current = self.root
        for part in relative.parts:
            key = part.casefold() if os.name == "nt" else part
            if os.name == "nt" and (
                ":" in part or part.endswith((" ", ".")) or os.path.isreserved(part)
            ):
                raise ValueError("此路径不可用")
            if key in {
                "..",
                ".ssh",
                ".gnupg",
                ".panetide",
                ".codex",
                ".aws",
                ".docker",
                ".git",
                ".netrc",
                ".env",
                "auth.json",
            } or key.startswith(".env."):
                raise ValueError("此路径不可用")
            current = current / part
            if current.is_symlink() or (os.name == "nt" and current.is_junction()):
                raise ValueError("请使用工作区内的真实路径")
        if directory and not current.is_dir():
            raise ValueError("找不到工作目录")
        if not directory and current == self.root:
            raise ValueError("请选择具体文件")
        return current

    @contextlib.contextmanager
    def parent(self, path):
        # Walk by descriptor so swapping a directory after approval cannot redirect a write.
        if os.name == "nt":
            from pt_windows import workspace

            with workspace(self.root, path) as folder:
                yield folder
            return
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(self.root, flags)
        try:
            for part in path.relative_to(self.root).parent.parts:
                nxt = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = nxt
            yield fd
        finally:
            os.close(fd)

    def read(self, fd, name, missing=False):
        try:
            if os.name == "nt":
                from pt_windows import check_private

                check_private(fd / name)
                item = os.open(fd / name, os.O_RDONLY | os.O_BINARY)
            else:
                item = os.open(
                    name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd
                )
        except FileNotFoundError:
            if missing:
                return "", None
            raise
        with os.fdopen(item, "rb") as file:
            s = os.fstat(item)
            if (
                not stat.S_ISREG(s.st_mode)
                or s.st_nlink != 1
                or s.st_size > self.file_limit
            ):
                raise ValueError("请使用普通文本文件，较大文件可通过 pt 分段读取")
            body = file.read(self.file_limit + 1)
            if b"\0" in body or len(body) > self.file_limit:
                raise ValueError("此文件不适合用作文本")
            return body.decode("utf-8"), (
                s.st_dev,
                s.st_ino,
                s.st_mtime_ns,
                s.st_ctime_ns,
                s.st_size,
                s.st_mode,
            )

    def replace(self, path, expected, body):
        with self.parent(path) as folder:
            if os.name == "nt":
                from pt_windows import replace_file

                return replace_file(self, folder, path, expected, body)
            tmp = ".pt-acp-" + uuid.uuid4().hex
            fd = os.open(
                tmp,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=folder,
            )
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(body)
                    if expected:
                        os.fchmod(fd, expected[-1] & 0o777)
                if self.read(folder, path.name, True)[1] != expected:
                    raise ValueError("审批后文件已变化，请重新读取")
                if expected is None:
                    os.link(
                        tmp,
                        path.name,
                        src_dir_fd=folder,
                        dst_dir_fd=folder,
                        follow_symlinks=False,
                    )
                else:
                    os.replace(tmp, path.name, src_dir_fd=folder, dst_dir_fd=folder)
            finally:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(tmp, dir_fd=folder)
        return {}

    def approve(self, key, title, cwd, task, changes=None):
        if len(self.pending) >= 8 or key in self.pending or key in self.chat.approvals:
            raise ValueError("尚有未处理的请求")
        self.pending[key] = task
        self.chat.emit(
            "approval",
            id=key,
            title="执行命令" if changes is None else "修改文件",
            text=title,
            cwd=str(cwd),
            diff=changes,
            reason="在当前工作区执行" if changes is None else "保存到当前工作区",
            choices=[
                dict(index=0, allow=True, label="允许一次", primary=True),
                dict(index=1, allow=False, label="拒绝"),
            ],
        )

    def fail(self, key, message):
        self.chat.write(id=key, error=dict(code=-32001, message=message))

    def decide(self, msg):
        key = msg.get("id")
        task = self.pending.pop(key, None)
        if task is None:
            return False
        try:
            if (
                msg.get("allow") is True
                and type(msg.get("index")) is int
                and msg["index"] == 0
                and self.chat.turn
            ):
                self.chat.write(id=key, result=task())
            else:
                self.fail(key, "用户取消了此次操作")
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self.fail(key, str(exc)[:280])
        self.chat.emit("resolved", id=key)
        return True

    def create(self, command, cwd, limit, env):
        p = subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            bufsize=0,
        )
        token = uuid.uuid4().hex
        os.set_blocking(p.stdout.fileno(), False)
        self.tasks[token] = {
            "proc": p,
            "limit": limit,
            "data": bytearray(),
            "truncated": False,
            "wait": [],
        }
        return {"terminalId": token}

    def watch(self):
        return [
            t["proc"].stdout.fileno()
            for t in self.tasks.values()
            if not t["proc"].stdout.closed
        ]

    def running(self):
        return any(t["proc"].returncode is None for t in self.tasks.values())

    @staticmethod
    def exit_status(proc):
        code = proc.returncode
        return (
            {"exitCode": code} if code >= 0 else {"signal": signal.Signals(-code).name}
        )

    def poll(self):
        for t in self.tasks.values():
            p = t["proc"]
            # Keep the ACP control pipe responsive even for a noisy process.
            if not p.stdout.closed:
                for _ in range(16):
                    packet = p.stdout.read(65536)
                    if packet is None:
                        break
                    if not packet:
                        p.stdout.close()
                        break
                    t["data"].extend(packet)
                    if len(t["data"]) > t["limit"]:
                        del t["data"][: len(t["data"]) - t["limit"]]
                        t["truncated"] = True
            if p.poll() is not None and p.stdout.closed:
                for request in t["wait"]:
                    self.chat.write(id=request, result=self.exit_status(p))
                t["wait"].clear()

    def kill(self, t):
        p = t["proc"]
        if p.poll() is None or not p.stdout.closed:
            with contextlib.suppress(ProcessLookupError):
                if os.name == "nt":
                    from pt_windows import stop

                    stop(p)
                else:
                    os.killpg(p.pid, signal.SIGKILL)
        p.wait(timeout=2)

    def clear(self, reply=True):
        for t in self.tasks.values():
            with contextlib.suppress(OSError, subprocess.TimeoutExpired):
                self.kill(t)
            t["proc"].stdout.close()
        if reply:
            for key in self.pending:
                self.fail(key, "操作已取消")
                self.chat.emit("resolved", id=key)
            for t in self.tasks.values():
                for key in t["wait"]:
                    self.fail(key, "终端已关闭")
        self.tasks.clear()
        self.pending.clear()

    def handle(self, method, key, args):
        try:
            if not self.chat.turn:
                raise ValueError("当前没有执行中的任务")
            if method.startswith("fs/"):
                write = method == "fs/write_text_file"
                path = self.resolve(args["path"])
                with self.parent(path) as folder:
                    prior, revision = self.read(folder, path.name, write)
                if write:
                    content = args.get("content")
                    if not isinstance(content, str) or "\0" in content:
                        raise ValueError("需要文本内容")
                    body = content.encode("utf-8")
                    if len(body) > self.file_limit:
                        raise ValueError("请分段写入较大文件")
                    if revision is not None and content == prior:
                        self.chat.write(id=key, result={})
                        return
                    if max(len(content), len(prior)) > 32768:
                        diff = (
                            "内容较长 · "
                            + str(len(body))
                            + " 字节\n"
                            + content[:16000]
                            + "\n…\n"
                            + content[-4096:]
                        )
                    else:
                        lines = difflib.unified_diff(
                            prior.splitlines(),
                            content.splitlines(),
                            fromfile=path.name,
                            tofile=path.name,
                            lineterm="",
                        )
                        diff = "\n".join(lines)[:32768] or "更新文件末尾换行"
                    return self.approve(
                        key,
                        ("修改 " if revision else "创建 ")
                        + str(path.relative_to(self.root)),
                        self.root,
                        lambda: self.replace(path, revision, body),
                        diff,
                    )
                first = args.get("line") or 1
                limit = args.get("limit")
                if (
                    type(first) is not int
                    or first < 1
                    or (limit is not None and (type(limit) is not int or limit < 1))
                ):
                    raise ValueError("行号或读取范围无效")
                if first > 1 or limit is not None:
                    prior = "".join(
                        prior.splitlines(True)[
                            first - 1 : first - 1 + limit if limit else None
                        ]
                    )
                result = {"content": prior}
            elif method == "terminal/create":
                if len(self.tasks) >= 8:
                    raise ValueError("请先释放已完成的终端")
                command, args_list = args["command"], args.get("args") or []
                if (
                    not isinstance(command, str)
                    or not command
                    or not isinstance(args_list, list)
                ):
                    raise ValueError("终端命令格式无效")
                argv = [command, *args_list]
                if any(
                    not isinstance(s, str)
                    or "\x00" in s
                    or any(not c.isprintable() and c not in "\n\t" for c in s)
                    for s in argv
                ):
                    raise ValueError("命令包含不可见字符")
                env = self.env.copy()
                changes = []
                for pair in args.get("env") or []:
                    name, value = pair["name"], pair["value"]
                    if (
                        not re.fullmatch(r"[A-Za-z_]\w{0,127}", name)
                        or name.startswith(("PANETIDE_", "DYLD_", "LD_"))
                        or not isinstance(value, str)
                        or not value.isprintable()
                    ):
                        raise ValueError("不能设置此环境变量")
                    env[name] = value
                    changes.append(name + "=" + shlex.quote(value))
                visible = " ".join([*changes, shlex.join(argv)])
                if len(visible) > 32768:
                    raise ValueError("命令过长，请拆分操作")
                cwd = self.resolve(args.get("cwd") or str(self.root), True)
                limit = args.get("outputByteLimit")
                if limit is None:
                    limit = 1024 * 1024
                if type(limit) is not int or limit < 0:
                    raise ValueError("无效的终端输出范围")
                return self.approve(
                    key,
                    visible,
                    cwd,
                    lambda: self.create(argv, cwd, min(limit, 4194304), env),
                )
            else:
                token = args["terminalId"]
                t = self.tasks[token]
                self.poll()
                p = t["proc"]
                if method == "terminal/output":
                    result = dict(
                        output=t["data"].decode(errors="replace"),
                        truncated=t["truncated"],
                    )
                    if p.returncode is not None and p.stdout.closed:
                        result["exitStatus"] = self.exit_status(p)
                elif method == "terminal/wait_for_exit":
                    if p.returncode is None or not p.stdout.closed:
                        if len(t["wait"]) >= 16:
                            raise ValueError("正在等待终端退出")
                        t["wait"].append(key)
                        return
                    result = self.exit_status(p)
                elif method in ("terminal/kill", "terminal/release"):
                    self.kill(t)
                    self.poll()
                    if method == "terminal/release":
                        p.stdout.close()
                        for request in t["wait"]:
                            self.chat.write(id=request, result=self.exit_status(p))
                        self.tasks.pop(token)
                    result = {}
                else:
                    raise ValueError("未知终端操作")
            self.chat.write(id=key, result=result)
        except (
            KeyError,
            TypeError,
            ValueError,
            OSError,
            subprocess.SubprocessError,
        ) as exc:
            self.fail(key, (str(exc) or "工作区请求无效")[:280])
