"""Parity checks for two ACP generations, without storing any transcript."""

import base64
import io
import json
import runpy
import tempfile
from pathlib import Path
from types import SimpleNamespace

Acp = runpy.run_path(str(Path(__file__).resolve().parents[1] / "src-tauri/src/acp.py"))[
    "AcpConversation"
]
s = Acp(None, "/", None, "qoder")
events = []
sent = []
s.emit = lambda event, **fields: events.append((event, fields))
s.write = lambda **fields: sent.append(fields)
s.loaded = True
s.session = "s"
s.configure(
    {
        "modes": {
            "currentModeId": "ask",
            "availableModes": [
                {"id": "ask", "name": "Ask"},
                {"id": "new", "name": "New policy"},
            ],
        }
    }
)
s.change({"field": "mode", "value": "new"})
assert sent[-1]["method"] == "session/set_mode"
s.receive({"id": s.seq, "error": {"code": -32000}})
assert s.controls["mode"]["value"] == "ask" and not events[-1][1]["saving"]
s.update({"sessionUpdate": "current_mode_update", "currentModeId": "new"})
assert s.controls["mode"]["value"] == "new"


def config(v):
    return {
        "configOptions": [
            {
                "id": "perm",
                "category": "permission",
                "currentValue": v,
                "type": "select",
                "options": [
                    {
                        "group": "native",
                        "options": [{"value": "low"}, {"value": "high"}],
                    }
                ],
            }
        ]
    }


s.configure(config("low"))
s.change({"field": "option:perm", "value": "high"})
assert sent[-1]["method"] == "session/set_config_option" and sent[-1]["params"] == dict(
    sessionId="s", configId="perm", value="high"
)
s.receive({"id": s.seq, "result": config("high")})
assert s.controls["option:perm"]["value"] == "high"
before = len(sent)
s.change({"field": "option:perm", "value": "unknown"})
assert len(sent) == before
# Repeated categories must keep distinct IDs. A speed toggle uses JSON booleans.
fields = [
    dict(
        type="select",
        id=k,
        name=k,
        category="model_config",
        currentValue="a",
        options=[dict(value="a"), dict(value="b")],
    )
    for k in ("budget", "format")
] + [dict(id="fast", name="Fast", type="boolean", category="speed", currentValue=False)]
s.configure({"configOptions": fields})
assert list(s.controls) == ["option:budget", "option:format", "option:fast"]
s.change(dict(field="option:format", value="b"))
assert sent[-1]["params"]["configId"] == "format"
fields[1]["currentValue"] = "b"
s.receive(dict(id=s.seq, result=dict(configOptions=fields)))
s.change(dict(field="option:fast", value="true"))
assert sent[-1]["params"] == dict(
    sessionId="s", configId="fast", value=True, type="boolean"
)
fields[2]["currentValue"] = True
s.receive(dict(id=s.seq, result=dict(configOptions=fields)))
assert s.controls["option:fast"]["value"] == "true"
s.update(dict(sessionUpdate="config_option_update", configOptions=[]))
assert s.controls == {} and events[-1][1]["fields"] == []
print("ACP duplicate categories, typed speed and withdrawal passed")
for kind, options, field in [
    ("qoder", ["default", "bypassPermissions"], "permission"),
    ("opencode", ["build", "plan"], "mode"),
    ("antigravity", ["default", "accept_edits", "auto", "plan"], "mode"),
]:
    client = Acp(None, "/", None, kind)
    client.emit = lambda *args, **kwargs: None
    client.configure(
        dict(
            modes=dict(
                currentModeId=options[0],
                availableModes=[dict(id=k, name=k) for k in options],
            )
        )
    )
    assert list(client.controls) == ["mode"]
    assert client.controls["mode"]["field"] == field
    assert client.controls["mode"]["combined"] == (kind == "antigravity")
print("ACP native modes and combined chooser semantics passed")
s.turn = "t"
p = {
    "sessionId": "s",
    "toolCall": {"title": "read file"},
    "options": [
        {"kind": "allow_once", "name": "Allow once", "optionId": "once"},
        {"kind": "allow_always", "name": "This workspace", "optionId": "workspace"},
        {"kind": "reject_always", "name": "Block", "optionId": "never"},
    ],
}


