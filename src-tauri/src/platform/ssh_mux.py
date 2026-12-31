"""Multiplex Windows OpenSSH channels inside the authenticated shell.

Nothing is installed. The lifetime of the SSH pipe bounds all listeners,
children and outstanding transfers. No TCP listener runs on the SSH host.
"""

import fcntl
import os
import pty
import selectors
import signal
import socket
import stat
import struct
import subprocess
import sys
import termios
import uuid

header = struct.Struct("!c16sI")
poll = selectors.DefaultSelector()
poll.register(0, selectors.EVENT_READ, None)
streams = {}
listeners = {}
outstanding = {}
os.umask(0o077)


def send(tag, key, data=b""):
    sys.stdout.buffer.write(header.pack(tag, key, len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def unwatch(fd):
    try:
        poll.unregister(fd)
    except (ValueError, KeyError):
        pass


def watch(fd, action, key, write=False):
    poll.register(
        fd, selectors.EVENT_WRITE if write else selectors.EVENT_READ, (action, key)
    )


def close_listener(key):
    entry = listeners.pop(key, None)
    if entry:
        sock, path, inode = entry
        unwatch(sock)
        sock.close()
        try:
            check = os.lstat(path)
            if check.st_ino == inode and stat.S_ISSOCK(check.st_mode):
                os.unlink(path)
        except OSError:
            pass


def listen(key, path):
    if key in listeners or len(listeners) >= 16:
        raise ValueError("连接已存在")
    # The desktop submits only paths prepared by install_cli on this login.
    parent, name = os.path.split(path)
    if (
        not os.path.isabs(path)
        or os.path.basename(parent) != ".panetide"
        or len(name) != 39
        or name != "d-" + uuid.UUID(name[2:-5]).hex + ".sock"
        or os.path.islink(parent)
    ):
        raise ValueError("回连目录无效")
    sock = socket.socket(socket.AF_UNIX)
    sock.setblocking(False)
    sock.bind(path)
    listeners[key] = sock, path, os.lstat(path).st_ino
    sock.listen(12)
    watch(sock, b"A", key)


class Lane:
    def __init__(self, key, cmd=None, tty=False, sock=None):
        self.key, self.tty, self.sock = key, tty, sock
        self.proc = None
        self.buf = bytearray()
        self.done = False
        self.outputs = {}
        if sock:
            self.source = sock.fileno()
            self.outputs[self.source] = b"O"
        else:
            env = os.environ.copy()
            if tty:
                env.update(TERM="xterm-256color", COLORTERM="truecolor")
                master, slave = pty.openpty()

                def setup():
                    os.setsid()
                    fcntl.ioctl(0, termios.TIOCSCTTY, 0)

                try:
                    self.proc = subprocess.Popen(
                        cmd,
                        shell=True,
                        env=env,
                        stdin=slave,
                        stdout=slave,
                        stderr=slave,
                        preexec_fn=setup,
                    )
                except Exception:
                    os.close(master)
                    raise
                finally:
                    os.close(slave)
                self.source = self.master = master
                self.outputs[master] = b"O"
            else:
                self.proc = subprocess.Popen(
                    cmd,
                    shell=True,
                    env=env,
                    bufsize=0,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    start_new_session=True,
                )
                self.source = self.proc.stdin.fileno()
                self.outputs = {
                    self.proc.stdout.fileno(): b"O",
                    self.proc.stderr.fileno(): b"E",
                }
        streams[key] = self
        os.set_blocking(self.source, False)
        for fd, tag in self.outputs.items():
            os.set_blocking(fd, False)
            watch(fd, tag, key)

    def update(self):
        if self.source is None:
            return
        fd = self.source
        unwatch(fd)
        reading = fd in self.outputs
        if self.buf:
            mask = selectors.EVENT_WRITE | (selectors.EVENT_READ if reading else 0)
            poll.register(fd, mask, (b"O" if reading else b"W", self.key))
        else:
            if reading:
                watch(fd, b"O", self.key)
            if self.done:
                self.source = None
                if self.sock:
                    self.sock.shutdown(socket.SHUT_WR)
                elif not self.tty:
                    self.proc.stdin.close()

    def input(self, tag, data):
        if tag == b"C":
            return self.close()
        if self.source is None or self.done:
            return
        if tag == b"S" and self.tty and len(data) == 4:
            size = struct.unpack("!HH", data)
            fcntl.ioctl(
                self.source, termios.TIOCSWINSZ, struct.pack("HHHH", *size, 0, 0)
            )
        elif tag == b"I":
            if len(self.buf) + len(data) > 8 * 1024 * 1024:
                raise ValueError("输入队列已满")
            self.buf.extend(data)
            self.update()
        elif tag == b"Z":
            self.done = True
            if self.tty:
                self.buf.extend(b"\x04")
            self.update()

    def ready(self, fd, mask):
        if mask & selectors.EVENT_WRITE:
            try:
                n = os.write(fd, self.buf[:65536])
            except BlockingIOError:
                return
            except BrokenPipeError:
                self.buf.clear()
                self.done = True
            else:
                del self.buf[:n]
                send(b"W", self.key, struct.pack("!I", n))
            self.update()
        if mask & selectors.EVENT_READ:
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                return
            except OSError:
                data = b""
            if data:
                send(self.outputs[fd], self.key, data)
            else:
                unwatch(fd)
                self.outputs.pop(fd, None)
                if not self.outputs and (self.sock or self.proc.poll() is not None):
                    self.close(False)

    def close(self, terminate=True):
        if not streams.pop(self.key, None):
            return
        for fd in self.outputs:
            unwatch(fd)
        if self.source is not None:
            unwatch(self.source)
        if self.sock:
            self.sock.close()
            status = 0
        else:
            if self.tty:
                os.close(self.master)
            if terminate and self.proc.poll() is None:
                try:
                    os.killpg(self.proc.pid, signal.SIGHUP)
                except ProcessLookupError:
                    pass
            status = self.proc.poll()
            if status is None:
                outstanding[self.proc.pid] = self.proc
                status = 255
        send(b"X", self.key, bytes([status & 255]))


def process(tag, key, data):
    try:
        if tag in (b"P", b"T"):
            if key in streams or len(streams) >= 96:
                raise ValueError("SSH 通道繁忙")
            Lane(key, data.decode(), tag == b"T")
        elif tag in (b"F", b"U"):
            if tag == b"F":
                listen(key, data.decode())
            else:
                close_listener(key)
            send(b"K", key)
        elif key in streams:
            streams[key].input(tag, data)
    except (ValueError, OSError) as error:
        if tag in (b"F", b"U"):
            close_listener(key)
            send(b"K", key, str(error).encode()[:512])
        else:
            send(b"E", key, str(error).encode()[:512])
            if key in streams:
                streams[key].close()
            else:
                send(b"X", key, b"\xff")


def main():
    buf = bytearray()
    sys.stdout.buffer.write(b"PTSSH1\n")
    sys.stdout.buffer.flush()
    while True:
        for item, mask in poll.select(
            0.1 if outstanding or any(not s.outputs for s in streams.values()) else None
        ):
            if item.data is None:
                chunk = os.read(0, 65536)
                if not chunk:
                    return
                buf.extend(chunk)
                while len(buf) >= header.size:
                    tag, key, n = header.unpack_from(buf)
                    if n > 1024 * 1024:
                        return
                    if len(buf) < n + header.size:
                        break
                    process(tag, key, bytes(buf[header.size : header.size + n]))
                    del buf[: header.size + n]
                continue
            tag, key = item.data
            if tag == b"A" and key in listeners:
                peer, _ = listeners[key][0].accept()
                if len(streams) >= 96:
                    peer.close()
                    continue
                cid = uuid.uuid4().bytes
                Lane(cid, sock=peer)
                send(b"N", cid, key)
            elif key in streams:
                try:
                    streams[key].ready(item.fd, mask)
                except OSError:
                    streams[key].close()
        for lane in list(streams.values()):
            if not lane.outputs and lane.proc.poll() is not None:
                lane.close(False)
        for pid, proc in list(outstanding.items()):
            if proc.poll() is not None:
                outstanding.pop(pid)


def stop(signum, frame):
    # End the current select call, then close only this login's sockets.
    raise SystemExit


signal.signal(signal.SIGHUP, stop)
signal.signal(signal.SIGTERM, stop)

try:
    main()
except (EOFError, BrokenPipeError):
    pass
finally:
    for key in list(listeners):
        close_listener(key)
    for lane in list(streams.values()):
        try:
            lane.close()
        except OSError:
            pass
