"""Real ACP adapter and pt routing with disposable, concurrent Agent sessions."""

import json
import os
import select
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src-tauri/src"
BUNDLE = (
    "PT_AGENTS="
    + (SRC / "agent-registry.json").read_text()
    + "\n"
    + "\n".join(
        (SRC / name).read_text()
        for name in ["acp_workspace.py", "acp_pool.py", "acp.py"]
    )
)
AGENT = r"""#!/usr/bin/env python3
import base64,json,os,sys,uuid,subprocess
from pathlib import Path
def emit(**msg):
    print(json.dumps(dict(jsonrpc='2.0',**msg)),flush=True)
def record(line):
    with open("test-log","a") as stream:
        stream.write(str(os.getpid())+" "+line+"\n")
record("started "+os.environ.get("PANETIDE_ACP_ROUTER",""))
requests={}
sessions=set()
for line in sys.stdin:
    msg=json.loads(line)
    k=msg["id"]
    method=msg.get("method")
    params=msg.get("params",{})
    if method=="initialize":
        emit(id=k,result=dict(protocolVersion=1,agentCapabilities=dict(loadSession=True,quota={},promptCapabilities={"image":True,"audio":True,"embeddedContext":True},sessionCapabilities=dict(close={}))))
    elif method in ("session/new","session/load"):
        sid=params.get("sessionId") or str(uuid.uuid4())
        assert sid not in sessions
        sessions.add(sid)
        emit(id=k,result=dict(sessionId=sid,models=dict(availableModels=[dict(modelId="one",name="One")],currentModelId="one")))
    elif method=="quota/status":
        emit(id=k,result={"pools":[{"poolId":"plan","meters":[{"window":"P7D","usedPercent":27}]}]})
    elif method=="session/prompt":
        sid=params["sessionId"]
        assert sid in sessions
        prompt=params["prompt"]
        if prompt[0]["type"]=="image":
            assert [p["type"] for p in prompt]==["image","image","audio","resource","text"]
            assert [len(base64.b64decode(p["data"],validate=True)) for p in prompt[:2]]==[125008,142009]
            assert base64.b64decode(prompt[2]["data"])==b"voice"
            assert prompt[2]["mimeType"].startswith("audio/")
            assert prompt[3]["resource"]["mimeType"]=="application/pdf"
            assert base64.b64decode(prompt[3]["resource"]["blob"])==b"%PDF-example"
            assert prompt[-1]["text"]=="picture check"
            record("images "+sid)
        token='approval-'+sid
        requests[token]=(sid,k)
        emit(id=token,method="session/request_permission",params=dict(sessionId=sid,toolCall=dict(kind="execute",title="check "+sid),
         options=[dict(kind="allow_once",optionId="yes"),dict(kind="reject_once",optionId="no")]))
    elif method=="session/close":
        sid=params["sessionId"]
        sessions.remove(sid)
        record("closed "+sid)
        emit(id=k,result={})
    elif not method:
        sid,seq=requests.pop(k)
        result=msg["result"]["outcome"]["optionId"]
        if result=="yes":
            env=dict(os.environ,ANTIGRAVITY_ROOT_CONVERSATION_ID=sid)
            found=subprocess.check_output(["pt","list"],env=env,timeout=5).decode().strip()
            assert subprocess.call(["pt","list"],env={**env,"ANTIGRAVITY_ROOT_CONVERSATION_ID":str(uuid.uuid4())},stderr=subprocess.DEVNULL)!=0
        else:found="denied"
        record(sid+" "+found)
        emit(method="session/update",params=dict(sessionId=sid,update=dict(sessionUpdate="agent_message_chunk",content=dict(type="text",text=found))))
        emit(id=seq,result=dict(stopReason="end_turn"))
record("exit")
"""


def send(proc, **packet):
    proc.stdin.write((json.dumps(packet) + "\n").encode())
    proc.stdin.flush()


def until(proc, kind):
    seen = []
    while select.select([proc.stdout], [], [], 8)[0]:
        line = proc.stdout.readline()
        assert line, (proc.poll(), proc.stderr.read(900))
        row = json.loads(line)
        seen.append(row)
        if row["type"] == kind:
            return row, seen
    raise AssertionError((kind, seen))