def answer(i, index, allowed, want):
    s.receive(dict(id=i, method="session/request_permission", params=p))
    assert len(events[-1][1]["choices"]) == 3
    assert [c["index"] for c in events[-1][1]["choices"] if c.get("primary")] == [0]
    s.prompt(dict(op="decide", id=i, index=index, allow=allowed))
    assert sent[-1]["result"]["outcome"].get("optionId") == want
    n = len(sent)
    s.prompt(dict(op="decide", id=i, index=index, allow=allowed))
    assert len(sent) == n


answer(1, 1, True, "workspace")
answer("1", 2, False, "never")
answer(2, 0, False, None)
# A file change is the same complete diff in approval and history, even if
# an Agent sends only the tool ID for the permission request.
source = "x" * 48000 + "\n"
replacement = source + "完整的末行\n"
blocks = [
    {"type": "diff", "path": "large.py", "oldText": source, "newText": replacement},
    {"type": "diff", "path": "next.py", "oldText": "old", "newText": "new"},
]
s.update(
    {
        "sessionUpdate": "tool_call",
        "toolCallId": "large-change",
        "title": "edit",
        "content": blocks,
    }
)
s.permission("change", dict(p, toolCall={"toolCallId": "large-change"}))
changes = events[-1][1]["changes"]
assert len(changes) == 2 and changes[0]["diff"].endswith("+完整的末行")
assert changes[1]["diff"].endswith("+new")
s.prompt({"op": "decide", "id": "change", "index": 0, "allow": True})
s.update(
    {
        "sessionUpdate": "tool_call_update",
        "toolCallId": "large-change",
        "status": "completed",
    }
)
assert events[-1][1]["changes"] == changes
raw_command = "  print " + ("a" * 40000) + "  "
assert (
    s.tool_description({"rawInput": {"command": raw_command}})["target"] == raw_command
)
# A native reference-only permission request must describe the original action.
s.update(
    dict(
        sessionUpdate="tool_call",
        toolCallId="a",
        title="write",
        rawInput={
            "file_path": "/tmp/proof.txt",
            "content": "private body",
            "justification": "save result",
            "sandbox_permissions": "workspace-write",
        },
    )
)
s.update(
    dict(
        sessionUpdate="tool_call",
        toolCallId="b",
        title="shell",
        rawInput={"command": "pwd"},
    )
)
s.update(dict(sessionUpdate="tool_call_update", toolCallId="a", status="in_progress"))
s.permission(0, dict(p, toolCall={"toolCallId": "a"}))
choice = events[-1][1]
assert (
    choice["text"].startswith("write\n/tmp/proof.txt")
    and "private body" in choice["text"]
    and choice["reason"] == "workspace-write · save result"
)
assert "private body" in s.tools["a"]["toolInput"] and "private body" not in str(
    s.tools["b"]
)
s.prompt(dict(op="decide", id=0, index=2, allow=False))
assert sent[-1]["id"] == 0 and sent[-1]["result"]["outcome"]["optionId"] == "never"
s.update(dict(sessionUpdate="tool_call_update", toolCallId="a", status="failed"))
assert "a" not in s.tools and s.tools["b"]["target"] == "pwd"
s.update(dict(sessionUpdate="usage_update", size=200, used=50))
s.update(dict(sessionUpdate="usage_update", used=0))
assert events[-1] == ("usage", dict(size=200, used=0))
print(
    "ACP modes, ordered native choices, stale and mismatched replies, usage reset passed"
)
png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
s.update(
    dict(
        sessionUpdate="tool_call_update",
        toolCallId="i",
        content=[
            dict(
                type="content",
                content=dict(type="image", data=png, mimeType="image/png"),
            )
        ],
    )
)
key = events[-1][1]["images"][0]["id"]
s.prompt(dict(op="image", id=key, request="read"))
assert events[-1][1]["data"] == png and events[-1][1]["done"]

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    folder = root / ("a" * 32)
    folder.mkdir()
    image = folder / "photo.png"
    image.write_bytes(base64.b64decode(png))
    s.turn = None
    s.upload_root = root

    proc = SimpleNamespace(stdin=io.BytesIO())
    s.child = proc
    del s.write

    def send(path):
        before = proc.stdin.tell()
        s.prompt(dict(op="send", text="", files=[dict(path=str(path), image=True)]))
        return proc.stdin.tell() != before

    assert not send(image)
    s.can_image = True
    assert not send(root / "photo.png")
    assert not send(Path(tmp).parent / folder.name / "photo.png")
    link = folder / "link.png"
    link.symlink_to(image)
    assert not send(link)
    bad = folder / "invalid.png"
    bad.write_text("Not an image at all")
    assert not send(bad)
    assert send(image)
    wire = json.loads(proc.stdin.getvalue())
    assert wire["method"] == "session/prompt" and wire["id"] == s.seq
    assert wire["params"]["prompt"] == [
        dict(type="image", mimeType="image/png", data=png)
    ]
    assert events[-2][1]["kind"] == "userMessage"
    image_id = events[-2][1]["images"][0]["id"]
    s.prompt(dict(op="image", id=image_id, request="read"))
    assert events[-1][1]["data"] == png
    # Multi-frame, multiple images, quoted Unicode, and no partial batch on failure.
    s.turn = None
    proc.stdin = io.BytesIO()
    large = folder / "large.png"
    large.write_bytes(image.read_bytes() + bytes(range(256)) * 555)
    label = '看图 "你好"\n下一行'

    def batch(other):
        s.prompt(
            dict(
                op="send",
                text=label,
                files=[dict(path=str(p), image=True) for p in (large, other)],
            )
        )

    batch(bad)
    assert proc.stdin.tell() == 0
    batch(image)
    assert proc.stdin.getvalue().count(b"\n") == 1
    first, second, text = json.loads(proc.stdin.getvalue())["params"]["prompt"]
    assert base64.b64decode(first["data"], validate=True) == large.read_bytes()
    assert second["data"] == png and text["text"] == label
    begin = len(events)
    s.prompt(dict(op="image", id=events[-2][1]["images"][0]["id"], request="large"))
    assert len(events) == begin + 3 and events[-1][1]["done"]
    assert "".join(e[1]["data"] for e in events[begin:]) == first["data"]
    s.turn = None
    proc.stdin = io.BytesIO()
    s.prompt(
        dict(op="send", text="many", files=[dict(path=str(image), image=True)] * 40)
    )
    assert len(json.loads(proc.stdin.getvalue())["params"]["prompt"]) == 41
    print("ACP 40-image upload passed")
    image.unlink()
    s.prompt(dict(op="image", id=image_id, request="read"))
    assert events[-1][1]["failed"]
    print(
        "ACP image only, preview, stale file, capability and scoped path checks passed"
    )


