"""Exercise active-lineage and compaction boundaries. Never opens a real account."""

import io
import json
import os
import re
import runpy
import tempfile
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

src = Path(__file__).resolve().parents[1] / "src-tauri/src"
readers = runpy.run_path(str(src / "acp_history.py"))
read = readers["acp_native_history"]
client = runpy.run_path(str(src / "acp.py"))
Acp = client["AcpConversation"]


def transcript(home, cwd, sid, provider):
    path = (
        home
        / ("." + ("qoder-cn" if provider == "qoder" else "claude"))
        / "projects"
        / re.sub("[^a-zA-Z0-9]", "-", str(cwd))
        / (sid + ".jsonl")
    )
    path.parent.mkdir(parents=True)
    rows = []

    def add(kind, text, **extra):
        item = dict(
            type=kind,
            uuid=str(uuid.uuid4()),
            sessionId=sid,
            cwd=str(cwd),
            parentUuid=rows[-1]["uuid"] if rows else None,
            timestamp="2026-08-01T00:00:00Z",
            version="1.2.0",
            isSidechain=False,
            message=dict(role=kind, content=[dict(type="text", text=text)]),
        )
        item.update(extra)
        rows.append(item)
        return item["uuid"]

    q = add("user", "ASK-A")
    add("assistant", "DISCARDED")
    a = add("assistant", "ANSWER-A", parentUuid=q)
    add(
        "system",
        "PRIVATE",
        subtype="compact_boundary",
        parentUuid=None,
        logicalParentUuid=a,
        compactMetadata=dict(trigger="manual", preTokens=2),
    )
    add("user", "SUMMARY-A", isCompactSummary=True)
    add("user", "ASK-B")
    add("assistant", "ANSWER-B")
    path.write_text("".join(json.dumps(x) + "\n" for x in rows))
    return path


def check_rows(rows):
    assert [x["kind"] for x in rows] == [
        "userMessage",
        "agentMessage",
        "contextCompaction",
        "userMessage",
        "agentMessage",
    ], rows
    assert [x["text"] for x in rows if x["kind"] != "contextCompaction"] == [
        "ASK-A",
        "ANSWER-A",
        "ASK-B",
        "ANSWER-B",
    ]
    assert rows[2]["output"] == "SUMMARY-A" and rows[2]["checkpoint"]["complete"]
    assert "PRIVATE" not in str(rows)


def dsh(home, cwd, sid):
    name = "--" + str(cwd).replace("/", "-").lstrip("-") + "--"
    file = home / ".dsh" / "sessions" / name / sid / "session.v4.jsonl"
    file.parent.mkdir(parents=True)
    h = dict(type="session", version=4, cwd=str(cwd), id=sid)
    rows = [h]

    def add(kind, data=None, op=None):
        rows.append(dict(type=kind, seq=len(rows) - 1, data=data or {}, surfaceOp=op))

    add("turn/start")
    add(
        "user/message",
        dict(source=dict(kind="user"), content=[dict(type="text", text="ASK-A")]),
        "append",
    )
    add(
        "assistant/message",
        dict(
            message=dict(role="assistant", content=[dict(type="text", text="ANSWER-A")])
        ),
        "append",
    )
    add("turn/end", dict(reason=dict(kind="completed")))
    add("compaction/start", dict(compactionId="a"))
    add(
        "compaction/summary",
        dict(compactionId="a", summary="SUMMARY-A", shadowedRange=dict(start=1, end=2)),
    )
    add(
        "user/message",
        dict(source=dict(kind="compaction")),
        dict(op="replace", startSeq=1, endSeq=2),
    )
    add("compaction/end", dict(compactionId="a"))

    def run():
        file.write_text("".join(json.dumps(x) + "\n" for x in rows))
        return client["read_dsh"](cwd, sid)

    result = run()
    assert (
        result[-1]["checkpoint"]["seqs"] == [1, 2]
        and result[-1]["output"] == "SUMMARY-A"
    ), result
    rows[-1]["data"]["error"] = "interrupted"
    assert [x["kind"] for x in run()] == ["userMessage", "agentMessage", "turnEnd"]
    rows.pop()
    assert len(run()) == 3
    rows[0]["version"] = 9
    assert not run()


def patches():
    s = Acp(SimpleNamespace(stdin=io.BytesIO()), "/", None, "claude")
    emitted = []
    s.emit = lambda t, **fields: emitted.append((t, fields))

    def update(**kwargs):
        s.update(
            dict(compactionId="stable", sessionUpdate="compaction_update", **kwargs)
        )

    update(status="in_progress")
    chunk = dict(
        sessionUpdate="compaction_summary_chunk",
        compactionId="stable",
        content=dict(type="text", text="draft"),
    )
    s.update(chunk)
    assert emitted[-1][1]["output"] == "draft"
    long = "内容" * 150000
    s.update({**chunk, "content": {"type": "text", "text": long}})
    assert emitted[-1][1]["output"] == "draft" + long
    update(status="completed", summary=[dict(type="text", text="final")])
    assert emitted[-1][1]["output"] == "final"
    update(status="completed", summary=None)
    assert not emitted[-1][1]["output"]
    assert len(set(x[1]["id"] for x in emitted)) == 1
    s.loaded = True
    s.session = "s"
    emitted.clear()
    s.prompt(
        dict(
            op="send",
            text="latest",
            continuation=dict(token="t", items=[dict(role="user", text="previous")]),
        )
    )
    assert not any(t == "contextReceipt" for t, _ in emitted)
    s.receive(dict(id=s.seq, result=dict(stopReason="end_turn")))
    assert [x for t, x in emitted if t == "contextReceipt"] == [
        dict(token="t", received=True)
    ]


with tempfile.TemporaryDirectory(dir="/tmp") as folder:
    home = Path(folder).resolve()
    cwd = home / "project"
    cwd.mkdir()
    sid = str(uuid.uuid4())
    with patch.dict(
        os.environ,
        dict(
            HOME=str(home),
            QODERCN_CONFIG_DIR=str(home / ".qoder-cn"),
            CLAUDE_CONFIG_DIR=str(home / ".claude"),
            DSH_HOME=str(home / ".dsh"),
        ),
    ):
        for provider in ("qoder", "claude"):
            file = transcript(home, cwd, sid, provider)
            check_rows(read(provider, sid, cwd, "/nonexistent"))
            assert not read(provider, str(uuid.uuid4()), cwd, "/nonexistent")
            if provider == "qoder" and os.environ.get("PANETIDE_QODER_SDK_TEST"):
                sdk = os.environ["PANETIDE_QODER_SDK_TEST"]
                views = readers["qoder_views"](sdk, cwd, sid)
                assert views
                check_rows(list(readers["public_history"](views)))
                print("PASS Qoder CN official SDK runtime + historical")
            file.rename(home / provider)
            file.symlink_to(home / provider)
            assert not read(provider, sid, cwd, "/nonexistent")
        root = (
            home
            / ".gemini"
            / "antigravity-cli"
            / "brain"
            / sid
            / ".system_generated"
            / "logs"
        )
        root.mkdir(parents=True)
        (root / "transcript.jsonl").write_text(
            "\n".join(
                json.dumps(dict(role=r, text=t))
                for r, t in [
                    ("user", "hello"),
                    ("developer", "private"),
                    ("model", "hi"),
                ]
            )
        )
        assert [x["text"] for x in read("antigravity", sid, cwd, "")] == ["hello", "hi"]
        assert not read("antigravity", "../" + sid, cwd, "")
        dsh(home, cwd, sid)
        patches()
print("PASS native fallback, branches, DSH ranges, ACP summary patches and receipts")
