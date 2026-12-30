"""Real Codex thread/sample over a private socket, with a loopback Responses server."""

import subprocess
from pathlib import Path
import time
import json
import shutil
import select
from codex_loopback import Fixture, loopback, seen

root = Path(__file__).resolve().parents[1]
exe = shutil.which("codex")
node = shutil.which("node")
assert exe and node
with (
    loopback() as (base, home, sock, env),
    subprocess.Popen(
        [exe, "app-server", "--listen", "unix://" + str(sock)],
        env=env,
        cwd=base,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as server,
):
    try:
        for _ in range(100):
            if sock.exists():
                break
            time.sleep(0.06)
        with subprocess.Popen(
            [node, root / "src-tauri/src/session.cjs"],
            env=env,
            cwd=base,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        ) as client:

            def send(**msg):
                client.stdin.write(json.dumps(msg).encode() + b"\n")

            def get(kind):
                while select.select([client.stdout], [], [], 14)[0]:
                    data = client.stdout.readline()
                    assert data, client.poll()
                    obj = json.loads(data)
                    assert obj.get("type") != "notice", obj
                    if obj.get("type") == kind:
                        return obj
                raise AssertionError(kind)

            try:
                send(structured=True, socket=str(sock), cwd=str(base))
                tid = get("ready")["thread"]
                assert get("loaded")["capabilities"]["prediction"]
                send(op="send", text="fixture", requestId="test")
                done = get("done")
                assert done["status"] == "completed"
                turn = done["turnId"]
                assert len(seen) == 1
                Fixture.response_text = json.dumps({"suggestion": "请运行测试"})
                send(op="predict", turnId="wrong")
                send(op="predict", turnId=turn)
                send(op="predict", turnId=turn)
                reply = get("prediction")
                assert reply["turnId"] == turn and reply["text"] == "请运行测试", reply
                send(op="predict", turnId=turn)
                # Read the actual source to rule out a second turn or a second visible chat.
                out = subprocess.run(
                    [
                        node,
                        "-e",
                        """
const WebSocket=require('ws')
const ws=new WebSocket("ws+unix:"+process.argv[1]+":/")
function call(id,method,params){ws.send(JSON.stringify({id,method,params}))}
ws.on('open',()=>call(1,"initialize",{clientInfo:{name:'test',version:'1'},capabilities:{experimentalApi:true}}))
ws.on('message',(data)=>{
 const {id,result,error}=JSON.parse(data)
 if(error)process.exit(2)
 if(id===1){ws.send(JSON.stringify({method:'initialized'}));call(2,"thread/turns/list",{threadId:process.argv[2]})}
 if(id===2){console.log(JSON.stringify(result.data.map(t=>t.id)));ws.close()}
})
""",
                        sock,
                        tid,
                    ],
                    cwd=root,
                    env=env,
                    capture_output=True,
                    timeout=10,
                    check=True,
                )
                assert json.loads(out.stdout) == [turn] and len(seen) == 2, (
                    out.stdout,
                    len(seen),
                )
                print(
                    "PASS real thread/sample: one suggestion, two Responses calls, one source turn, no duplicate requests"
                )
            finally:
                client.stdin.close()
                client.wait(6)
    finally:
        server.terminate()
        server.wait(6)