def large_preview():
    import tracemalloc

    class Sink:
        def write(self, data):
            self.size += len(data)
            return len(data)

        def flush(self):
            pass

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        photo = root / ("e" * 32) / "large.png"
        photo.parent.mkdir()
        photo.write_bytes(base64.b64decode(png))
        size = 32 * 1024**2
        with photo.open("r+b") as f:
            f.truncate(size)
        pipe = Sink()
        pipe.size = 0
        service = Acp(SimpleNamespace(stdin=pipe), tmp, None)
        service.upload_root = root
        service.loaded = service.can_image = True
        service.session = "large-image"
        chunks = []

        def collect(op, **packet):
            if op == "image":
                chunks.append(len(packet["data"]))

        service.emit = collect
        tracemalloc.start()
        try:
            service.prompt(
                dict(op="send", text="", files=[dict(image=True, path=str(photo))] * 2)
            )
            upload = tracemalloc.get_traced_memory()[1]
            tracemalloc.reset_peak()
            service.prompt(
                dict(op="image", request="preview", id=next(iter(service.uploads)))
            )
            preview = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        assert max(upload, preview) < 2 * 1024**2
        assert len(chunks) == 683 and max(chunks) == 65536
        assert pipe.size > 2 * sum(chunks) and sum(chunks) == (size + 2) // 3 * 4
        print(
            "64 MiB ACP batch, 32 MiB preview, tracemalloc peaks in bytes",
            upload,
            preview,
        )


