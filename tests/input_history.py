"""Native history must belong to both this chat and the attached device."""

import json
import os
import runpy
import tempfile
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

source = Path(__file__).resolve().parents[1] / "src-tauri/src"
native = runpy.run_path(str(source / "history.py"))
prepare = runpy.run_path(str(source / "prepare.py"), init_globals=native)
observe = runpy.run_path(str(source / "observe.py"), init_globals=native)
read = observe["input_history"]
with (
    tempfile.TemporaryDirectory() as tmp,
    patch.dict(os.environ, HOME=tmp, CODEX_HOME=tmp + "/.codex"),
):
    root = Path(tmp)
    (root / ".panetide").mkdir(mode=0o700)
    shared = root / ".codex"
    shared.mkdir()
    untouched = shared / "history.jsonl"
    untouched.write_text("shared-only")
    chat, thread, owner, other = [str(uuid.uuid4()) for _ in range(4)]
    socket_path = str(shared / "app-server-control/app-server-control.sock")
    command = prepare["tui_command"](chat, thread, "codex", socket_path)
    assert command[-3:] == ["--remote", "unix://" + socket_path, thread]
    folder = native["terminal_folder"](chat)
    assert not (folder / "app-server-control").exists()
    assert folder.stat().st_mode & 0o077 == 0
    config = folder / "config.toml"
    template = config.read_text()
    assert '"permissions", "approval-mode"' in template
    config.write_text(template.split("[tui]")[0])
    prepare["tui_command"](chat, thread, "codex", socket_path)
    assert config.read_text() == template
    config.write_text(template + "# customized")
    prepare["tui_command"](chat, thread, "codex", socket_path)
    assert config.read_text().endswith("# customized")
    history = folder / "history.jsonl"
    state = {
        "@panetide_owner": owner,
        "@panetide_thread": thread,
        "@panetide_handoff": "",
        "session_attached": "1",
        "pane_dead": "0",
        "pane_pid": "42",
    }
    args = {"owner": owner, "chat": chat, "thread": thread}
    read.__globals__["state"] = Mock(return_value=state)
    assert read(args) == []
    upload = root / ".panetide" / "attachments" / chat / "tmpfile" / "文档.md"
    upload.parent.mkdir(parents=True)
    history.write_text(
        "".join(
            json.dumps({"session_id": sid, "text": text}) + "\n"
            for sid, text in [
                (thread, "第一行\n第二行"),
                (thread, "[Image #1] 看一下\n" + str(upload)),
                (thread, str(upload)),
                (
                    thread,
                    str(
                        root
                        / ".panetide"
                        / "tmp"
                        / "uploads"
                        / chat
                        / ("pt-" + "a" * 24 + "-" + "b" * 16)
                        / "expired.png"
                    ),
                ),
                (thread, "/my/real/file"),
                (other, "secret"),
            ]
        )
        + '{"session_id":'
    )
    assert read(args) == ["/my/real/file", "看一下", "第一行\n第二行"]
    assert read({**args, "owner": other}) is None
    assert read({**args, "thread": other}) is None
    read.__globals__["state"] = Mock(side_effect=[state, {**state, "pane_pid": "43"}])
    assert read(args) is None
    history.unlink()
    history.symlink_to(untouched)
    assert native["native_inputs"](chat, thread) == []
    try:
        prepare["tui_command"](chat, thread, "codex", socket_path)
    except SystemExit:
        pass
    else:
        raise AssertionError("symlinked input history should be rejected")
    native["clear_terminal_folder"](chat)
    assert not folder.exists()
    assert untouched.read_text() == "shared-only"
print("Verified per-thread filtering, handoff, symlinks, attachments and cleanup")
