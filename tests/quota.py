import json
import os
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

with tempfile.TemporaryDirectory() as home:
    d = Path(home)
    exe = d / "codex"
    exe.write_text("""#!/usr/bin/env python3
import json,sys
open("count","a").write("x")
for row in sys.stdin:
    q=json.loads(row)
    if "id" not in q:continue
    data={"account":{"type":"chatgpt","email":"test@example.com","secret":"never"},"rateLimits":{"secondary":{"windowDurationMins":10080,"usedPercent":24}}}
    print(json.dumps({"id":q["id"],"result":data}),flush=True)
""")
    exe.chmod(0o700)

    def read(program):
        out = subprocess.check_output(
            [sys.executable, "-I", "src-tauri/src/quota.py", program],
            env=dict(os.environ, HOME=home),
        )
        record = json.loads(out)
        assert 0 <= record.pop("ageMs", 0) < 300000
        assert record == dict(
            email="test@example.com",
            remaining=76,
            meters=[{"period": "week", "remaining": 76}],
        )

    other = d / "other-codex"
    other.symlink_to(exe)
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(read, [exe, other] * 3))
    read(exe)
    assert (d / "count").read_text() == "x"
    # A partial cache must not block the display until the next five-minute window.
    cache = next((d / ".panetide/cache").glob("quota-*.json"))
    cache.write_text("{")
    read(exe)
    assert (d / "count").read_text() == "xx"
print("quota: redaction, weekly selection and cache OK")

with tempfile.TemporaryDirectory() as folder:
    d = Path(folder)
    for kind, status, expected in (
        (
            "qoder",
            {
                "logged_in": True,
                "username": "Example",
                "email": "test@example.com",
                "balance": 500,
                "credits": {
                    "user_quota": {"total": 1000, "used": 182},
                    "add_on_quota": {"total": 0, "remaining": 0},
                },
            },
            {
                "name": "Example",
                "email": "test@example.com",
                "meters": [
                    {
                        "period": "plan",
                        "group": "个人套餐",
                        "remaining": 82,
                        "credits": 818,
                        "total": 1000,
                    }
                ],
            },
        ),
        (
            "claude",
            {"loggedIn": True, "email": "c@example.com", "usage": 100},
            {"email": "c@example.com"},
        ),
        (
            "antigravity",
            {
                "groups": [
                    {
                        "name": "Studio",
                        "buckets": [
                            {"window": "5h", "remaining_fraction": 0.81},
                            {"window": "weekly", "remaining_fraction": 0.23},
                            {"window": "monthly", "remaining_fraction": 0.5},
                            {"window": "balance", "remaining_fraction": 0.99},
                            {"window": "weekly", "remaining_fraction": -1},
                        ],
                    }
                ]
            },
            {
                "email": "tester+qa@example.org",
                "remaining": 23,
                "meters": [
                    {"period": "5h", "remaining": 81, "group": "Studio"},
                    {"period": "week", "remaining": 23, "group": "Studio"},
                    {"period": "month", "remaining": 50, "group": "Studio"},
                ],
            },
        ),
    ):
        status["api_key"] = "not-for-ui"
        file = d / kind
        file.write_text(
            "#!/bin/sh\n"
            + (
                'if [ "$1" = login ]; then echo "Signed in as tester+qa@example.org (not-for-ui)"; exit 0; fi\n'
                if kind == "antigravity"
                else ""
            )
            + "printf '%s\\n' '"
            + json.dumps(status)
            + "'\n"
        )
        file.chmod(0o700)
        out = subprocess.check_output(
            [sys.executable, "-I", "src-tauri/src/quota.py", file, "", kind],
            env={**os.environ, "HOME": folder},
        )
        assert json.loads(out) == expected, (kind, out)
    assert not any(
        b"not-for-ui" in file.read_bytes() for file in (d / ".panetide/cache").glob("*")
    )
print(
    "Account-only providers, distinct intervals, no credit balances or raw vendor responses"
)