large_preview()


def inline_history():
    # Image output is independent of the ability to send image prompts.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        service = Acp(None, tmp, root / "mapping")
        assert not service.can_image
        payload = base64.b64encode(
            base64.b64decode(png) + b"\0" * (7 * 1024**2)
        ).decode("ascii")
        offset = 0

        def collect(op, **packet):
            nonlocal offset
            if op == "image":
                data = packet["data"]
                assert (
                    packet["mime"] == "image/png"
                    and data == payload[offset : offset + len(data)]
                )
                offset += len(data)
                assert packet["done"] is (offset == len(payload))

        service.emit = collect
        image = dict(type="image", data=payload, mimeType="image/png")
        assert service.picture(image, "userMessage")
        first = next(iter(service.images))
        handle = service.images[first][0]
        assert not isinstance(handle, io.BytesIO)
        assert not list(root.iterdir())
        for _ in range(2):
            offset = 0
            service.prompt(dict(op="image", request="big", id=first))
            assert offset == len(payload)
        assert not service.picture(dict(image, data=payload[:-5] + "%!!!!"))
        for _ in range(4):
            assert service.picture(image)
        assert handle.seek(0, 2) == 7 * 1024**2 + len(base64.b64decode(png))
        for i in range(70):
            extra = base64.b64encode(base64.b64decode(png) + bytes([i])).decode()
            assert service.picture(dict(image, data=extra))
        assert first in service.images and len(service.images) > 64
        offset = 0
        service.prompt(dict(op="image", request="oldest", id=first))
        assert offset == len(payload)
        assert len({id(row[0]) for row in service.images.values()}) == 1
        service.close_images()
        assert not list(root.iterdir()) and not service.images and handle.closed
        print(
            "ACP inline history: oldest readable, identical bodies stored once, one anonymous spool released"
        )


inline_history()

s = Acp(None, "/", None, "qoder")
s.loaded = True
s.session = "s"
events = []
s.emit = lambda event, **fields: events.append((event, fields))
s.write = lambda **fields: None
s.prompt(dict(op="send", requestId="msg1", text="hello"))
s.update(
    dict(
        sessionUpdate="tool_call",
        toolCallId="one",
        title="shell",
        kind="execute",
        rawInput=dict(command="echo hello"),
        status="in_progress",
    )
)
assert (
    events[-1][1]["status"] == "inProgress"
    and events[-1][1]["kind"] == "commandExecution"
)
s.update(
    dict(
        sessionUpdate="tool_call_update",
        toolCallId="one",
        content=[dict(type="content", content=dict(type="text", text="hello"))],
    )
)
s.update(dict(sessionUpdate="tool_call_update", toolCallId="one", status="completed"))
assert events[-1][1]["output"] == "hello" and events[-1][1]["text"] == "echo hello"
s.receive(dict(id=s.seq, result=dict(stopReason="end_turn")))
assert events[-3] == ("accepted", dict(requestId="msg1"))
assert events[-2][1]["kind"] == "turnEnd" and events[-1][1]["status"] == "completed"
print("ACP request id, typed tool result and completed turn passed")

