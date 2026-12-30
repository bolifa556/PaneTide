"""Exact native resume, without using or enumerating the user's real accounts."""

import os
import runpy
import tempfile
import uuid
from pathlib import Path

helpers = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src-tauri/src/agent_session.py")
)
launch = helpers["agent_command"]
with tempfile.TemporaryDirectory() as temp:
    home = Path(temp)
    os.environ["HOME"] = temp
    os.environ.pop("CLAUDE_CONFIG_DIR", None)
    (home / ".panetide/runtime").mkdir(mode=0o700, parents=True)
    cli = home / "test agent"
    chat = str(uuid.uuid4())
    other = str(uuid.uuid4())
    params = dict(id=chat, executable=str(cli), cwd=temp, agent="claude")
    cli.write_text('#!/bin/sh\necho "--session-id --resume"\n')
    cli.chmod(0o700)
    assert launch(params)[2:] == ["--session-id", chat]
    root = home / ".claude/projects/x"
    root.mkdir(parents=True)
    (root / (other + ".jsonl")).touch()
    assert launch(params)[2:] == ["--session-id", chat]
    (root / (chat + ".jsonl")).touch()
    assert launch(params)[2:] == ["--resume", chat]
    params["agent"] = "opencode"
    cli.write_text('#!/bin/sh\necho "opencode acp --session"\n')
    key = "ses_123456789abc"
    launch.__globals__["_opencode_session"] = lambda *args: key
    assert launch(params)[2:] == ["--session", key]
    launch.__globals__["_opencode_session"] = None
    assert launch(params)[2:] == ["--session", key]
    helpers["_agent_key"](chat).write_text("../not-a-session")
    try:
        launch(params)
    except SystemExit:
        pass
    else:
        raise AssertionError("invalid mapping")
    print(
        "Claude, OpenCode: exact session binding and invalid mapping rejection passed"
    )

    # Only chat IDs supplied by the profile may leave the host on an explicit sync.
    titles = helpers["native_titles"]
    import json

    allowed = {chat: temp}
    (root / "sessions-index.json").write_text(
        json.dumps(
            dict(
                entries=[
                    dict(sessionId=chat, summary="我的任务"),
                    dict(sessionId=other, summary="unrelated"),
                ]
            )
        )
    )
    assert titles("claude", str(cli), allowed) == {chat: "我的任务"}
    helpers["_agent_key"](chat).write_text(key)
    cli.write_text(
        "#!/bin/sh\necho '"
        + json.dumps([dict(id=key, title="Build"), dict(id="unowned", title="private")])
        + "'\n"
    )
    assert titles("opencode", str(cli), allowed) == {chat: "Build"}
