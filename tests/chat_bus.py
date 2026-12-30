"""Exercise the SSH stdio peer with a disposable HOME and no Agent credentials."""

import base64
import hashlib
import json
import os
from pathlib import Path
import select
import struct
import subprocess
import sys
import tempfile
import time
import uuid

SRC = Path(__file__).resolve().parents[1] / "src-tauri/src"
RELAY = (SRC / "chat_bus.py").read_text().replace(
    "DROPPED = 600", "DROPPED = 8"
) + "\nmain(sys.argv[1],sys.argv[2])"
LOADER = (
    (SRC / "runtime.rs").read_text().split('const LOAD: &str = r#"')[1].split('"#;')[0]
)
MOCK = b"""
import base64,json,sys,os
key=json.loads(base64.b64decode(sys.argv[1]))['id']
print(os.getpid(),key,flush=True)
for i,line in enumerate(sys.stdin.buffer):
    if line==b'flood\\n':
        sys.stdout.buffer.write(b'X'*1048576)
    elif line==b'exit\\n':
        sys.exit(79)
    else:
        sys.stdout.buffer.write(str(i).encode()+b' '+line)
    sys.stdout.buffer.flush()
"""
HASH = hashlib.sha256(MOCK).hexdigest()
HEAD = struct.Struct("!c16sQI")
ZERO = bytes(16)
A, B = uuid.uuid4().bytes, uuid.uuid4().bytes
SECRET = os.urandom(32)


def check(home):
    root = Path(home) / ".panetide/runtime"
    root.parent.mkdir(mode=0o700)
    root.mkdir(mode=0o700)
    (root / (HASH + ".py")).write_bytes(MOCK)
    peer = None
    ids = {A: str(uuid.uuid4()), B: str(uuid.uuid4())}

    def start(flag):
        nonlocal peer
        peer = subprocess.Popen(
            [sys.executable, "-u", "-c", RELAY, HASH, LOADER],
            env=dict(os.environ, HOME=home),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
        )
        peer.stdin.write(flag + SECRET)
        assert read(7) == b"PTBUS1\n"

    def read(n):
        buf = b""
        while len(buf) < n:
            assert select.select([peer.stdout], [], [], 6)[0], "no output"
            part = peer.stdout.read(n - len(buf))
            assert part, "unexpected EOF"
            buf += part
        return buf

    def send(kind, key=ZERO, at=0, body=b""):
        if kind == b"O":
            body = base64.b64encode(
                json.dumps(dict(id=ids[key], structured=True)).encode()
            )
        peer.stdin.write(HEAD.pack(kind, key, at, len(body)) + body)

    def next_frame(target, key):
        for _ in range(64):
            tag, k, pos, n = HEAD.unpack(read(HEAD.size))
            data = read(n)
            if tag == target and k == key:
                return pos, data
            assert tag == b"K" or (k == A and tag == b"D" and data == b"X" * n), (
                tag,
                n,
            )
        raise AssertionError("stalled")

    try:
        start(b"N")
        pids = []
        for key in (A, B):
            send(b"O", key)
            _, payload = next_frame(b"D", key)
            pid, chat = payload.decode().split()
            pids.append(int(pid))
            assert chat == ids[key]
            send(b"A", key, len(payload))
        assert len(set(pids)) == 2
        send(b"I", A, 0, b"flood\n")
        send(b"I", B, 0, b"first\n")
        initial, data = next_frame(b"D", B)
        assert data == b"0 first\n"
        # The SSH process itself disappears, with unread output in its pipe.
        peer.kill()
        peer.wait(timeout=5)
        peer.stdout.close()
        peer.stdin.close()
        start(b"R")
        send(b"O", B, initial)
        assert next_frame(b"D", B) == (initial, data)
        send(b"I", B, 0, b"first\n")
        send(b"I", B, 6, b"next\n")
        assert next_frame(b"D", B) == (initial + len(data), b"1 next\n")
        send(b"C", A)
        next_frame(b"C", A)
        send(b"I", B, 11, b"exit\n")
        assert next_frame(b"E", B)[1] == bytes([79])
        send(b"C", B)
        next_frame(b"C", B)
        send(b"Q")
        next_frame(b"Q", ZERO)
        peer.stdin.close()
        assert peer.wait(timeout=4) == 0
        until = time.monotonic() + 5
        while list(root.glob("bus-*")) and time.monotonic() < until:
            time.sleep(0.05)
        assert not list(root.glob("bus-*"))
        for pid in pids:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            raise AssertionError("child left behind")
        print(
            "two streams, slow reader, resume, deduplication, close, native exit and cleanup passed"
        )
    finally:
        if peer and peer.poll() is None:
            try:
                send(b"Q")
                peer.stdin.close()
                peer.wait(timeout=4)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                peer.kill()
                peer.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pt-bus-") as home:
        check(home)