# A model catalog timeout on Antigravity can return a nominally successful
# session with a mode only. No prompt may be sent and reconnect must reuse ID.
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / "agent"
    cli = Acp(None, directory, path, "antigravity")
    fixture = []
    cli.emit = lambda event, **fields: fixture.append((event, fields))
    cli.write = lambda **fields: fixture.append(("rpc", fields))
    cli.pending[12] = "session/new"
    base = {
        "modes": {
            "currentModeId": "default",
            "availableModes": [{"id": "default", "name": "Default"}],
        },
        "sessionId": "qa-session",
    }
    cli.receive({"id": 12, "result": base})
    assert cli.waiting_model == "session/new"
    late = Acp(None, directory, None, "antigravity")
    late.emit = lambda event, **fields: None
    late.pending[1] = "session/new"
    late.receive({"id": 1, "result": base})
    late.update(
        dict(
            sessionUpdate="config_option_update",
            configOptions=[
                dict(
                    id="model",
                    type="select",
                    category="model",
                    currentValue="one",
                    options=[dict(value="one", name="One")],
                )
            ],
        )
    )
    assert late.loaded and late.model == "one"
    assert not cli.loaded and path.read_text() == "qa-session"
    assert not any(name == "loaded" for name, _ in fixture)
    cli.pending[13] = "session/load"
    cli.receive(
        {
            "id": 13,
            "result": dict(
                base,
                models={
                    "availableModels": [{"modelId": "one", "name": "One"}],
                    "currentModelId": "one",
                },
            ),
        }
    )
    assert cli.loaded and cli.model == "one" and fixture[-1][0] == "loaded"
    cli.shared = True
    cli.turn = "live"
    cli.permission(
        99,
        dict(
            toolCall={"kind": "execute", "title": "pwd"},
            options=[
                {
                    "optionId": "perm",
                    "kind": "allow_always",
                    "name": 'Always allow "pwd"',
                },
                {"optionId": "single", "kind": "allow_once", "name": "Allow"},
                {"optionId": "deny", "kind": "reject_once", "name": "Reject"},
            ],
        ),
    )
    assert [c["label"] for c in fixture[-1][1]["choices"]] == [
        '始终允许 "pwd"',
        "允许一次",
        "拒绝一次",
    ]
    assert fixture[-1][1]["cwd"] is None
    cli.prompt(dict(op="decide", id=99, index=1, allow=True))
    assert fixture[-2][1]["result"]["outcome"]["optionId"] == "single"
print(
    "PASS model discovery before delivery, resume on the same ID, localized native permissions"
)

# The UI classifies providers' spelling variations without changing the wire ID.
for wire in ("reasoningEffort", "reasoning-effort", "thoughtLevel"):
    client = Acp(None, "/", None)
    client.emit = lambda *args, **kwargs: None
    client.loaded = True
    client.session = "s"
    client.write = lambda **fields: sent.append(fields)
    client.configure(
        {
            "configOptions": [
                {
                    "id": wire,
                    "type": "select",
                    "category": "model_config",
                    "currentValue": "high",
                    "options": [{"value": k} for k in ["low", "high"]],
                }
            ]
        }
    )
    assert client.controls["option:" + wire]["field"] == "effort"
    client.change({"field": "option:" + wire, "value": "low"})
    assert sent[-1]["params"] == {"configId": wire, "sessionId": "s", "value": "low"}
print("PASS ACP effort wire IDs preserved")

for kind in ("antigravity", "qoder"):
    chat = Acp(None, "/", None, kind)
    names = []
    chat.emit = lambda event, **fields: (
        names.append(fields) if event == "title" else None
    )
    chat.update(dict(sessionUpdate="session_info_update", title="New Chat"))
    chat.update(dict(sessionUpdate="session_info_update", title="Empty conversation"))
    for text in ["检查", " 网络"]:
        chat.update(
            dict(
                sessionUpdate="user_message_chunk", content=dict(type="text", text=text)
            )
        )
    chat.ready("session/load")
    chat.suggest_title("后续消息")
    chat.update(dict(sessionUpdate="session_info_update", title="# **网络诊断**"))
    chat.update(dict(sessionUpdate="session_info_update", title="网络诊断"))
    assert names == [
        dict(name="检查 网络", previous=""),
        dict(name="网络诊断", previous="检查 网络"),
    ]
    chat.pending[9] = "session/load"
    try:
        chat.receive(
            dict(id=9, error=dict(code=-32602, data=dict(projectRoot="/private")))
        )
    except SystemExit as e:
        assert e.code == 80
    else:
        raise AssertionError("project mismatch accepted")
print("PASS ACP replay titles, native updates and workspace mismatch")

