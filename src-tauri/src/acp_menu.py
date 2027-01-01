"""Read a registered ACP program's menu without a prompt or a PaneTide chat.

Loaded after acp.py so the draft and the running chat decode exactly the same
fields. No tool calls, workspace access, commands, or transcripts are accepted.
"""

import contextlib
import hashlib
import json
import os
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING

# app builds concatenate this with acp.py before executing the entry point
if TYPE_CHECKING or __name__ != "__main__":
    from acp import (
        AcpConversation,
        AcpLoginRequired,
        _session_id,
        acp_command,
        acp_features,
        control_call,
        dsh_package,
    )


def model_options(session, sid, call, until):
    # Qoder advertises the effort list only after selecting a model. This is
    # safe on its disposable session. Do not switch other providers' defaults.
    model = next((f for f in session.controls.values() if f["field"] == "model"), None)
    if not model or not model["option"]:
        return []
    rows = []
    # The initial response already describes the current model. Leave the
    # disposable session in its original mode when the last request succeeds.
    choices = sorted(model["choices"], key=lambda c: c["value"] == model["value"])
    if len(choices) < 2:
        return []
    for choice in choices:
        if time.monotonic() >= until:
            break
        try:
            data = call(
                "session/set_config_option",
                sessionId=sid,
                configId=model["option"],
                value=choice["value"],
            )
            if not isinstance(data.get("configOptions"), list):
                break
            session.configure(data)
        except ValueError:
            continue
        if session.model == choice["value"]:
            fields = [
                field
                for field in session.controls.values()
                if field["field"] in ("effort", "model_config", "speed")
            ]
            if fields:
                rows.append({"model": session.model, "fields": fields})
    return rows


