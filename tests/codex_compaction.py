"""Exercise real Codex compaction in a disposable home with a loopback model."""

from codex_loopback import Fixture, loopback, seen
import json, select, shutil, subprocess, time
from pathlib import Path

exe = shutil.which("codex")


def finish(p):
    p.stdin.close()
    if p.poll() is None:
        p.terminate()
    p.wait(10)


def send(p, obj):
    p.stdin.write(json.dumps(obj).encode() + b"\n")


def wait(p, check):
    until = time.monotonic() + 16
    while time.monotonic() < until and select.select([p.stdout], [], [], 12)[0]:
        line = p.stdout.readline()
        if not line:
            break
        e = json.loads(line)
        if check(e):
            return e
    raise TimeoutError("native event missing")


with loopback() as (root, home, socket, env):
    p = subprocess.Popen(
        [exe, "app-server", "--listen", "stdio://"],
        env=env,
        cwd=root,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
    )

    def rpc(method, **params):
        send(p, dict(id=1, method=method, params=params))
        row = wait(p, lambda e: e.get("id") == 1)
        if "error" in row:
            raise AssertionError((method, row["error"].get("code")))
        return row["result"]

    try:
        rpc(
            "initialize",
            clientInfo=dict(name="compact_fixture", version="1"),
            capabilities=dict(experimentalApi=True),
        )
        send(p, dict(method="initialized"))
        result = rpc("thread/start", cwd=str(root), historyMode="paginated")
        tid = result["thread"]["id"]
        Fixture.response_text = "first answer"
        rpc(
            "turn/start",
            threadId=tid,
            input=[dict(type="text", text="original question", text_elements=[])],
        )
        wait(p, lambda e: e.get("method") == "turn/completed")
        Fixture.response_text = "COMPACT-FIXTURE-ONLY"
        rpc("thread/compact/start", threadId=tid)
        end = wait(p, lambda e: e.get("method") == "turn/completed")
        thread = rpc("thread/read", threadId=tid, includeTurns=False)["thread"]
        print(
            "compact status",
            end["params"]["turn"]["status"],
            "has rollout",
            bool(thread.get("path")),
            "requests",
            len(seen),
        )
        page = rpc(
            "thread/turns/list",
            threadId=tid,
            sortDirection="desc",
            limit=20,
            itemsView="full",
        )["data"]
        print("items", [[i["type"] for i in t["items"]] for t in page])
        log = Path(thread["path"])
        data = [json.loads(l) for l in log.open()]
        print(
            "snapshot counts",
            [
                (
                    len(r["payload"].get("message") or ""),
                    len(r["payload"].get("replacement_history") or []),
                )
                for r in data
                if r["type"] == "compacted"
            ],
        )
        payload = json.dumps(dict(thread=dict(id=tid, path=str(log)), page=page))
        js = """const ctx=require('./src-tauri/src/codex-history.cjs')
const {thread,page}=JSON.parse(require('fs').readFileSync(0,'utf8'))
ctx.checkpointReader(thread.id,()=>thread)(page).then(()=>{
 const captured=page.flatMap(t=>t.items).filter(i=>i.portable)
 console.log('attached',captured.length)
 if(captured.length!==1||!captured[0].portable.output.includes('COMPACT-FIXTURE-ONLY'))process.exitCode=1
})"""
        subprocess.run(
            [shutil.which("node"), "-e", js],
            input=payload.encode(),
            env=env,
            check=True,
            cwd=Path(__file__).resolve().parents[1],
        )
    finally:
        finish(p)
