"""Observing a detached terminal is read-only even with legacy idle flags."""

import os
import runpy
import socket
import tempfile
import uuid
from pathlib import Path

observe = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src-tauri/src/observe.py")
)["observe"]
with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
    os.environ["TMUX_TMPDIR"] = tmp
    folder = Path(tmp) / f"tmux-{os.getuid()}"
    folder.mkdir(mode=0o700)
    key = uuid.uuid4()
    thread = str(uuid.uuid4())
    route = str(uuid.uuid4())
    state = {
        "@panetide_thread": thread,
        "@panetide_socket": "qa",
        "@panetide_owner": route,
        "session_attached": "0",
        "pane_dead": "0",
    }

    def reject(*args):
        raise AssertionError("Inspection must never issue a tmux mutation")

    observe.__globals__.update(
        state=lambda base: state,
        query_status=lambda *args: {thread: "idle"},
        command=reject,
    )
    with socket.socket(socket.AF_UNIX) as peer:
        path = folder / ("panetide-r" + key.hex)
        peer.bind(str(path))
        peer.listen()
        data = {
            str(key): {"thread": thread, "route": route, "suspend": True, "keep": False}
        }
        assert observe(data, b"") == {str(key): "idle"}
        state["session_attached"] = "1"
        state["@panetide_owner"] = str(uuid.uuid4())
        assert observe(data, b"") == {str(key): "other"}
        assert path.is_socket()
print("PASS read-only detached observation, including old settings and another owner")
