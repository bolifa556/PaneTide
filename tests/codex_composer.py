"""Opt-in real Codex App Server. Isolated data, no credentials, loopback only."""

import json
import pathlib
import select
import shutil
import subprocess
import time

from codex_loopback import loopback, seen

root = pathlib.Path(__file__).resolve().parents[1]
exe = shutil.which("codex")
node = shutil.which("node")
assert exe and node
with loopback() as (work, home, sock, env):
    skill = home / "skills" / "probe"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "---\nname: probe\ndescription: private test skill\n---\nTest only."
    )
    with subprocess.Popen(
        [exe, "app-server", "--listen", "unix://" + str(sock)],
        env=env,
        cwd=work,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as server:
        try:
            for _ in range(150):
                if sock.exists():
                    break
                time.sleep(0.04)
            assert sock.exists()
            with subprocess.Popen(
                [node, root / "src-tauri/src/session.cjs"],
                env=env,
                cwd=work,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                bufsize=0,
            ) as proc:

                def receive(kind, **cmd):
                    proc.stdin.write(json.dumps(cmd).encode() + b"\n")
                    while select.select([proc.stdout], [], [], 8)[0]:
                        msg = json.loads(proc.stdout.readline())
                        assert "error" not in msg and msg.get("type") != "notice", msg
                        if msg["type"] == kind and (
                            kind != "permission" or msg.get("confirmed")
                        ):
                            return msg
                    raise AssertionError((kind, cmd))

                try:
                    loaded = receive(
                        "loaded", structured=True, socket=str(sock), cwd=str(work)
                    )
                    cfg = loaded["config"]
                    assert {m["value"] for m in cfg["modes"]} >= {"plan", "default"}, (
                        cfg
                    )
                    assert "auto" in cfg["profiles"] and cfg["access"] == "workspace", (
                        cfg
                    )
                    for access, mode, action in [
                        ("auto", "default", "permission"),
                        ("auto", "plan", "configure"),
                        ("workspace", "plan", "permission"),
                        ("workspace", "default", "configure"),
                        ("full", "default", "permission"),
                        ("read", "default", "permission"),
                        ("workspace", "default", "permission"),
                    ]:
                        cmd = (
                            dict(access=access)
                            if action == "permission"
                            else dict(field="mode", value=mode)
                        )
                        result = receive("permission", op=action, **cmd)
                        assert (result["access"], result["mode"]) == (access, mode), (
                            result
                        )
                        if access == "full":
                            assert "read" in result["profiles"], result
                        print("PASS", access, mode)
                    commands = receive("commands", op="skills")
                    assert "probe" in commands["commands"], commands
                    print("PASS enabled local skill")
                    done = receive(
                        "done",
                        op="send",
                        requestId="probe",
                        text="Check fixture",
                        mode="plan",
                        access="workspace",
                        skills=[dict(name="probe")],
                    )
                    assert done["status"] == "completed", done
                    assert seen and b"Test only." in seen[-1], [
                        (len(b), b"probe" in b) for b in seen
                    ]
                    print("PASS native typed skill reached isolated model endpoint")
                finally:
                    proc.stdin.close()
                    try:
                        proc.wait(3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
        finally:
            server.terminate()
            try:
                server.wait(4)
            except subprocess.TimeoutExpired:
                server.kill()
