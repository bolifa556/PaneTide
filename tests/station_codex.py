"""Exercise the installed native TUI with temporary state and an unreachable loopback provider."""

import base64
import fcntl
import json
import os
import pathlib
import pty
import re
import select
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
import time
import uuid
from contextlib import contextmanager


@contextmanager
def isolated_home():
    with tempfile.TemporaryDirectory(prefix="pt-qa-station-") as home:
        try:
            yield home
        finally:
            # Only a private daemon exposing a socket below the disposable
            # CODEX_HOME belongs to this fixture. Never stop Desktop's daemon.
            private = {
                "HOME": home,
                "CODEX_HOME": home,
                "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            }
            args = [cli, "app-server", "daemon"]
            version = subprocess.run(
                [*args, "version"],
                cwd=home,
                env=private,
                capture_output=True,
                timeout=12,
            )
            if version.returncode == 0 and version.stdout:
                status = json.loads(version.stdout)
                socket = status.get("socketPath")
                if socket and any(
                    pathlib.Path(home).resolve() in pathlib.Path(path).resolve().parents
                    for path in (socket, status.get("managedCodexPath"))
                    if path
                ):
                    subprocess.run(
                        [*args, "stop"],
                        cwd=home,
                        env=private,
                        capture_output=True,
                        timeout=20,
                        check=True,
                    )


cli = os.environ.get(
    "PANETIDE_CLI_TEST",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
)
with isolated_home() as home:
    root = pathlib.Path(home)
    env = dict(
        PATH="/usr/bin:/bin:/usr/sbin:/sbin",
        HOME=home,
        CODEX_HOME=home,
        TERM="xterm-256color",
        LANG="en_US.UTF-8",
        OPENAI_BASE_URL="http://127.0.0.1:1/v1",
        HTTP_PROXY="http://127.0.0.1:1",
        HTTPS_PROXY="http://127.0.0.1:1",
    )
    (root / "config.toml").write_text(f"""model = "stub"
model_provider = "loopback"
check_for_update_on_startup = false
[model_providers.loopback]
name = "loopback"
base_url = "http://127.0.0.1:1/v1"
wire_api = "responses"
[projects."{root.resolve()}"]
trust_level = "trusted"
""")
    (root / "auth.json").write_text('{"OPENAI_API_KEY":"fixture-only"}')

    def run(thread=None):
        a, b = pty.openpty()
        fcntl.ioctl(b, termios.TIOCSWINSZ, struct.pack("HHHH", 37, 111, 0, 0))
        p = subprocess.Popen(
            [cli, "--no-alt-screen", "-c", 'tui.terminal_title=["thread-id"]']
            + (["resume", thread] if thread else ["sample"]),
            cwd=root,
            stdin=b,
            stdout=b,
            stderr=b,
            env=env,
        )
        os.close(b)
        buf = b""
        prefix = None
        try:
            end = time.monotonic() + 14
            while time.monotonic() < end and p.poll() is None:
                if prefix:
                    for path in root.glob("state_*.sqlite"):
                        with sqlite3.connect(path) as db:
                            if db.execute(
                                "select 1 from threads where id glob ?", (prefix + "*",)
                            ).fetchone():
                                return prefix
                if not select.select([a], [], [], 0.1)[0]:
                    continue
                try:
                    s = os.read(a, 16384)
                except OSError:
                    break
                if not s:
                    break
                buf += s
                if b"\x1b[6n" in s:
                    os.write(a, b"\x1b[1;1R")
                if b"\x1b]11;?" in s:
                    os.write(a, b"\x1b]11;rgb:1010/1010/1010\x07")
                match = re.search(
                    rb"\x1b\][02];([0-9a-f-]{26,36})(?:\.\.\.)?[\x07\x1b]", buf
                )
                if match and thread:
                    return match[1].decode()
                if match:
                    prefix = match[1].decode()
            raise AssertionError(("no native title", p.poll(), buf[:450]))
        finally:
            os.close(a)
            if p.poll() is None:
                p.terminate()
            p.wait(timeout=5)

    prefix = run()
    with sqlite3.connect(next(root.glob("state_*.sqlite"))) as db:
        ids = db.execute(
            "select id from threads where id glob ? limit 2", (prefix + "*",)
        ).fetchall()
    assert len(ids) == 1
    thread = ids[0][0]
    helper = (
        pathlib.Path(__file__).resolve().parents[1] / "src-tauri/src/link_project.py"
    )
    for target in (str(root.resolve()), None):
        project = {
            "name": "Sandbox",
            "id": "local-" + str(uuid.uuid4()),
            "path": target,
        }

        def attach():
            return (
                subprocess.check_output(
                    [sys.executable, helper, cli, thread],
                    env=env,
                    cwd=root,
                    input=json.dumps(project).encode(),
                    timeout=18,
                )
                .decode()
                .strip()
            )

        pid = attach()
        assert pid == attach()
        with sqlite3.connect(next(root.glob("state_*.sqlite"))) as db:
            assert db.execute(
                "select project_id from threads where id=?", (thread,)
            ).fetchone() == (pid,)
            assert db.execute(
                "select path from project_roots where project_id=?", (pid,)
            ).fetchall() == ([(target,)] if target else [])

    starter = root / "session.gz"
    project_root = helper.parents[2]
    subprocess.run(
        ["node", "scripts/pack-session.mjs", starter], check=True, cwd=project_root
    )
    env["PATH"] = os.path.dirname(shutil.which("node")) + ":" + env["PATH"]

    def write(action, **args):
        if action == "delete":
            args["_starter"] = base64.b64encode(starter.read_bytes()).decode()
        return (
            subprocess.check_output(
                [sys.executable, helper, cli, thread],
                env=env,
                cwd=root,
                input=json.dumps(dict(action=action, **args)).encode(),
                timeout=18,
            )
            .decode()
            .strip()
        )

    renamed = "Renamed"
    target = root / "switch"
    target.mkdir()
    write(
        "update",
        id=pid,
        name=renamed,
        expected="Sandbox",
        before="",
    )

    def dbrow(sql, *args):
        with sqlite3.connect(next(root.glob("state_*.sqlite"))) as db:
            return db.execute(sql, args).fetchone()

    assert dbrow("select name from projects where id=?", pid) == (renamed,)
    assert dbrow("select path from project_roots where project_id=?", pid) is None
    write("rename", name="Edited")
    assert dbrow("select name from threads where id=?", thread) == ("Edited",)
    write("archive")
    assert dbrow("select archived from threads where id=?", thread) == (1,)
    write("unarchive")
    assert dbrow("select archived from threads where id=?", thread) == (0,)
    write("move")
    assert dbrow("select project_id from threads where id=?", thread) == (None,)
    write("move", id=pid)
    assert dbrow("select project_id from threads where id=?", thread) == (pid,)
    write("remove", id=pid, expected=renamed, before="")
    assert dbrow("select name from projects where id=?", pid) is None
    assert dbrow("select project_id,archived from threads where id=?", thread) == (
        None,
        0,
    )
    assert target.exists()
    import runpy
    import unittest.mock

    with unittest.mock.patch.dict(os.environ, env, clear=True):
        scope = runpy.run_path(
            str(helper.with_name("server_scope.py")),
            init_globals={"link": runpy.run_path(str(helper))["link"]},
        )
        local_id = str(uuid.uuid4())
        entry = str(uuid.uuid4())

        def scoped(action, **params):
            return scope["scoped_write"](
                {
                    "codex": cli,
                    "command": {"action": action, **params},
                    "owned": {entry: thread},
                }
            )

        def snapshot():
            return scope["scoped_snapshot"](
                {"known": {entry: thread}, "projects": {local_id: None}}
            )

        server_project = scoped(
            "create", id=local_id, path=str(root.resolve()), name="Only A"
        )
        assert snapshot()["projects"][local_id]["id"] == server_project
        scoped("move", chat=entry, thread=thread, id=local_id)
        assert snapshot()["found"][entry]["project"] == local_id
        unrelated = scope["scoped_snapshot"](
            {"known": {}, "projects": {str(uuid.uuid4()): None}}
        )
        assert unrelated == {"found": {}, "projects": {}}
        scoped(
            "update",
            id=local_id,
            expected="Only A",
            name="Renamed A",
            before=str(root.resolve()),
        )
        assert snapshot()["projects"][local_id]["name"] == "Renamed A"
        scoped("remove", id=local_id, expected="Renamed A", before=str(root.resolve()))
        assert not snapshot()["projects"]
        assert snapshot()["found"][entry]["project"] is None
    print("Account-scoped project and thread round trip OK")
    # Exercise the assembled SSH entrypoint using temporary state and *different*
    # native threads, so an accidental unfiltered import is observable.
    if os.environ.get("PANETIDE_SCOPE_QA"):
        bundle = root / "entry.py"
        bundle.write_text(
            "PT_AGENTS = "
            + (helper.parent / "agent-registry.json").read_text()
            + "\n"
            + "\n".join(
                (helper.parent / (part + ".py")).read_text()
                for part in (
                    "catalog",
                    "history",
                    "server_scope",
                    "link_project",
                    "prepare",
                    "observe",
                    "agent_session",
                    "cleanup",
                    "attach",
                )
            )
        )

        def request(op, body, ok=True):
            data = subprocess.run(
                [sys.executable, bundle, op, base64.b64encode(starter.read_bytes())],
                env=env,
                cwd=root,
                input=json.dumps(body).encode(),
                capture_output=True,
                timeout=25,
            )
            assert (data.returncode == 0) == ok, data.stderr[:600]
            return data.stdout.decode().strip()

        second = run()
        other = dbrow("SELECT id FROM threads WHERE id glob ?", second + "*")[0]
        assert other != thread
        second_entry = str(uuid.uuid4())
        project_ids = [str(uuid.uuid4()), str(uuid.uuid4())]

        def snapshot_for(key, thread_id, num):
            return json.loads(
                request(
                    "sync",
                    dict(
                        known={key: thread_id},
                        projects={project_ids[num]: None},
                        codex=cli,
                    ),
                )
            )

        def edit(action, num, **args):
            return json.loads(
                request(
                    "native-edit",
                    dict(
                        codex=cli,
                        owned={[entry, second_entry][num]: [thread, other][num]},
                        command=dict(action=action, **args),
                    ),
                )
            )

        for num, (key, t) in enumerate(((entry, thread), (second_entry, other))):
            edit(
                "create",
                num,
                id=project_ids[num],
                name="Same",
                path=str(root.resolve()),
            )
            edit("move", num, id=project_ids[num], thread=t, chat=key)
            edit("rename", num, chat=key, thread=t, name="Only " + str(num))
        for num, (key, t) in enumerate(((entry, thread), (second_entry, other))):
            snap = snapshot_for(key, t, num)
            assert list(snap["projects"]) == [project_ids[num]] and list(
                snap["found"]
            ) == [key]
            assert snap["found"][key]["name"] == "Only " + str(num)
            assert snap["found"][key]["project"] == project_ids[num]
        stable = snapshot_for(entry, thread, 0)
        probe = {"codex": cli, "probe": stable["stamp"]}
        unchanged = json.loads(request("sync", probe))
        assert unchanged["found"] == {} and unchanged["stamp"] == stable["stamp"]
        edit("archive", 0, chat=entry, thread=thread)
        assert json.loads(request("sync", probe))["retry"]
        assert snapshot_for(entry, thread, 0)["found"][entry]["archived"]
        assert not snapshot_for(second_entry, other, 1)["found"][second_entry][
            "archived"
        ]
        edit("unarchive", 0, chat=entry, thread=thread)
        m = root / ".panetide/threads"
        m.mkdir(parents=True, exist_ok=True)

        def remove(key, t, permanent):
            (m / key).write_text(json.dumps({"thread": t}))
            payload = dict(
                agent="codex",
                owner=str(uuid.uuid4()),
                id=key,
                stop=True,
                takeover=False,
                delete=True,
                native=permanent,
                codex=cli,
                thread=t,
            )
            assert (
                request(base64.b64encode(json.dumps(payload).encode()).decode(), {})
                == "deleted"
            )
            assert not (m / key).exists()

        remove(entry, thread, False)
        assert run(thread) == prefix
        previous = snapshot_for(second_entry, other, 1)["found"][second_entry]
        remove(second_entry, other, True)
        gone = json.loads(
            request(
                "sync",
                dict(
                    known={second_entry: other},
                    projects={},
                    codex=cli,
                    confirmed={second_entry: previous["source"]},
                ),
            )
        )
        assert gone["found"][second_entry]["missing"]
        assert dbrow("SELECT id FROM threads where id=?", other) is None
        assert dbrow("SELECT id FROM threads where id=?", thread) == (thread,)
        print(
            "Verified isolated SSH bundle, same-root projects, archive, both deletion choices"
        )

    created = (
        subprocess.check_output(
            [sys.executable, helper, cli, "-"],
            env=env,
            cwd=root,
            input=json.dumps(
                dict(
                    action="create",
                    name="PaneTide",
                    id=str(uuid.uuid4()),
                    path=str(target.resolve()),
                )
            ).encode(),
            timeout=18,
        )
        .decode()
        .strip()
    )
    assert dbrow("select name from projects where id=?", created) == ("PaneTide",)
    try:
        write("remove", id=created, expected="stale", before=str(target.resolve()))
    except subprocess.CalledProcessError:
        assert dbrow("select name from projects where id=?", created) == ("PaneTide",)
    else:
        raise AssertionError("stale delete succeeded")
    assert run(thread) == prefix
    if os.environ.get("PANETIDE_TEST_BINARY"):
        subprocess.run(
            [
                os.environ["PANETIDE_TEST_BINARY"],
                "station::tests::codex_project_round_trip",
                "--ignored",
                "--exact",
            ],
            env={**env, "PANETIDE_TEST_PROGRAM": cli, "PANETIDE_TEST_THREAD": thread},
            cwd=root,
            check=True,
            timeout=50,
        )
    else:
        write("delete")
    assert dbrow("select id from threads where id=?", thread) is None
    print("Verified permanent deletion of the disposable thread")
    print("Verified native Codex title and exact resume against a disposable database")
