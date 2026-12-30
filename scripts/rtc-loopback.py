"""Local-only STUN binding fixture for two WKWebView test peers."""

import os
import socket
import struct
import subprocess
import sys


def answer(sock, process):
    sock.settimeout(0.25)
    while process.poll() is None:
        try:
            data, addr = sock.recvfrom(2048)
        except socket.timeout:
            continue
        if (
            len(data) < 20
            or data[:2] != b"\x00\x01"
            or data[4:8] != bytes.fromhex("2112a442")
        ):
            continue
        ip = int.from_bytes(socket.inet_aton(addr[0]), "big")
        mapped = struct.pack("!HHHHI", 32, 8, 1, addr[1] ^ 0x2112, ip ^ 0x2112A442)
        sock.sendto(struct.pack("!HH", 257, len(mapped)) + data[4:20] + mapped, addr)


with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as listener:
    listener.bind(("127.0.0.1", 0))
    env = dict(os.environ, PANETIDE_RTC_PORT=str(listener.getsockname()[1]))
    with subprocess.Popen([sys.argv[1]], env=env) as process:
        answer(listener, process)
        sys.exit(process.returncode)
