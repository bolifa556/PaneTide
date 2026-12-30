"""Offline installer boundary checks. --real downloads and self-checks in disposable homes."""

import argparse
import concurrent.futures
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / "src-tauri/src"
spec = importlib.util.spec_from_file_location("installer", source / "agent_setup.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
catalog = json.loads((source / "agent-releases.json").read_text())


def rejects(call, text):
    try:
        call()
    except SystemExit as exc:
        assert text in str(exc), exc
    else:
        raise AssertionError("unexpected success")


def offline(home):
    req = dict(kind="codex", action="plan", base=str(home))
    info = setup.run(req, catalog)
    dest = Path(info["programPath"]).parent
    assert not dest.exists()
    dest.mkdir(parents=True)
    sentinel = dest / "codex"
    sentinel.write_text("#!/bin/sh\nexit 122\n")
    sentinel.chmod(0o700)
    with patch.object(
        setup, "semver", side_effect=AssertionError("ran an unknown executable")
    ):
        assert setup.run(req, catalog)["conflictTarget"] == "directory"
        req.update(action="install", directory=info["directory"])
        rejects(lambda: setup.run(req, catalog), "目录已存在")
        assert sentinel.exists()
        req["directory"] = str(home / "link")
        (home / "link").mkdir()
        (home / "link" / dest.name).symlink_to(dest)
        rejects(lambda: setup.run(req, catalog), "目录已存在")
    req["directory"] = str(home / "App's 路径")
    rejects(lambda: setup.run(req, catalog), "请选择环境位置")
    env = home / "private env"
    req["environment"] = str(env)
    runtime = setup.describe(env, "node", catalog)
    runtime.mkdir(parents=True)
    assert (
        setup.run(dict(req, action="plan"), catalog)["conflictTarget"] == "environment"
    )
    rejects(lambda: setup.run(req, catalog), "目录已存在")
    runtime.rmdir()
    with patch.object(setup, "download", side_effect=SystemExit("安装包校验失败")):
        rejects(lambda: setup.run(req, catalog), "安装包校验失败")
    assert not list(env.iterdir())
    assert not Path(req["directory"]).exists()

    def bad_archive(args, **kw):
        args[-2].write_bytes(b"incorrect archive")
        return subprocess.CompletedProcess([], 0)

    with (
        patch.object(setup.shutil, "which", return_value="curl"),
        patch.object(setup, "launch", side_effect=bad_archive),
    ):
        rejects(lambda: setup.download(catalog, "codex", home / "sample"), "校验失败")
    requests = []

    def interrupted_stream(args, **kwargs):
        requests.append(args)
        if len(requests) == 1:
            args[-2].write_bytes(b"partial")
            return subprocess.CompletedProcess(args, 92)
        assert not args[-2].exists()
        return bad_archive(args)

    with (
        patch.object(setup.shutil, "which", return_value="curl"),
        patch.object(setup, "launch", side_effect=interrupted_stream),
    ):
        rejects(lambda: setup.download(catalog, "codex", home / "sample"), "校验失败")
    assert len(requests) == 2 and "--http1.1" in requests[1]
    assert requests[1][-1] == requests[0][-1] and requests[1].count("=https") == 2
    for body, accepted in [
        (b"no account", False),
        (b"[]", False),
        (b'[{"connections":[]}]', False),
        (b'[{"connections":[{"type":"credential","id":"test"}]}]', True),
    ]:
        with patch.object(
            setup, "launch", return_value=subprocess.CompletedProcess([], 0, body)
        ):
            assert setup.login_status("opencode", sentinel) is accepted
    private = home / "key-test"
    private.mkdir(mode=0o700)
    exe = private / "dsh"
    with patch.object(setup, "check_key"):
        assert setup.login_status("dsh", exe, "test-only-password")
        rejects(lambda: setup.login_status("dsh", exe, "second-value"), "已有密钥")
    saved = private / ".provider-key"
    assert saved.read_text().strip() == "test-only-password"
    assert not saved.stat().st_mode & 0o077
    print(
        "PASS paths, conflicts, unexpected dependency, checksum, cleanup, auth state and key scope"
    )


def install(kind, sessions=False):
    with tempfile.TemporaryDirectory(prefix="pt-install-") as tmp:
        home = Path(tmp).resolve()
        env = dict(
            HOME=str(home),
            TMPDIR=str(home),
            USER="fixture",
            PATH="/usr/bin:/bin:/usr/sbin:/sbin"
            if kind == "dsh"
            else os.environ["PATH"],
            CODEX_HOME=str(home / ".codex"),
            CLAUDE_CONFIG_DIR=str(home / ".claude"),
            XDG_DATA_HOME=str(home / "data"),
            XDG_CACHE_HOME=str(home / "cache"),
            XDG_CONFIG_HOME=str(home / "config"),
            DSH_HOME=str(home / ".dsh"),
            OPENCODE_DISABLE_AUTOUPDATE="1",
            OPENCODE_DISABLE_MODELS_FETCH="1",
            LANG="en_US.UTF-8",
            CI="1",
        )
        (home / ".codex").mkdir()
        parent = home / "App's 文件" / "Agent"
        req = dict(
            kind=kind,
            directory=str(parent),
            environment=str(home / "private environment"),
        )

        def call(action):
            result = subprocess.run(
                [sys.executable, "-I", str(source / "agent_setup.py")],
                cwd=home,
                input=json.dumps(
                    dict(request=dict(req, action=action), releases=catalog)
                ).encode(),
                env=env,
                capture_output=True,
                check=False,
                timeout=1900,
            )
            if result.returncode:
                raise RuntimeError(
                    kind + " · " + result.stderr[-512:].decode(errors="replace")
                )
            return json.loads(result.stdout)

        before = call("plan")
        assert not parent.exists() and not before["installed"]
        first = call("install")
        entry = Path(first["programPath"])
        assert first["installed"] and entry.is_file()
        snapshot = entry.stat()
        assert first == call("install")
        assert (
            entry.stat().st_ino == snapshot.st_ino
            and entry.stat().st_mtime_ns == snapshot.st_mtime_ns
        )
        assert not list(home.rglob(".panetide-*tmp*"))
        for path in (parent, Path(req["environment"])):
            assert not list(path.glob(".panetide-*"))
        print(
            "PASS",
            kind,
            first["version"],
            "install / reuse",
            before["missing"],
            flush=True,
        )

        if sessions and kind in ("opencode", "dsh"):
            test = "acp_session.py" if kind == "opencode" else "dsh_session.py"
            for large in [False, True] if kind == "opencode" else [False]:
                subprocess.run(
                    [sys.executable, "-I", Path(__file__).with_name(test)],
                    cwd=home,
                    env={
                        **env,
                        "PATH": os.environ["PATH"],
                        f"PANETIDE_{kind.upper()}_TEST": str(entry),
                        "PANETIDE_LARGE_IMAGE": "1" if large else "0",
                    },
                    timeout=240,
                    check=True,
                )

        # Exercise the exact combined interpreter used by the app. No fixture
        # path survives and no user account is affected by this removal.
        script = (
            "PT_AGENTS="
            + (source / "agent-registry.json").read_text()
            + "\n"
            + (source / "agent_updates.py").read_text()
            + "\n"
            + (source / "agent_setup.py").read_text()
        )
        for uninstall in (False, True):
            payload = dict(
                releases=catalog,
                request=dict(
                    rows=[dict(kind=kind, path=str(entry), key="fixture")],
                    uninstall=uninstall,
                ),
            )
            check = subprocess.run(
                [sys.executable, "-I", "-c", script],
                input=json.dumps(payload).encode(),
                cwd=home,
                env=env,
                timeout=70,
                capture_output=True,
            )
            assert not check.returncode and json.loads(check.stdout) is True, (
                check.returncode,
                check.stderr[-250:],
                check.stdout[:150],
            )
            assert entry.exists() is not uninstall
        assert not entry.parent.exists() and (home / ".codex").is_dir()
        print("PASS", kind, "managed inspection and uninstall", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--real", action="store_true")
    parser.add_argument(
        "--sessions",
        action="store_true",
        help="Run installed OpenCode / DSH against local fixtures with --real",
    )
    parser.add_argument("programs", nargs="*")
    args = parser.parse_args()
    with (
        tempfile.TemporaryDirectory() as tmp,
        patch.dict(os.environ, {"HOME": tmp, "PATH": tmp}),
    ):
        offline(Path(tmp))
    if args.real:
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            list(
                pool.map(
                    lambda k: install(k, args.sessions), args.programs or setup.AGENTS
                )
            )
