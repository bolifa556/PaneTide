"""One SSH invocation. Only forwards opaque, authenticated frames to private user sockets."""

import concurrent.futures
import json
import os
import socket
import stat
import sys
import uuid

request = json.load(sys.stdin)
base = os.path.expanduser("~/.panetide")


def send(item):
    route, packet = item
    path = os.path.join(base, "d-" + uuid.UUID(route).hex + ".sock")
    try:
        st = os.lstat(path)
        if st.st_uid != os.getuid() or not stat.S_ISSOCK(st.st_mode):
            return None
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(3 if request["probe"] else 148)
            s.connect(path)
            s.sendall(json.dumps({"peer": packet}).encode() + b"\n")
            return json.loads(s.makefile("rb").readline(1536 * 1024))["peer"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
    print(json.dumps(list(pool.map(send, request["items"]))))