def query_menu(exe, kind, folder):
    env = dict(
        os.environ,
        PANETIDE_ROUTE=str(uuid.uuid4()),
        PANETIDE_TERMINAL=str(uuid.uuid4()),
    )
    env.pop("CODEX_THREAD_ID", None)
    # DSH persists even empty sessions on close. Keep the entire probe
    # outside its native history. Do not copy login stores or third-party plugins.
    if kind == "dsh":
        # Preserve existing model settings from the selected ACP profile.
        # Only bounded configuration files are copied into the private temporary directory.
        original = Path(env.get("DSH_HOME") or Path.home() / ".dsh") / "profiles/acp"
        env["DSH_HOME"] = str(Path(folder) / ".dsh")
        target = Path(env["DSH_HOME"]) / "profiles/acp"
        for name in ("package.json", "cordis.yml", "cordis.patch.yml"):
            file = original / name
            if (
                not file.is_symlink()
                and file.is_file()
                and file.stat().st_size <= 262144
            ):
                target.mkdir(mode=0o700, parents=True, exist_ok=True)
                (target / name).write_bytes(file.read_bytes())
    with subprocess.Popen(
        acp_command(kind, exe, env),
        cwd=folder,
        env=env,
        start_new_session=True,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as proc:
        session = AcpConversation(proc, folder, None, kind)
        session.emit = lambda *args, **kwargs: None
        pending = bytearray()
        deadline = time.monotonic() + 87

        def call(method, **params):
            return control_call(session, pending, deadline, method, **params)

        try:
            init = call(
                "initialize",
                protocolVersion=1,
                clientCapabilities={"session": {"configOptions": {"boolean": {}}}},
                clientInfo={
                    "name": "panetide",
                    "version": globals().get("PT_APP_VERSION", "0.0.0"),
                },
            )
            caps = init.get("agentCapabilities") or {}
            supported = caps.get("sessionCapabilities") or {}
            features = acp_features(kind, init)
            if kind == "dsh":
                features["cliDelete"] = bool(dsh_package(exe))
            # Older agy releases implement removal only via the CLI. Probe
            # the selected executable during discovery, never on chat open.
            if kind == "antigravity" and not features.get("nativeDelete"):
                try:
                    help_result = subprocess.run(
                        [exe, "conversations", "clean", "--help"],
                        env=env,
                        cwd=folder,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        timeout=3,
                    )
                    features["cliDelete"] = help_result.returncode == 0 and all(
                        flag in help_result.stdout for flag in (b"--dry-run", b"--yes")
                    )
                except (OSError, subprocess.TimeoutExpired):
                    pass
            if init.get("protocolVersion") != 1:
                raise ValueError
            variants = []
            if isinstance(supported.get("options"), dict):
                result = call("session/options", cwd=folder)
            elif isinstance(supported.get("delete"), dict) or (
                kind in ("antigravity", "dsh")
                and isinstance(supported.get("close"), dict)
            ):
                # Antigravity does not list an unused session. For providers
                # that save one, delete only the opaque ID returned by this call.
                try:
                    result = call("session/new", cwd=folder, mcpServers=[])
                except (AcpLoginRequired, ValueError):
                    # Keep the handshake even if catalog access needs login.
                    if features.get("nativeDelete") or features.get("cliDelete"):
                        return {"caps": features}
                    raise
                sid = _session_id(result["sessionId"], kind)
                method = (
                    "session/delete"
                    if isinstance(supported.get("delete"), dict)
                    else "session/close"
                )
                try:
                    if kind == "qoder" and method == "session/delete":
                        session.configure(result)
                        deadline = min(deadline, time.monotonic() + 6)
                        with contextlib.suppress(TimeoutError):
                            variants = model_options(session, sid, call, deadline)
                finally:
                    deadline = time.monotonic() + 6
                    call(method, sessionId=sid)
            else:
                return {"caps": features}
            session.configure(result)
            fields = list(session.controls.values())
            if not fields or (kind == "antigravity" and not session.model):
                if features.get("nativeDelete") or features.get("cliDelete"):
                    return {"caps": features}
                raise ValueError
            for field in fields:
                if field["field"] not in ("model", "effort"):
                    field.pop("value", None)
            controls = {"fields": fields, "saving": False}
            if variants:
                controls["perModel"] = variants
            return {
                "caps": features,
                "controls": controls,
            }
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                with contextlib.suppress(ProcessLookupError):
                    if os.name == "nt":
                        from pt_windows import stop

                        stop(proc)
                    else:
                        os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()


def menu_snapshot(exe, kind, root):
    directory = Path(root) if root else Path.home() / ".panetide" / "cache"
    for part in [directory.parent, directory]:
        part.mkdir(mode=0o700, parents=True, exist_ok=True)
        if (
            part.is_symlink()
            or (
                os.name != "nt"
                and (part.stat().st_uid != os.getuid() or part.stat().st_mode & 0o022)
            )
            or (os.name == "nt" and part.is_junction())
        ):
            raise PermissionError
    # Distinct gateway symlinks may dispatch to different providers.
    partition = [
        kind,
        os.path.abspath(exe),
        os.path.realpath(exe),
        os.getenv("XDG_CONFIG_HOME", ""),
        os.getenv("DSH_HOME", ""),
    ]
    digest = hashlib.sha256(json.dumps(partition).encode()).hexdigest()
    path = directory / ("menu-" + digest + ".json")
    stamp = [
        9,
        globals().get("PT_APP_VERSION", ""),
        os.getenv("CLAUDE_CONFIG_DIR", ""),
        os.getenv("QODERCN_CONFIG_DIR", ""),
    ]
    for file in [
        Path(exe),
        Path(exe).parent / ".panetide-install.json",
        Path(exe).parent / "provider.json",
    ]:
        if file.is_file():
            s = file.stat()
            stamp.append([s.st_ino, s.st_size, s.st_mtime_ns])
    with menu_lock(path):
        if not path.is_symlink() and 0 < path.stat().st_size < 262144:
            with contextlib.suppress(ValueError, KeyError, TypeError):
                saved = json.loads(path.read_bytes())
                if saved["stamp"] == stamp and isinstance(saved["menu"], dict):
                    return saved["menu"]
        with tempfile.TemporaryDirectory(prefix="menu-", dir=directory) as folder:
            menu = query_menu(exe, kind, folder)
        if not menu.get("controls"):
            # An unavailable options API can recover after authentication.
            # A deliberate retry must not hit a negative disk cache.
            return menu
        raw = json.dumps(dict(stamp=stamp, menu=menu), ensure_ascii=False).encode()
        if len(raw) >= 262144:
            raise ValueError
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as f:
            f.write(raw)
        try:
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)
        return menu


@contextlib.contextmanager
def menu_lock(path):
    if os.name == "nt":
        from pt_windows import check_private, locked

        with locked(path):
            check_private(path)
            path.touch(exist_ok=True)
            yield
        return
    import fcntl

    fd = os.open(path, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_nlink != 1
        ):
            raise ValueError
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(
            json.dumps(
                menu_snapshot(sys.argv[1], sys.argv[2], sys.argv[3]),
                ensure_ascii=False,
            )
        )
    except TimeoutError:
        sys.exit("读取 Agent 配置超时")
    except AcpLoginRequired:
        sys.exit("请先登录 Agent，再读取可用配置")
    except PermissionError:
        sys.exit("无法读取 Agent 配置，请检查程序和缓存目录权限")
    except (
        ValueError,
        KeyError,
        IndexError,
        OSError,
        TypeError,
        AttributeError,
        subprocess.SubprocessError,
    ):
        sys.exit("暂时无法读取 Agent 配置")
