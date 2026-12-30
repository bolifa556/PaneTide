"""History snapshots never cross chat, device, handoff or pane boundaries."""

import runpy
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

read = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src-tauri/src/observe.py")
)["scrollback"]
identity = {
    "chat": str(uuid.uuid4()),
    "thread": str(uuid.uuid4()),
    "owner": str(uuid.uuid4()),
    "cols": 120,
}
frame = {
    "@panetide_thread": identity["thread"],
    "@panetide_owner": identity["owner"],
    "@panetide_handoff": "",
    "session_attached": "1",
    "pane_dead": "0",
    "pane_pid": "567",
    "pane_in_mode": "0",
    "history_size": "3",
    "pane_width": "120",
}
capture = b"\033[1mold\033[0m\nsecond\n\n"
with patch("subprocess.check_output", return_value=capture) as output:
    read.__globals__["state"] = Mock(return_value=frame)
    assert read(identity) == ["\033[1mold\033[0m", "second", ""]
    assert output.call_args.args[0] == [
        "tmux",
        "-L",
        "panetide-r" + uuid.UUID(identity["chat"]).hex,
        "-f",
        "/dev/null",
        "capture-pane",
        "-p",
        "-e",
        "-S",
        "-3",
        "-E",
        "-1",
    ]
    output.reset_mock()
    for key, value in {
        "@panetide_thread": str(uuid.uuid4()),
        "@panetide_owner": str(uuid.uuid4()),
        "@panetide_handoff": "123",
        "session_attached": "0",
        "pane_dead": "1",
        "pane_in_mode": "1",
        "history_size": "9000",
        "pane_width": "100",
    }.items():
        read.__globals__["state"] = Mock(return_value={**frame, key: value})
        assert read(identity) is None
    read.__globals__["state"] = Mock(return_value={**frame, "history_size": "0"})
    assert read(identity) == []
    output.assert_not_called()
    for key in frame:
        read.__globals__["state"] = Mock(side_effect=[frame, {**frame, key: "changed"}])
        assert read(identity) is None
    read.__globals__["state"] = Mock(return_value=frame)
    output.return_value = b"not enough lines\n"
    assert read(identity) is None
print("Scrollback is bound to the active pane and preserves blank and styled rows.")