def run(home):
    exe = home / "agy"
    exe.write_text(AGENT)
    exe.chmod(0o700)
    owner = str(uuid.uuid4())
    group = str(uuid.uuid4())
    log = home / "test-log"
    live = []
    lifetime, hold = os.pipe()

    def open_chat(label, thread=None):
        tool = home / label / "panetide"
        tool.parent.mkdir()
        tool.write_text(
            '#!/usr/bin/env python3\nimport os\nprint(os.environ["PANETIDE_CONTEXT"])\n'
        )
        tool.chmod(0o700)
        tool.with_name("pt").symlink_to(tool.name)
        chat = str(uuid.uuid4())
        context = label + "/" + chat
        args = dict(
            cwd=str(home),
            id=chat,
            agent="antigravity",
            executable=str(exe),
            owner=owner,
            pool=group,
            thread=thread,
        )
        p = subprocess.Popen(
            [sys.executable, "-I", "-u", "-c", BUNDLE, "panetide-station"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=dict(
                os.environ,
                HOME=str(home),
                PANETIDE_ACP_LIFETIME=str(lifetime),
                PANETIDE_CLI=str(tool),
                PANETIDE_CONTEXT=context,
                PANETIDE_BOOT=json.dumps(args),
            ),
            bufsize=0,
            pass_fds=(lifetime,),
        )
        live.append(p)
        return p, context

    try:
        a, first = open_chat("a")
        b, second = open_chat("b")
        sa = until(a, "ready")[0]["thread"]
        sb = until(b, "ready")[0]["thread"]
        assert sa != sb
        for proc in (a, b):
            until(proc, "loaded")
            assert until(proc, "quota")[0]["meters"] == [
                dict(period="week", remaining=73)
            ]
            send(proc, op="send", text="check", requestId="same")
        assert len(log.read_text().splitlines()) == 1
        socket_path = Path(log.read_text().split()[-1])
        assert socket_path.is_socket()
        for proc, sid in [(a, sa), (b, sb)]:
            assert until(proc, "approval")[0]["id"] == "approval-" + sid
        for proc, sid, allow, want in [(b, sb, False, "denied"), (a, sa, True, first)]:
            send(
                proc,
                op="decide",
                id="approval-" + sid,
                index=0 if allow else 1,
                allow=allow,
            )
            _, events = until(proc, "done")
            assert any(row.get("text") == want for row in events), events
        a.stdin.close()
        assert a.wait(timeout=4) == 0
        (home / "a/panetide").unlink()
        uploads = home / "b" / "attachments" / uuid.uuid4().hex
        uploads.mkdir(parents=True)
        files = []
        for size in (125000, 142001):
            path = uploads / (str(size) + ".png")
            path.write_bytes(b"\x89PNG\r\n\x1a\n" + os.urandom(size))
            files.append(dict(image=True, path=str(path)))
        for name, body in (("voice.mp3", b"voice"), ("doc.pdf", b"%PDF-example")):
            path = uploads / name
            path.write_bytes(body)
            files.append(dict(image=False, path=str(path)))
        send(b, op="send", text="picture check", files=files, requestId="b")
        until(b, "approval")
        send(b, op="decide", id="approval-" + sb, index=0, allow=True)
        _, events = until(b, "done")
        assert any(row.get("text") == second for row in events)
        b.stdin.close()
        assert b.wait(timeout=5) == 0
        time.sleep(0.7)
        assert socket_path.exists()
        again, _ = open_chat("c", sa)
        until(again, "loaded")
        again.stdin.close()
        assert again.wait(timeout=5) == 0
        os.close(hold)
        hold = None
        end = time.monotonic() + 5
        while socket_path.exists() and time.monotonic() < end:
            time.sleep(0.05)
        assert not socket_path.parent.exists()
        lines = log.read_text().splitlines()
        assert len({line.split()[0] for line in lines}) == 1
        assert sum(line.endswith("images " + sb) for line in lines) == 1
        assert sum("closed " in line for line in lines) == 3 and lines[-1].endswith(
            "exit"
        )
        print(
            "PASS one ACP process, two concurrent sessions, isolated approvals, pt route, streamed images and release"
        )
    finally:
        os.close(lifetime)
        if hold is not None:
            os.close(hold)
        for p in live:
            if p.poll() is None:
                p.stdin.close()
                p.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pt-qa036-") as root:
        run(Path(root))