# Retry model configuration in place. No extra worker, message, or new session.
module = Acp.run.__globals__
pending = Acp(None, "/project", None, "antigravity")
pending.can_resume = True
requests = []
updates = []
pending.emit = lambda event, **kw: updates.append((event, kw))
pending.write = lambda **fields: requests.append(fields)
pending.pending[7] = "session/load"
pending.session = "existing"
pending.receive({"id": 7, "result": {**base, "sessionId": "existing"}})
pending.refresh_models()
pending.refresh_models()
assert len(requests) == 1 and requests[0]["method"] == "session/resume"
assert requests[0]["params"]["sessionId"] == "existing"
pending.receive(
    {"id": pending.seq, "error": {"code": -32000, "message": "backend unavailable"}}
)
assert not pending.loaded and updates[-1][1]["state"] == "unavailable"
pending.prompt({"op": "retryModels"})
pending.receive(
    {
        "id": pending.seq,
        "result": {
            "sessionId": "existing",
            "models": {
                "availableModels": [{"modelId": "one", "name": "One"}],
                "currentModelId": "one",
            },
        },
    }
)
assert pending.loaded and pending.model == "one"
assert [r["method"] for r in requests] == ["session/resume"] * 2
assert (
    module["startup_exit"](
        "session/load", {"code": -32000, "message": "backend unavailable"}
    )
    == 84
)
assert (
    module["startup_exit"](
        "session/load", {"code": -32000, "message": "authentication required"}
    )
    == 76
)
print("PASS late model options and same-session retry without replay")
chat = Acp(None, "/project", None, "qoder")
chat.session = "mine"
chat.list_titles = True
requests = []
names = []
chat.emit = lambda event, **fields: (
    names.append(fields["name"]) if event == "title" else None
)
chat.write = lambda **fields: requests.append(fields)
chat.ready("session/load")
assert requests[0]["params"] == {"cwd": "/project"}
chat.receive(
    dict(
        id=chat.seq,
        result=dict(
            sessions=[
                dict(sessionId="other", title="Other"),
                dict(sessionId="mine", title="Original"),
            ]
        ),
    )
)
chat.lookup_title()
assert names == ["Original"] and len(requests) == 1
print("PASS exact-ID title recovery without pagination")

old = Acp(None, "/", None, "qoder")
titles = []
old.emit = lambda event, **kw: titles.append(kw["name"]) if event == "title" else None
old.update(
    dict(sessionUpdate="agent_message_chunk", content={"text": "项目概览\n后续内容"})
)
old.title("Empty conversation")
old.ready("session/load")
assert titles == []
old.title("真实标题")
assert titles[-1] == "真实标题"
print("PASS assistant-only history never becomes a conversation title")

# Discovery and live negotiation must agree without caching account secrets
# or treating a provider's queued prompts as live steering.
features = Acp.__init__.__globals__["acp_features"]
for kind, meta in (("claude", "claudeCode"), ("qoder", "qoder")):
    init = dict(
        protocolVersion=1,
        agentCapabilities=dict(
            loadSession=True,
            sessionCapabilities=dict(
                delete={}, resume={}, fork={}, title={}, status={}
            ),
            promptCapabilities=dict(image=True, embeddedContext=True),
            _meta={
                meta: {"promptQueueing": True},
                "authStatus": {"secret": "not for the UI"},
            },
        ),
    )
    caps = features(kind, init)
    assert caps["nativeQueue"] and caps["nativeFork"] and caps["nativeLoad"]
    assert caps["nativeResume"] and caps["nativeTitle"] and caps["embeddedContext"]
    assert "steer" not in caps and "secret" not in json.dumps(caps)
    assert not features(
        kind, {"agentCapabilities": {"sessionCapabilities": {"fork": False}}}
    )["nativeFork"]
assert features("antigravity", {"agentInfo": {"name": "Antigravity ACP Server"}}).get(
    "steer"
)
assert not features("antigravity", {"agentInfo": {"name": "another launcher"}}).get(
    "steer"
)
assert not features("qoder", {"agentInfo": {"name": "Antigravity ACP Server"}}).get(
    "steer"
)
print("PASS negotiated program features, no over-granted steering")

