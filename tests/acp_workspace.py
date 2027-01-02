"""Exercise the real ACP client dispatch with a disposable workspace."""

import runpy
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

src = Path(__file__).resolve().parents[1] / "src-tauri/src"
Conversation = runpy.run_path(str(src / "acp.py"))["AcpConversation"]
Workspace = runpy.run_path(str(src / "acp_workspace.py"))["AcpWorkspace"]
with tempfile.TemporaryDirectory() as td:
    root = Path(td).resolve()
    path = root / "sample.txt"
    path.write_text("a\nb\nc\n")
    (root / "link").symlink_to(path)
    session = Conversation(SimpleNamespace(), str(root), None, "qoder")
    events = []
    answers = {}
    session.write = lambda **v: answers.__setitem__(v.get("id"), v)
    session.emit = lambda k, **v: events.append((k, v))
    client = session.client = Workspace(session, {"PATH": "/usr/bin:/bin"})
    session.session = "acp-test"
    session.loaded = True
    session.turn = "first"
    session.shared = True
    client.virtual = Path("/virtual/project")

    def call(key, method, **args):
        args.setdefault("sessionId", session.session)
        session.receive({"method": method, "id": key, "params": args})
        return answers.get(key, {}).get("result")

    def approve(i, value):
        assert events[-1][0] == "approval" and events[-1][1]["id"] == i
        session.prompt(
            {"op": "decide", "id": i, "allow": value, "index": 0 if value else 1}
        )
        assert events[-1] == ("resolved", {"id": i})
        return answers[i].get("result")

    get = "fs/read_text_file"
    put = "fs/write_text_file"
    assert call(1, get, path="/virtual/project/sample.txt", line=2, limit=1) == {
        "content": "b\n"
    }
    for i, name in enumerate(
        ["../sample.txt", "link", ".ssh/id", ".env.local", "/unrelated/file"], 10
    ):
        assert call(i, get, path=name) is None and "error" in answers[i]
    assert call(2, put, path=str(path), content="rejected") is None
    assert "rejected" in events[-1][1]["diff"]
    assert approve(2, False) is None and path.read_text().startswith("a")
    large = "x" * 52000 + "\n文件尾部"
    call(90, put, path="sample.txt", content=large)
    assert ("+" + large.replace("\n", "\n+")) in events[-1][1]["diff"]
    assert approve(90, False) is None and path.read_text().startswith("a")
    call(3, put, path="sample.txt", content="old")
    path.write_text("new")
    assert approve(3, True) is None and path.read_text() == "new"
    call(4, put, path="sample.txt", content="approved")
    assert approve(4, True) == {} and path.read_text() == "approved"
    call(5, put, path="created.txt", content="create")
    assert approve(5, True) == {} and (root / "created.txt").read_text() == "create"
    call(6, put, path="spoof.txt", content="no", sessionId="another")
    assert "error" in answers[6] and not (root / "spoof.txt").exists()
    script = "import sys; print('abcde' * 50000); sys.exit(3)"
    call(
        20,
        "terminal/create",
        command=sys.executable,
        args=["-c", script],
        outputByteLimit=16,
    )
    token = approve(20, True)["terminalId"]
    call(21, "terminal/wait_for_exit", terminalId=token)
    deadline = time.monotonic() + 6
    while 21 not in answers and time.monotonic() < deadline:
        client.poll()
        time.sleep(0.003)
    assert answers[21]["result"]["exitCode"] == 3
    output = call(22, "terminal/output", terminalId=token)
    assert (
        output["truncated"]
        and output["output"].endswith("abcde\n")
        and len(output["output"]) == 16
    )
    assert call(23, "terminal/release", terminalId=token) == {} and not client.tasks
    call(25, "terminal/create", command="/bin/sleep", args=["25"])
    token = approve(25, True)["terminalId"]
    proc = client.tasks[token]["proc"]
    call(26, "terminal/wait_for_exit", terminalId=token)
    call(27, "terminal/kill", terminalId=token)
    assert proc.returncode < 0 and answers[26]["result"]["signal"] == "SIGKILL"
    call(28, "terminal/create", command="/bin/sleep", args=["24"])
    running = client.tasks[approve(28, True)["terminalId"]]["proc"]
    call(29, put, path="last.txt", content="cancel")
    session.prompt({"op": "stop"})
    assert not client.tasks and not client.pending and running.poll() is not None
    assert not (root / "last.txt").exists() and not list(root.glob(".pt-acp-*"))
    print(
        "PASS scoped ACP reads, approval/decline, concurrent edit, terminal tail/exit, cancellation and cleanup"
    )
