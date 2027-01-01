"""One authenticated stdio connection for the structured chats of one SSH login.

The tiny relay may be replaced when ssh exits. Its private Unix peer owns the
children and their input/output cursors, never the login or an SSH credential.
"""

import asyncio
import base64
import contextlib
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import struct
import subprocess
import sys
import uuid
from collections import deque

HEAD = struct.Struct("!c16sQI")
ZERO = bytes(16)
WINDOW = 256 * 1024
BLOCK = 32768
GREETING = b"PTBUS1\n"
DROPPED = 600


def pack(kind, key=ZERO, seq=0, data=b""):
    return HEAD.pack(kind, key, seq, len(data)) + data


class Chat:
    def __init__(self, bus, key, payload):
        self.bus, self.key = bus, key
        self.sent = self.ack = self.received = self.written = 0
        self.queue = deque()
        self.space = asyncio.Event()
        self.inputs = asyncio.Queue()
        self.queued = 0
        self.exit = self.child = None
        self.closed = self.active = False
        self.closing = None
        self.link = None
        self.task = asyncio.create_task(self.run(payload))

    def consumed(self, upto):
        if upto > self.sent:
            raise ValueError("bad cursor")
        self.ack = max(self.ack, upto)
        while self.queue and self.queue[0][0] <= self.ack:
            self.queue.popleft()
        self.space.set()

    def rebind(self, cursor):
        self.link = self.bus.writer
        self.consumed(cursor)
        self.bus.send(pack(b"K", self.key, self.written))
        for _, frame in self.queue:
            self.bus.send(frame)
        if self.exit is not None:
            self.bus.send(self.exit)

    def push(self, seq, data):
        if seq < self.received:
            self.bus.send(pack(b"K", self.key, self.written))
            return
        if seq != self.received or not data:
            raise ValueError("bad input cursor")
        if self.closed or self.exit is not None:
            return
        self.queued += len(data)
        if self.queued > 8 * 1024 * 1024 + BLOCK:
            self.close()
            return
        self.inputs.put_nowait(data)
        self.received += len(data)

    async def feed(self):
        try:
            while True:
                packet = await self.inputs.get()
                if packet is None:
                    break
                self.child.stdin.write(packet)
                await self.child.stdin.drain()
                self.queued -= len(packet)
                self.written += len(packet)
                if self.link is self.bus.writer:
                    self.bus.send(pack(b"K", self.key, self.written))
        except (OSError, RuntimeError):
            pass
        finally:
            self.child.stdin.close()

    async def run(self, payload):
        code = 75
        try:
            self.child = proc = await asyncio.create_subprocess_exec(
                sys.executable,
                "-u",
                "-c",
                self.bus.loader,
                self.bus.digest,
                payload,
                env=dict(
                    os.environ,
                    PANETIDE_ACP_GROUP=self.bus.group,
                    PANETIDE_ACP_LIFETIME=str(self.bus.lifetime),
                ),
                pass_fds=(self.bus.lifetime,),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                limit=BLOCK,
            )
            pump = asyncio.create_task(self.feed())
            try:
                while not self.closed:
                    count = WINDOW - (self.sent - self.ack)
                    if (
                        count <= 0
                        or self.link is None
                        or self.link is not self.bus.writer
                    ):
                        self.space.clear()
                        await self.space.wait()
                        continue
                    data = await proc.stdout.read(min(BLOCK, count))
                    if not data:
                        break
                    frame = pack(b"D", self.key, self.sent, data)
                    self.sent += len(data)
                    self.queue.append((self.sent, frame))
                    if self.link is self.bus.writer:
                        await self.bus.output(frame)
                if self.closed:
                    self.stop_child()
                    while await proc.stdout.read(BLOCK):
                        pass
                code = await proc.wait()
            finally:
                pump.cancel()
                with contextlib.suppress(asyncio.CancelledError, OSError):
                    await pump
        except (ValueError, OSError, RuntimeError):
            pass
        finally:
            if self.child and self.child.returncode is None:
                self.stop_child()
            if self.closing:
                await self.closing
            self.exit = pack(
                b"E", self.key, self.sent, bytes([code if 0 <= code <= 255 else 75])
            )
            if not self.closed and self.link is self.bus.writer:
                self.bus.send(self.exit)

    def close(self):
        if not self.closed:
            self.closed = True
            self.space.set()
            self.inputs.put_nowait(None)
            self.stop_child()

    def stop_child(self):
        if self.child and not self.closing:
            self.child.stdin.close()
            self.closing = asyncio.create_task(self.finish())

    async def finish(self):
        proc = self.child
        if not proc or proc.returncode is not None:
            return
        # Only signal this private process group, never the external daemon.
        for delay, sig in ((1.6, signal.SIGTERM), (0.6, signal.SIGKILL)):
            try:
                await asyncio.wait_for(proc.wait(), delay)
                break
            except asyncio.TimeoutError:
                if proc.returncode is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(proc.pid, sig)
        await proc.wait()


