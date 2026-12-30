"""Real Codex file-only logout when supplied, plus isolated vendor command checks.

No code runs against the operator's account, login keychain or personal history.
"""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def exercise(program, kind, home):
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "CODEX_HOME": str(home / ".codex"),
        "TMPDIR": str(home / "tmp"),
        "LANG": "en_US.UTF-8",
    }
    (home / "tmp").mkdir()
    root = home / ".codex"
    root.mkdir()
    (root / "config.toml").write_text('cli_auth_credentials_store = "file"\n')
    # Local-only fake API key. Logout of file auth performs no OAuth request.
    (root / "auth.json").write_text(
        json.dumps({"OPENAI_API_KEY": "sk-local-fixture-only"})
    )
    marker = root / "sessions"
    marker.mkdir()
    (marker / "retained").write_text("native")
    if not program:
        program = home / kind
        program.write_text(
            """#!/usr/bin/env python3
from pathlib import Path
import sys,json
kind=Path(sys.argv[0]).name
args=sys.argv[1:]
auth=Path.home()/'.codex/auth.json'
if args==(['auth','logout'] if kind=='claude' else ['logout']):
    if (Path.home()/'fail').exists():
        print('must not expose CLI output')
        sys.exit(2)
    auth.unlink()
elif args=={'codex':['login','status'],'claude':['auth','status'],'antigravity':['login','--status']}[kind]:
    if kind=='claude': print(json.dumps({'loggedIn':auth.exists()}))
    elif not auth.exists(): print('Not logged in')
    sys.exit(0 if auth.exists() else 1)
else: sys.exit(3)
"""
        )
        program.chmod(0o700)
        (home / "fail").touch()
    request = {"kind": kind, "path": str(program), "paths": [str(program)]}
    cache = home / ".panetide/cache"
    cache.mkdir(parents=True)
    quota = cache / (
        "quota-"
        + hashlib.sha256((str(program) + "\0" + str(root)).encode()).hexdigest()
        + ".json"
    )
    unrelated = cache / "quota-other.json"
    for f in [quota, unrelated]:
        f.write_text("fixture")
    script = Path("src-tauri/src/agent_account.py").resolve()

    def call(action, fail=False):
        r = subprocess.run(
            [sys.executable, "-I", script],
            check=False,
            input=json.dumps(dict(request, action=action)),
            capture_output=True,
            text=True,
            env=env,
            cwd=home,
            timeout=60,
        )
        assert "sk-local" not in r.stdout + r.stderr
        if fail:
            assert r.returncode and "must not expose" not in r.stdout + r.stderr
        else:
            assert r.returncode == 0, r.stderr
            return json.loads(r.stdout)

    assert call("status") == {"active": True}
    if (home / "fail").exists():
        call("logout", True)
        assert call("status") == {"active": True} and quota.exists()
        (home / "fail").unlink()
    assert call("logout") == {"active": False}
    assert call("status") == {"active": False}
    assert not (root / "auth.json").exists()
    assert unrelated.is_file() and (marker / "retained").read_text() == "native"
    assert quota.exists() == (kind != "codex")


for name in ["codex", "claude", "antigravity"]:
    with tempfile.TemporaryDirectory() as tmp:
        exercise(None, name, Path(tmp).resolve())
print("Isolated vendor command contract, failure redaction and scoped invalidation OK")
if os.environ.get("PANETIDE_TEST_CODEX"):
    with tempfile.TemporaryDirectory() as tmp:
        exercise(
            Path(os.environ["PANETIDE_TEST_CODEX"]).resolve(),
            "codex",
            Path(tmp).resolve(),
        )
    print(
        "Official Codex file auth: signed in -> logout -> signed out. Native sessions preserved."
    )
