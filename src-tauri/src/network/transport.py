"""A single, non-persistent SSH stream to an existing PaneTide reverse socket."""

import json
import os
import socket
import stat
import sys
import threading
from pathlib import Path
from uuid import UUID

target, sender, route = (UUID(item) for item in sys.argv[1:])
path = Path.home() / ".panetide" / ("d-" + target.hex + ".sock")
attrs = path.lstat()
if attrs.st_uid != os.getuid() or not stat.S_ISSOCK(attrs.st_mode):
    sys.exit("No device socket")
conn = socket.socket(socket.AF_UNIX)
conn.settimeout(8)
conn.connect(str(path))
hello = {"station": "v1", "device": str(sender), "route": str(route)}
conn.sendall(json.dumps(hello).encode() + b"\n")
if conn.recv(1) != b"1":
    sys.exit("Device not available")
conn.settimeout(None)


def upload():
    try:
        while data := os.read(0, 32768):
            conn.sendall(data)
    except OSError:
        pass
    finally:
        try:
            conn.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


# No plaintext terminal data is passed to this process.
threading.Thread(target=upload, daemon=True).start()
while data := conn.recv(32768):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
