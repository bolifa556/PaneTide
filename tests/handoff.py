"""Two SSH runtime processes, isolated HOME. The ACP endpoint is a local fixture."""

import base64
import json
import os
import select
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from structured_session import make_runtime


def exercise(root, temp, work, exe=None, bundle=None):
    script = make_runtime(root, temp)
    chat = str(uuid.uuid4())
    common = dict(
        id=chat,
        structured=True,
        cwd=str(work),
        fresh=True,
        stop=False,
        takeover=False,
        canClaim=True,
    )
    env = dict(os.environ, HOME=str(temp))
    if exe:
        common["codex"] = exe
    else:
        (temp / ".panetide/runtime").mkdir(parents=True)
        agent = temp / "agent"
        agent.write_text("""#!/usr/bin/env python3
import sys,json,time,pathlib
for line in sys.stdin:
    request=json.loads(line)
    method=request['method']
    if method=='initialize':
        data={'protocolVersion':1,'agentCapabilities':{'loadSession':True}}
    elif method=='session/new':
        data={'sessionId':'fixture'}
    elif method=='session/load':
        assert request['params']['sessionId']=='fixture'
        data={}
    elif method=='session/prompt':
        for _ in range(400):
            if pathlib.Path('done').exists():break
            time.sleep(.025)
        data={'stopReason':'end_turn'}
    else: raise ValueError(method)
    print(json.dumps(dict(jsonrpc='2.0',id=request['id'],result=data)),flush=True)
""")
        agent.chmod(0o700)
        common.update(agent="qoder", executable=str(agent))

    def start():
        args = dict(common, owner=str(uuid.uuid4()))
        return subprocess.Popen(
            [
                sys.executable,
                script,
                base64.b64encode(json.dumps(args).encode()),
                base64.b64encode(bundle.read_bytes()) if bundle else "",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
            env=env,
        )

    def wait(p, kind, timeout=12):
        end = time.monotonic() + timeout
        while (
            time.monotonic() < end
            and select.select([p.stdout], [], [], max(0, end - time.monotonic()))[0]
        ):
            line = p.stdout.readline()
            assert line, (kind, p.poll())
            data = json.loads(line)
            if data["type"] == kind:
                return data
        raise AssertionError(kind)

    def stop(p):
        if p.stdin and not p.stdin.closed:
            p.stdin.close()
        try:
            p.wait(4)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
        p.stdout.close()

    a = start()
    b = None
    try:
        thread = wait(a, "ready")["thread"] if exe else None
        wait(a, "loaded")
        if not exe:
            a.stdin.write(b'{"op":"send","text":"hold","requestId":"1"}\n')
            wait(a, "working")
        b = start()
        state = wait(b, "lease")["state"]
        if not exe:
            assert state == "busy", state
            b.stdin.write(b'{"op":"claim"}\n')
            assert wait(b, "lease")["state"] == "busy"
            assert a.poll() is None
            (work / "done").touch()
            wait(a, "done")
            state = wait(b, "lease")["state"]
        assert state == "idle", state
        b.stdin.write(b'{"op":"claim"}\n')
        wait(a, "transferred")
        if exe:
            assert wait(b, "ready")["thread"] == thread
        wait(b, "loaded")
        # Rejection before the provider call must not consume the import.
        rejected = dict(
            op="send",
            requestId=str(uuid.uuid4()),
            text="",
            continuation=dict(
                token="retry:1", items=[dict(role="user", text="never sent")]
            ),
        )
        b.stdin.write(json.dumps(rejected).encode() + b"\n")
        assert wait(b, "contextReceipt")["received"] is False
        if exe:
            # Inject only completed public messages. They must enter the
            # model request once, without being surfaced as new turns.
            packet = dict(
                op="send",
                requestId=str(uuid.uuid4()),
                text="after transfer",
                continuation=dict(
                    token="test:1",
                    items=[
                        dict(role="user", text="one imported prompt"),
                        dict(role="assistant", text="one imported reply"),
                    ],
                ),
            )
            b.stdin.write(json.dumps(packet).encode() + b"\n")
            assert wait(b, "contextReceipt")["received"]
            wait(b, "done")
        assert a.wait(4) == 0
    finally:
        if b:
            stop(b)
        stop(a)
    assert not list((temp / ".panetide/locks").glob("handoff-*"))
    assert not list((temp / ".panetide/locks").glob("live-*"))
    print(
        "Verified idle handoff with the same native session:",
        "Codex" if exe else "ACP fixture",
    )


def model_recovery(root, temp):
    """A broken catalog survives session/resume in one process, not the next."""
    script = make_runtime(root, temp)
    call_log = temp / "attempts"
    agent = temp / "catalog"
    agent.write_text("""#!/usr/bin/env python3
import sys,json,pathlib,os
log=pathlib.Path('attempts')
failed=not log.exists() or log.read_text().count("initialize")<2
for line in sys.stdin:
    msg=json.loads(line)
    op=msg['method']
    with log.open('a') as out:
        print(os.getpid(),op,msg['params'].get('sessionId','-'),file=out,flush=True)
    if op=='initialize':
        data=dict(protocolVersion=1,agentCapabilities=dict(loadSession=True,sessionCapabilities=dict(resume={})))
    elif op in ['session/new','session/resume']:
        data=dict(sessionId='same-opaque-id',modes=dict(currentModeId='ask',availableModes=[dict(id='ask',name='Ask')]))
        if not failed:
            data['models']=dict(currentModelId='one',availableModels=[dict(modelId='one',name='One')])
    elif op=='session/prompt':
        assert not failed
        assert msg['params']['prompt'][0]['text'].count('retain-initial-context')==1
        data=dict(stopReason='end_turn')
    else:raise AssertionError(op)
    print(json.dumps(dict(jsonrpc='2.0',id=msg['id'],result=data)),flush=True)
""")
    agent.chmod(0o700)
    chat = str(uuid.uuid4())
    params = dict(
        id=chat,
        agent="antigravity",
        executable=str(agent),
        structured=True,
        fresh=True,
        stop=False,
        takeover=False,
        context="retain-initial-context",
        canClaim=True,
        cwd=str(temp),
        owner=str(uuid.uuid4()),
    )
    proc = subprocess.Popen(
        [sys.executable, script, base64.b64encode(json.dumps(params).encode())],
        env=dict(os.environ, HOME=str(temp)),
        cwd=temp,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        bufsize=0,
    )

    def wait(event):
        while select.select([proc.stdout], [], [], 10)[0]:
            line = proc.stdout.readline()
            assert line, event
            packet = json.loads(line)
            if packet["type"] == event:
                return packet
        raise TimeoutError(event)

    try:
        wait("modelsPending")
        wait("loaded")
        proc.stdin.write(b'{"op":"send","text":"once","requestId":"test"}\n')
        assert wait("done")["status"] == "completed"
    finally:
        proc.stdin.close()
        proc.wait(6)
        proc.stdout.close()
    log = [v.split() for v in call_log.read_text().splitlines()]
    assert [op for _, op, _ in log] == [
        "initialize",
        "session/new",
        "session/resume",
        "initialize",
        "session/resume",
        "initialize",
        "session/resume",
        "session/prompt",
    ], log
    assert len({pid for pid, _, _ in log}) == 3
    assert {sid for _, _, sid in log} == {"-", "same-opaque-id"}
    print(
        "Verified mode-only recovery: three ACP processes, one native session, one actual prompt."
    )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir="/tmp") as temp:
        root = Path(__file__).resolve().parents[1]
        exercise(root, Path(temp), Path(temp))
        model_recovery(root, Path(temp))
