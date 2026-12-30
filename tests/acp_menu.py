"""Cold capability discovery must never send a prompt or retain probe history."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

src = Path(__file__).resolve().parents[1] / "src-tauri/src"
script = (
    "PT_AGENTS="
    + (src / "agent-registry.json").read_text()
    + "\n"
    + (src / "acp.py").read_text()
    + "\n"
    + (src / "acp_menu.py").read_text()
)
with tempfile.TemporaryDirectory() as tmp:
    exe = Path(tmp) / "agent"
    log = Path(tmp) / "calls"
    exe.write_text("""#!/usr/bin/env python3
import sys,json,os
def menu(model):
    return [dict(id='modelPicker',category='model',currentValue=model,type='select',options=[{'value':v} for v in ('auto','a','b')])]
for line in sys.stdin:
    msg=json.loads(line)
    op=msg['method']
    with open(os.environ['TRACES'],'a') as f:print(op,file=f)
    assert op!='session/prompt'
    data={}
    if op=='initialize':
        data=dict(protocolVersion=1,agentCapabilities=dict(promptCapabilities={'image':True},sessionCapabilities={os.environ['CAP']:{}}))
    elif op in ('session/new','session/options'):
        data=dict(sessionId='scratch',configOptions=[dict(id='mode',category='mode',currentValue='default',type='select',options=[{'value':v} for v in ('default','auto','yolo')])],modes=dict(currentModeId='default',availableModes=[dict(id=v) for v in ('default','auto','yolo')]))
        if os.environ.get('VARIANTS'): data['configOptions']+=menu('auto')
    elif op=='session/set_config_option':
        assert msg['params']['configId']=='modelPicker'
        model=msg['params']['value']
        options=menu(model)
        if model!='auto':
            opts=['high','low'] if model=='a' else ['max','medium']
            options.append(dict(id='reasoningEffort',category='thought_level',type='select',currentValue=opts[0],options=[{'value':v} for v in opts]))
        if model=='b':
            print(json.dumps(dict(method='session/update',params={'sessionId':'scratch','update':dict(sessionUpdate='config_option_update',configOptions=options)})))
        else:data['configOptions']=options
    elif op=='session/delete': assert msg['params']=={'sessionId':'scratch'}
    else: raise AssertionError(op)
    print(json.dumps(dict(id=msg['id'],result=data)),flush=True)
""")
    exe.chmod(0o700)

    def run(cap, variants=False):
        args = [sys.executable, "-I", "-", str(exe), "qoder", tmp + "/cache"]
        env = {**os.environ, "HOME": tmp, "CAP": cap, "TRACES": str(log)}
        if variants:
            env["VARIANTS"] = "1"
        return json.loads(subprocess.check_output(args, env=env, input=script.encode()))

    for cap, expected in [
        ("delete", ["initialize", "session/new", "session/delete"]),
        ("options", ["initialize", "session/options"]),
    ]:
        exe.touch()
        log.write_text("")
        data = run(cap)
        assert data == run(cap)
        assert log.read_text().splitlines() == expected
        assert data["caps"]["images"]
        (f,) = data["controls"]["fields"]
        assert (
            f["field"] == "permission"
            and f["choices"][-1]["danger"]
            and "value" not in f
        )
        assert len(list((Path(tmp) / "cache").iterdir())) == 1
    print(
        "ACP menu discovery, identity-safe cache, cleanup and permission fields passed"
    )
    exe.touch()
    log.write_text("")
    data = run("delete", True)
    assert data == run("delete", True)
    assert log.read_text().splitlines() == [
        "initialize",
        "session/new",
        *["session/set_config_option"] * 3,
        "session/delete",
    ]
    controls = data["controls"]
    assert controls["fields"][1]["value"] == "auto"
    assert [r["model"] for r in controls["perModel"]] == ["a", "b"]
    assert [
        [c["value"] for c in v["fields"][0]["choices"]] for v in controls["perModel"]
    ] == [["high", "low"], ["max", "medium"]]
    print(
        "PASS per-model effort discovery from response and update, one cleanup, no prompt"
    )