class Bus:
    def __init__(self, digest, loader, secret, grace=DROPPED):
        self.digest, self.loader, self.secret = digest, loader, secret
        self.group = uuid.uuid4().hex
        self.chats = {}
        self.retiring = set()
        self.writer = self.timer = None
        self.grace = grace

    def send(self, data):
        if self.writer and not self.writer.is_closing():
            self.writer.write(data)

    async def output(self, data):
        out = self.writer
        if out and not out.is_closing():
            out.write(data)
            with contextlib.suppress(OSError):
                await out.drain()
        # A hot producer with buffered output must also yield to approvals.
        await asyncio.sleep(0)

    async def connect(self, reader, writer):
        try:
            if (
                await asyncio.wait_for(reader.readexactly(16), 5) != self.secret
                or self.quit.is_set()
            ):
                return
            if self.timer:
                self.timer.cancel()
            if self.writer:
                self.writer.close()
            self.writer = writer
            writer.write(GREETING)
            while not self.quit.is_set():
                kind, key, seq, count = HEAD.unpack(await reader.readexactly(HEAD.size))
                if count > (128 * 1024 if kind == b"O" else BLOCK):
                    return
                data = await reader.readexactly(count)
                if writer is not self.writer:
                    return
                if kind == b"Q":
                    self.quit.set()
                    writer.write(pack(b"Q"))
                    await writer.drain()
                    return
                chat = self.chats.get(key)
                if kind == b"O":
                    if not chat:
                        request = json.loads(base64.b64decode(data, validate=True))
                        if (
                            not request.get("structured")
                            or request.get("stop")
                            or request.get("watch")
                        ):
                            return
                        uuid.UUID(request["id"])
                        chat = self.chats[key] = Chat(self, key, data.decode("ascii"))
                    chat.rebind(seq)
                    await writer.drain()
                elif kind == b"C":
                    if chat:
                        chat.close()
                        self.retiring.add(chat.task)
                        chat.task.add_done_callback(self.retiring.discard)
                        del self.chats[key]
                    self.send(pack(b"C", key))
                elif chat:
                    if kind == b"A":
                        chat.consumed(seq)
                        if data:
                            chat.active = data == b"\x01"
                    elif kind == b"I":
                        chat.push(seq, data)
                    else:
                        return
                else:
                    continue
        except (
            OSError,
            EOFError,
            ValueError,
            KeyError,
            TypeError,
            AttributeError,
            asyncio.TimeoutError,
        ):
            pass
        finally:
            if self.writer is writer:
                self.writer = None
                # Active work gets extra time after an abnormal loss only.
                # A connected peer never has an idle deadline.
                busy = any(c.active and not c.exit for c in self.chats.values())
                delay = self.grace * (6 if busy else 1)
                self.timer = asyncio.get_running_loop().call_later(
                    delay if self.chats else 1, self.quit.set
                )
            writer.close()

    async def serve(self, sock):
        # A private pipe signals the end of this broker even after a crash.
        # Only the read end is passed to adapters, never the writing end.
        self.lifetime, hold = os.pipe()
        try:
            await self.run(sock)
        finally:
            os.close(hold)
            os.close(self.lifetime)

    async def run(self, sock):
        self.quit = asyncio.Event()
        self.timer = asyncio.get_running_loop().call_later(15, self.quit.set)
        async with await asyncio.start_unix_server(self.connect, sock=sock):
            await self.quit.wait()
            if self.writer:
                self.writer.close()
            for chat in self.chats.values():
                chat.close()
            tasks = self.retiring.union(c.task for c in self.chats.values())
            if tasks:
                await asyncio.wait(tasks, timeout=3)


def read_n(n):
    data = bytearray()
    while len(data) < n:
        piece = os.read(0, n - len(data))
        if not piece:
            raise EOFError()
        data.extend(piece)
    return bytes(data)


def relay(sock):
    # Independent directions: a stalled download must never block stdin.
    import threading

    def send():
        try:
            while chunk := os.read(0, 65536):
                sock.sendall(chunk)
        except OSError:
            pass
        finally:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_WR)

    threading.Thread(target=send, daemon=True).start()
    while data := sock.recv(65536):
        view = memoryview(data)
        while view:
            view = view[os.write(1, view) :]


def main(digest, loader):
    os.umask(0o077)
    if not re.fullmatch("[0-9a-f]{64}", digest):
        return
    home = Path.home()
    root = home / ".panetide" / "runtime"
    for d in (root.parent, root):
        st = d.lstat()
        if (
            not stat.S_ISDIR(st.st_mode)
            or st.st_uid != os.getuid()
            or st.st_mode & 0o022
        ):
            raise PermissionError()
    flags = read_n(1)
    key, secret = read_n(16), read_n(16)
    # Use a relative socket name to support deep home directories.
    path = "bus-" + key.hex()
    prev = os.getcwd()
    os.chdir(root)
    if flags == b"N":
        server = socket.socket(socket.AF_UNIX)
        server.bind(path)
        server.listen(3)
        info = os.lstat(path)
        if not os.fork():
            os.setsid()
            for fd in range(3):
                dev = os.open(os.devnull, os.O_RDWR)
                os.dup2(dev, fd)
                os.close(dev)
            try:
                os.chdir(prev)
                asyncio.run(Bus(digest, loader, secret).serve(server))
            finally:
                os.chdir(root)
                with contextlib.suppress(OSError):
                    if os.path.samestat(info, os.lstat(path)):
                        os.unlink(path)
                os._exit(0)
        server.close()
    elif flags != b"R":
        return
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        os.write(1, b"PTGONE\n")
        return
    if (
        info.st_uid != os.getuid()
        or not stat.S_ISSOCK(info.st_mode)
        or info.st_mode & 0o077
    ):
        return
    with socket.socket(socket.AF_UNIX) as sock:
        try:
            sock.connect(path)
        except (ConnectionRefusedError, FileNotFoundError):
            with contextlib.suppress(OSError):
                if os.path.samestat(info, os.lstat(path)):
                    os.unlink(path)
            os.write(1, b"PTGONE\n")
            return
        sock.sendall(secret)
        relay(sock)
