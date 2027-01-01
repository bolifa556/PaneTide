"""Exercise the SSH reader against an isolated scoped Codex fixture."""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path


def run(script):
    with tempfile.TemporaryDirectory() as folder:
        home = Path(folder)
        (home / "sessions").mkdir()
        db = sqlite3.connect(home / "state_5.sqlite")
        db.execute("create table threads(id text primary key, rollout_path text)")
        ids = [str(uuid.uuid4()) for _ in range(3)]
        for n, thread in enumerate(ids):
            file = (home / "sessions" if n < 2 else home) / (
                "rollout-" + thread + ".jsonl"
            )
            lines = [
                {"type": "session_meta", "payload": {"id": thread}},
                {
                    "type": "event_msg",
                    "payload": {"type": "user_message", "message": "搜索工作区"},
                },
                {
                    "type": "event_msg",
                    "payload": {"type": "agent_message", "message": "工作区路径"},
                },
                {
                    "type": "event_msg",
                    "payload": {
                        "type": "agent_message",
                        "message": "隐藏工作区",
                        "moderation": {"display": {"mode": "hide"}},
                    },
                },
                {
                    "type": "response_item",
                    "payload": {"type": "reasoning", "text": "工作区内部"},
                },
            ]
            file.write_text("".join(json.dumps(line) + "\n" for line in lines))
            db.execute("insert into threads values (?,?)", (thread, str(file)))
        source = home / "sessions" / ("rollout-" + ids[0] + ".jsonl")
        cutoff = source.stat().st_size
        with source.open("a") as f:
            f.write(
                json.dumps(
                    {
                        "type": "event_msg",
                        "payload": {
                            "type": "user_message",
                            "message": "分支以后的工作区",
                        },
                    }
                )
                + "\n"
            )
        segment = (
            home
            / "sessions"
            / ("rollout-" + ids[0] + "_" + str(uuid.uuid4()) + ".jsonl")
        )
        segment.write_text(
            json.dumps(
                {
                    "type": "session_meta",
                    "payload": {
                        "id": ids[0],
                        "history_base": {
                            "thread_id": ids[0],
                            "end_byte_offset": cutoff,
                            "end_ordinal_exclusive": 5,
                        },
                    },
                }
            )
            + "\n"
            + json.dumps(
                {
                    "type": "event_msg",
                    "payload": {"type": "agent_message", "message": "工作区 工作区"},
                }
            )
            + "\n"
            + " " * 300000
            + "\n"
        )
        db.execute(
            "update threads set rollout_path=? where id=?", (str(segment), ids[0])
        )
        db.commit()
        db.close()
        data = subprocess.check_output(
            [sys.executable, "-I", "-c", script],
            input=json.dumps(
                dict(query="工作区", ids=[["a", ids[0]], ["c", ids[2]]])
            ).encode(),
            env=dict(os.environ, CODEX_HOME=folder, CODEX_SQLITE_HOME=folder),
        )
        found = json.loads(data)
        assert list(found) == ["a"] and [r["snippet"] for r in found["a"]] == [
            "搜索工作区",
            "工作区路径",
            "工作区 工作区",
        ]
        assert found["a"][-1]["count"] == 2
        with segment.open("a") as out:
            for i in range(131):
                print(
                    json.dumps(
                        dict(
                            type="event_msg",
                            payload=dict(type="user_message", message=f"paging-{i}"),
                        )
                    ),
                    file=out,
                )

        def page(offset):
            return json.loads(
                subprocess.check_output(
                    [sys.executable, "-I", "-c", script],
                    input=json.dumps(
                        dict(query="paging-", ids=[["a", ids[0]]], offset=offset)
                    ).encode(),
                    env=dict(os.environ, CODEX_HOME=folder, CODEX_SQLITE_HOME=folder),
                )
            )

        first = page(0)
        last = page(first["more"])
        assert len(first["a"]) == 128 and "more" not in last
        assert {r["snippet"] for r in first["a"] + last["a"]} == {
            f"paging-{i}" for i in range(131)
        }
        print("PASS scoped message search, moderation, path bounds and results")


if __name__ == "__main__":
    run(Path("src-tauri/src/search_dialogue.py").read_text())
