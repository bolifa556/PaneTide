"""Delete only a verified ACP record. No vendor account or live history."""

import json
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src-tauri/src"
adapter = (
    "PT_AGENTS="
    + (SRC / "agent-registry.json").read_text()
    + "\n"
    + (SRC / "acp.py").read_text()
)
with tempfile.TemporaryDirectory() as root:
    home = Path(root)
    agent = home / "agent"
    agent.write_text(r"""#!/usr/bin/env python3
import sys,os,json
mode=os.environ.get("QA_VARIANT")
def record(s):
    with open('actions','a') as f: f.write(s+'\n')
if sys.argv[1:3]==['conversations','clean']:
    assert len(sys.argv)==5
    op,sid=sys.argv[-2:]
    record(op+' '+sid)
    if op=="--dry-run":
        print('Matched 1 conversation(s)')
        print('  ',sid if mode!='wrong' else '10000000-0000-0000-0000-000000000000','  size')
    else:
        assert op=='--yes'
        print("Deleted 1 conversation(s)")
else:
    for line in sys.stdin:
        msg=json.loads(line)
        method=msg['method']
        if method=='initialize':
            result=dict(protocolVersion=1,agentCapabilities=dict(sessionCapabilities={} if mode=='unsupported' else dict(delete={})))
        else:
            assert method=="session/delete"
            record(method+' '+msg['params']['sessionId'])
            if mode=="error":
                print(json.dumps(dict(id=msg['id'],error=dict(code=-32602,message='private details'))),flush=True)
                continue
            result={}
        print(json.dumps(dict(id=msg['id'],result=result)),flush=True)
""")
    agent.chmod(0o700)
    record = home / "actions"
    sid = str(uuid.uuid4())

    def run(kind, variant="", identifier=sid, check=False):
        record.write_text("")
        req = dict(
            checkRemoval=check,
            agent=kind,
            cwd=root,
            executable=str(agent),
            thread=identifier,
            id=str(uuid.uuid4()),
        )
        result = subprocess.run(
            [sys.executable, "-I", "-c", adapter, "panetide-erase"],
            cwd=root,
            input=json.dumps(req),
            env=dict(os.environ, HOME=root, QA_VARIANT=variant),
            capture_output=True,
            text=True,
            timeout=5,
        )
        assert "private details" not in result.stderr
        if variant == "unsupported":
            assert "PT_DELETE_UNSUPPORTED" in result.stderr, result.stderr
        assert (
            result.returncode == 0
            and result.stdout.strip() == ("ready" if check else "deleted")
        ) == (not variant), result.stderr
        return record.read_text().splitlines()

    assert run("antigravity", check=True) == ["--dry-run " + sid]
    assert run("qoder", check=True) == []
    assert not run("qoder", "unsupported", check=True)
    assert run("antigravity") == ["--dry-run " + sid, "--yes " + sid]
    assert run("antigravity", "wrong") == ["--dry-run " + sid]
    assert not run("antigravity", "invalid", "--older-than")
    assert run("qoder") == ["session/delete " + sid]
    assert run("qoder", "error") == ["session/delete " + sid]
    assert not run("dsh", "unsupported")
    assert not run("opencode", "unsupported", "ses_123456789")
    assert run("opencode", identifier="ses_123456789") == [
        "session/delete ses_123456789"
    ]
    print(
        "PASS native delete, confirmation mismatch, denied RPC and unsupported versions"
    )