# Run the embedded SSH scripts with a mounted gateway fixture. No live account,
# supplier request, server or system registration is needed.
if os.name != "nt":
    import fcntl
    import time

    scripts = Path("src-tauri/src")
    common = (scripts / "quota_cache.py").read_text()
    registry = (scripts / "agent-registry.json").read_text()
    with tempfile.TemporaryDirectory() as home:
        d = Path(home)
        gateway = d / "gateway.py"
        gateway.write_text("""#!/bin/sh
case "$1" in
    panetide-quota) echo x >> "$HOME/requests"; cat "$HOME/reply";;
    --version) echo 'agy 1.0.0';;
    *) exit 1;;
esac
""")
        gateway.chmod(0o700)
        agy = d / "agy"
        agy.symlink_to(gateway)
        (d / "provider.json").write_text("{}")
        env = dict(os.environ, HOME=home)
        now = int(time.time())
        key = "antigravity:" + str(agy)
        name = "test@example.org"
        week = dict(period="week", remaining=73, resetsAt=now + 60000, group="Studio")
        sample = dict(
            ageMs=120000,
            email=name,
            token="never-forward",
            meters=[week, dict(period="5h", remaining=18, resetsAt=now - 5)],
        )
        (d / "reply").write_text(json.dumps(sample))

        def refresh():
            command = common + "\n" + (scripts / "quota.py").read_text()
            return json.loads(
                subprocess.check_output(
                    [sys.executable, "-I", "-c", command, agy, "", "antigravity"],
                    env=env,
                    timeout=5,
                )
            )

        def login(script, request, registered=True):
            pub = [{"kind": "antigravity", "path": str(agy)}] if registered else []
            command = "\n".join(
                [
                    "PT_AGENTS = " + registry,
                    common,
                    "def publications(registry): return " + repr(pub),
                    (scripts / script).read_text(),
                ]
            )
            out = subprocess.check_output(
                [sys.executable, "-I", "-c", command],
                input=json.dumps(request).encode(),
                env=env,
                timeout=5,
            )
            assert b"never-forward" not in out
            return json.loads(out)

        request = dict(root="auto", kind="antigravity", path=str(agy))
        assert login("probe.py", request)["quotaSnapshot"] == {}
        assert not (d / "requests").exists()
        assert refresh()["meters"] == [week]
        assert 120000 <= refresh()["ageMs"] < 130000
        assert (d / "requests").read_text() == "x\n"
        sample_file = next((d / ".panetide/cache").glob("quota-*.json"))
        assert b"never-forward" not in sample_file.read_bytes()
        os.utime(sample_file, (now - 2100, now - 2100))
        with sample_file.open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            value = login("probe.py", request)["quotaSnapshot"][key]
            assert value["ageMs"] >= 2100000 and value["meters"] == [week]
            assert not login("probe.py", request, False)["quotaSnapshot"]
            host = login(
                "profile_io.py", dict(account="dev", discover=True, launcher=str(agy))
            )
            assert host["hostQuotas"][key]["meters"] == [week]
            assert host["profile"] is None
        assert (d / "requests").read_text() == "x\n"
        (d / "reply").write_text(json.dumps(dict(email=name)))
        assert refresh() == dict(email=name)
        assert login("probe.py", request)["quotaSnapshot"][key]["meters"] == [week]
        (d / "reply").write_text(json.dumps(dict(email="changed@example.org")))
        assert refresh()["email"] == "changed@example.org"
        assert not login("probe.py", request)["quotaSnapshot"]
        sample_file.unlink()
        sample_file.symlink_to(d / "reply")
        assert not login("probe.py", request)["quotaSnapshot"]
    print(
        "SSH snapshots: lock-free, reset-aware, shared gateway TTL, redaction and account switch OK"
    )

with tempfile.TemporaryDirectory() as home:
    cli = Path(home) / "qoderclicn"
    cli.write_text("""#!/usr/bin/env python3
import os, sys, json
if sys.argv[1]=='status':
    print(json.dumps(dict(logged_in=True,email='test@example.org')))
    sys.exit()
assert sys.argv[1:] == ['--sdk'] and os.getenv('QODER_AGENT_SDK_DAEMON') == '1'
for line in sys.stdin:
    frame=json.loads(line)
    req=frame['request']
    if req['type']=='daemon.initialize':
        assert req['auth']=={'type':'qodercli'}
        data={'capabilities':['daemon_queries_v1']}
    else:
        assert req['type']=='daemon.get_usage_info'
        data=dict(usage=dict(userQuota=dict(used=3000,total=3000),
                  addOnQuota=dict(remaining=2,total=10),
                  orgResourcePackage=dict(remaining=1305,cap=10000),
                  expiresAt=1799596800000,token='not-for-ui'))
    print(json.dumps(dict(type='control_response',response=dict(
          subtype='success',request_id=frame['request_id'],response=data))),flush=True)
""")
    cli.chmod(0o700)
    data = subprocess.check_output(
        [sys.executable, "-I", "src-tauri/src/quota.py", cli, "", "qoder"],
        env=dict(os.environ, HOME=home),
    )
    assert b"not-for-ui" not in data and b"resetsAt" not in data
    assert [m["remaining"] for m in json.loads(data)["meters"]] == [0, 20, 13]
    print("CN account-only SDK handshake, used-up plan, add-on and organization OK")