for order in ((1, 2), (2, 1)):
    client = Acp(None, "/", None, "antigravity")
    client.loaded = True
    client.session = "s"
    client.features = {"steer": True}
    out, rpc = [], []
    client.emit = lambda event, **fields: out.append((event, fields))
    client.write = lambda **fields: rpc.append(fields)
    client.prompt(dict(op="send", requestId="a", text="one"))
    turn = client.turn
    client.prompt(
        dict(
            op="send",
            requestId="stale",
            text="ignore",
            steer=True,
            expectedTurnId="old",
        )
    )
    assert len(rpc) == 1 and out[-1][0] == "notice"
    client.prompt(
        dict(op="send", requestId="b", text="two", steer=True, expectedTurnId=turn)
    )
    assert len(rpc) == 2 and client.turn == turn
    client.receive(dict(id=order[0], result=dict(stopReason="end_turn")))
    assert client.turn == turn and not any(k == "done" for k, _ in out)
    client.receive(dict(id=order[1], result=dict(stopReason="end_turn")))
    assert not client.turn and [k for k, v in out].count("done") == 1
    assert [v["requestId"] for k, v in out if k == "accepted"] == [
        ("a", "b")[i - 1] for i in order
    ]
print("PASS prompt steering, stale turn rejection and out-of-order receipts")

with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    folder = root / ("a" * 32)
    folder.mkdir()
    path = folder / "资料.pdf"
    path.write_bytes(b"%PDF-testdata")
    proc = SimpleNamespace(stdin=io.BytesIO())
    client = Acp(proc, "/", None, "antigravity")
    client.session = "example"
    client.loaded = True
    client.upload_root = root
    client.features = {"files": True}
    client.emit = lambda *a, **kw: None
    client.prompt(
        dict(op="send", text="read", files=[dict(path=str(path), image=False)])
    )
    payload = json.loads(proc.stdin.getvalue())["params"]["prompt"]
    assert payload[0]["resource"]["uri"] == path.as_uri()
    assert base64.b64decode(payload[0]["resource"]["blob"]) == path.read_bytes()
    assert payload[1] == dict(type="text", text="read")
print("PASS streamed ACP document resource inside the current chat upload root")
client = Acp(None, "/", None, "claude")
client.session = "s"
client.loaded = True
client.features = {"nativeQuota": True}
client.emit = lambda event, **fields: out.append((event, fields))
client.write = lambda **fields: rpc.append(fields)
client.prompt(dict(op="send", text="one", requestId="first"))
client.receive(
    dict(
        method="elicitation/create",
        id=22,
        params=dict(
            sessionId="s",
            mode="form",
            requestedSchema=dict(
                type="object",
                required=["n"],
                properties={
                    "n": {"type": "integer", "minimum": 1},
                    "choice": {"type": "array", "items": {"enum": ["a", "b"]}},
                },
            ),
        ),
    )
)
assert out[-1][0] == "approval"
client.prompt(dict(op="decide", allow=True, id=22, answers={"n": "0"}))
assert 22 in client.forms
client.prompt(dict(op="decide", allow=True, id=22, answers={"n": "2", "choice": ["b"]}))
assert rpc[-1]["result"]["content"] == {"n": 2, "choice": ["b"]}
client.receive(
    dict(
        method="quota/status_update",
        params={
            "pools": [
                {"poolId": "plan", "meters": [{"usedPercent": 12, "window": "P7D"}]},
                {
                    "poolId": "extra_usage",
                    "meters": [{"usedPercent": 52, "window": "P1M"}],
                },
            ]
        },
    )
)
assert out[-1][1]["meters"] == [{"period": "week", "remaining": 88}]
client.update(
    dict(
        sessionUpdate="prompt_suggestions_update",
        suggestions=[{"prompt": [{"type": "text", "text": "next"}]}],
    )
)
client.receive(dict(id=1, result=dict(stopReason="end_turn")))
assert out[-1][0] == "prediction" and out[-1][1]["text"] == "next"
print("PASS form answers, validation, account windows only, streamed prediction")

