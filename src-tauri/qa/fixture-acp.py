#!/usr/bin/env python3
"""Disposable protocol peer for the native WKWebView smoke test. No external IO."""

import json
import sys

if sys.argv[1:] == ["--version"]:
    print("1.2.6")
    sys.exit()
assert sys.argv[1:] == ["--acp"]


def notify(event):
    print(
        json.dumps(
            {
                "method": "session/update",
                "params": {"sessionId": "offline-image", "update": event},
            }
        ),
        flush=True,
    )


fields = [
    {
        "id": key,
        "type": "select",
        "name": label,
        "currentValue": values[0],
        "options": [{"value": v, "name": v} for v in values],
    }
    for key, label, values in (
        ("permission", "Permissions", ["default", "bypassPermissions"]),
        ("model", "Model", ["Test Model", "Test Mini"]),
        ("reasoningEffort", "Effort", ["medium", "high"]),
    )
]
image_received = False
for line in sys.stdin:
    request = json.loads(line)
    op = request["method"]
    if op == "initialize":
        result = {
            "protocolVersion": 1,
            "agentCapabilities": {"promptCapabilities": {"image": True}},
        }
    elif op == "session/new":
        result = {
            "sessionId": "offline-image",
            "configOptions": fields,
        }
    elif op == "session/set_config_option":
        params = request["params"]
        option = next(o for o in fields if o["id"] == params["configId"])
        assert any(v["value"] == params["value"] for v in option["options"])
        option["currentValue"] = params["value"]
        result = {"configOptions": fields}
    elif op == "session/prompt":
        prompt = request["params"]["prompt"]
        if prompt[-1]["type"] == "text" and prompt[-1]["text"].startswith(
            "<panetide-context>"
        ):
            intro, sep, content = prompt[-1]["text"].partition("</panetide-context>\n")
            assert sep and "pt list" in intro
            if not content:
                prompt.pop()
            else:
                prompt[-1]["text"] = content
        if prompt[0] == {"type": "text", "text": "恢复后继续核对附件"}:
            assert image_received
            notify(
                {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "已接续原图片对话"},
                }
            )
            result = {"stopReason": "end_turn"}
            print(json.dumps({"id": request["id"], "result": result}), flush=True)
            continue
        if prompt[0] == {"type": "text", "text": "检查附件能力"}:
            print(
                json.dumps({"id": request["id"], "result": {"stopReason": "end_turn"}}),
                flush=True,
            )
            continue
        if prompt[0]["type"] == "text":
            assert prompt[0]["text"] == "第一个实验和第二个实验\n" * 110
            notify({"sessionUpdate": "usage_update", "size": 475000, "used": 215000})
            notify(
                {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": "## 实验记录\n\n已检查两组输入。\n\n| 项目 | 内容 |\n| --- | --- |\n| 文件 | [实验说明](./missing-example.md) |\n| 结果 | 文本完整 |",
                    },
                }
            )
            print(
                json.dumps({"id": request["id"], "result": {"stopReason": "end_turn"}}),
                flush=True,
            )
            continue
        assert len(prompt) == 1 and prompt[0]["type"] == "image"
        assert prompt[0]["mimeType"] == "image/png"
        image_received = True
        notify({"sessionUpdate": "usage_update", "size": 200000, "used": 40200})
        notify(
            {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "check",
                "content": [{"type": "content", "content": prompt[0]}] * 2,
            }
        )
        notify(
            {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "已核对上传的图片。"},
            }
        )
        result = {"stopReason": "end_turn"}
    else:
        raise RuntimeError(op)
    print(json.dumps({"id": request["id"], "result": result}), flush=True)
