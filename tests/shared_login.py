"""Smoke probe for a disposable Linux identity with its own RuntimeDirectory.

Runs as a non-privileged user. Uses a single ephemeral thread, a generated
marker in this user's empty RuntimeDirectory and a single read-only turn.
It does not look up history or account data. The caller starts separate isolated processes for each user.
"""

import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

home = Path(os.environ["RUNTIME_DIRECTORY"])
if os.geteuid() == 0 or home != Path.home() or home.stat().st_uid != os.geteuid():
    sys.exit("Disposable unprivileged HOME required")
if home.stat().st_mode & 0o077 or any(home.iterdir()):
    sys.exit("Requires an empty private directory")
os.umask(0o077)
os.chdir(home)
program = Path(sys.argv[1])
service = json.loads((program.parent / "provider.json").read_text())
if sys.argv[2:] == ["denied"]:
    with socket.socket(socket.AF_UNIX) as client:
        try:
            client.connect(service["socket"])
        except PermissionError:
            print("PASS unauthorized dynamic login denied")
            sys.exit()
        sys.exit("Unexpected access")

assert os.access(service["socket"], os.W_OK)
marker = secrets.token_hex(10)
(home / "marker").write_text(marker + "\n")


def timeout(*_):
    raise TimeoutError("Timed out during the disposable identity check")


signal.signal(signal.SIGALRM, timeout)
signal.alarm(180)
control = json.loads(
    subprocess.check_output([program, "app-server", "daemon", "start"], timeout=18)
)
endpoint = Path(control["socketPath"])
assert home in endpoint.parents and endpoint.stat().st_uid == os.geteuid()
assert endpoint.stat().st_mode & 0o077 == 0
p = subprocess.Popen(
    [program, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
)
seq = 0
events = []


def rpc(method, data, notify=False):
    global seq
    req = {"method": method, "params": data}
    if not notify:
        seq += 1
        req["id"] = seq
    print(json.dumps(req), file=p.stdin, flush=True)
    if notify:
        return
    for line in p.stdout:
        msg = json.loads(line)
        if "method" in msg:
            events.append(msg)
            continue
        if msg.get("id") == seq:
            if msg.get("error"):
                raise RuntimeError(
                    method + " failed, code " + str(msg["error"].get("code"))
                )
            return msg.get("result") or {}
    raise EOFError(method)


try:
    rpc(
        "initialize",
        {
            "clientInfo": {"name": "panetide-qa", "version": "1"},
            "capabilities": {"experimentalApi": True},
        },
    )
    rpc("initialized", {}, True)
    config = control["environment"]
    env = config["environmentId"]
    rpc("environment/add", config)
    rpc("environment/info", {"environmentId": env})
    result = rpc(
        "thread/start",
        {
            "ephemeral": True,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "cwd": str(home),
            "environments": [{"environmentId": env, "cwd": str(home)}],
        },
    )
    thread = result["thread"]
    assert thread["environments"][0]["cwd"] == str(home)
    rpc(
        "turn/start",
        {
            "threadId": thread["id"],
            "environments": [{"environmentId": env, "cwd": str(home)}],
            "input": [
                {
                    "type": "text",
                    "text": "Disposable workspace read-only integration test. Please invoke your native terminal exactly once with the command: id -u && pwd && cat ./marker . Read no other files, use no other tools, make no changes. Respond only OK.",
                }
            ],
        },
    )
    for line in p.stdout:
        event = json.loads(line)
        events.append(event)
        if event.get("method") == "turn/completed":
            assert event["params"]["turn"]["status"] == "completed"
            break
    commands = [
        event["params"]["item"]
        for event in events
        if event.get("method") == "item/completed"
        and event["params"]["item"].get("type") == "commandExecution"
    ]
    assert len(commands) == 1, "expected a single diagnostic command"
    item = commands[0]
    assert item["exitCode"] == 0, "diagnostic command failed"
    lines = (item.get("aggregatedOutput") or "").strip().splitlines()
    assert lines == [str(os.geteuid()), str(home), marker], (
        "execution identity or working directory mismatch"
    )
    # Overlap the two independent logins while probing process ownership.
    time.sleep(1)
    again = json.loads(
        subprocess.check_output([program, "app-server", "daemon", "version"])
    )
    assert control["pid"] == again["pid"]
    print(
        "PASS workspace marker matched, identity",
        os.geteuid(),
        "shared backend for this login",
        flush=True,
    )
finally:
    p.stdin.close()
    try:
        p.wait(3)
    except subprocess.TimeoutExpired:
        p.terminate()
        p.wait()
    os.kill(control["pid"], signal.SIGTERM)
    (home / "marker").unlink(missing_ok=True)
    signal.alarm(0)