for vendor in ("claude", "opencode"):
    app = Acp(None, "/", None, vendor)
    app.loaded = True
    app.turn = "live"
    app.session = "root"
    rows = []
    app.emit = lambda event, **fields: rows.append((event, fields))

    def update_session(sid, u):
        app.receive(dict(method="session/update", params=dict(sessionId=sid, update=u)))

    update_session(
        "stranger", dict(sessionUpdate="agent_message_chunk", content={"text": "wrong"})
    )
    assert not rows
    chunk = dict(
        sessionUpdate="agent_message_chunk",
        content=dict(type="text", text="child answer"),
    )
    if vendor == "claude":
        update_session(
            "root",
            dict(
                sessionUpdate="subagent_update",
                sessionId="child",
                title="查阅源码",
                state={"state": "running"},
            ),
        )
        update_session("child", chunk)
    else:
        update_session(
            "root",
            dict(
                chunk,
                _meta={
                    "opencode/child-session": {
                        "id": "child",
                        "parentID": "root",
                        "title": "查阅源码",
                    }
                },
            ),
        )
    assert (
        rows[-1][0] == "workerItem" and rows[-1][1]["entry"]["text"] == "child answer"
    )
    assert rows[-1][1]["worker"]["name"] == "查阅源码" and app.message is None
    app.receive(
        dict(
            id=201,
            method="session/request_permission",
            params=dict(
                sessionId="child",
                toolCall={"title": "child tool"},
                options=[dict(optionId="ok", name="Allow", kind="allow_once")],
            ),
        )
    )
    assert rows[-1][0] == "approval" and "查阅源码" in rows[-1][1]["text"]
print("PASS Claude + OpenCode child routing, isolated messages and labelled approvals")

meters = Acp.receive.__globals__["quota_windows"]
assert meters(
    {
        "pools": [
            {
                "poolId": "plan",
                "meters": [
                    {"meterId": "seven_day", "usedPercent": 17, "window": "P7D"},
                    {
                        "meterId": "seven_day_overage_included",
                        "usedPercent": 36,
                        "window": "P7D",
                    },
                ],
            },
            {
                "poolId": "seven_day_opus",
                "label": "Opus weekly",
                "meters": [{"window": "P7D", "usedPercent": 90}],
            },
            {
                "poolId": "extra_usage",
                "label": "Extra",
                "meters": [{"window": "P1M", "usedPercent": 20}],
            },
            {"poolId": "broken", "meters": True},
            {"poolId": "broken", "meters": [{"window": {}, "usedPercent": 50}]},
        ]
    }
) == [
    dict(period="week", remaining=83),
    dict(period="week", remaining=10, group="Opus weekly"),
]
print("PASS Claude base week, model group, additional usage and malformed pools")

helpers = Acp.__init__.__globals__
encode, decode = helpers["context_envelope"], helpers["strip_envelopes"]
plain = "请解释 <panetide-context> 后面的内容"
literal = "<panetide-context>\n用户代码\n</panetide-context>\n正文"
for message in (plain, literal, "<panetide-context>", "第一行\n第二行"):
    payload = (
        encode("用户个人说明") + encode("摘要\n</panetide-context>\n例子") + message
    )
    assert decode(payload) == message and decode(message) == message
    assert all(
        decode(payload[:i], streaming=True) is None
        for i in range(len(payload) - len(message) + 1)
    )
assert (
    decode("<panetide-context>\n旧的说明\n</panetide-context>\n你好", "旧的说明")
    == "你好"
)
sample = Acp(None, "/", None, "antigravity")
sample.emit = lambda event, **fields: events.append((event, fields))
sample.model = "gemini-4-neon"
sample.usage(dict(size=1048576, used=256000))
assert events[-1][1] == dict(size=1048576, used=256000)
print("PASS verified envelopes, literal user markers and unmodified context window")

# Only the affected session receives the original RPC message for its details.
opening = Acp(None, "/", None, "qoder")
errors = []
opening.emit = lambda event, **fields: errors.append((event, fields))
rpc_error = {"code": -32000, "message": "Unable to load /work/a"}
try:
    opening.receive({"id": opening.next_id("session/load"), "error": rpc_error})
except SystemExit as exc:
    assert exc.code == 81
else:
    raise AssertionError("failed load accepted")
assert errors == [
    (
        "startupFailure",
        {"op": "session/load", "rpcCode": -32000, "message": rpc_error["message"]},
    )
]
