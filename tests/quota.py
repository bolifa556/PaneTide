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
            },
            {"name": "Example", "email": "test@example.com"},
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
