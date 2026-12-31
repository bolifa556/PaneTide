"""Discover tools inside the selected runtime, without installing anything."""

import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

request = json.load(sys.stdin)
home = Path.home()
cwd = request["root"]
if cwd == "auto":
    cwd = "~/Project" if (home / "Project").is_dir() else "~"
cwd = os.path.expanduser(cwd)
if not os.path.isabs(cwd) or not os.path.isdir(cwd):
    sys.exit("远程工作目录无效 · " + cwd)
PT_AGENTS = globals().get("PT_AGENTS") or json.loads(
    Path(__file__).with_name("agent-registry.json").read_text()
)
names = {key: spec["name"] for key, spec in PT_AGENTS.items()}
candidates = {}
if "publications" not in globals():
    import runpy

    publications = runpy.run_path(str(Path(__file__).with_name("publications.py")))[
        "publications"
    ]
if "quota_snapshots" not in globals():
    import runpy

    quota_snapshots = runpy.run_path(str(Path(__file__).with_name("quota_cache.py")))[
        "quota_snapshots"
    ]
published = publications(PT_AGENTS)


def add(kind, path):
    if path.is_absolute() and path.is_file() and os.access(path, os.X_OK):
        candidates.setdefault((kind, os.path.realpath(path)), (kind, str(path)))


manual = request.get("path")
if manual:
    add(request["kind"], Path(manual).expanduser())
    if not candidates:
        sys.exit("未找到可执行文件，请检查路径和权限")
else:
    for item in published:
        if item["path"] not in request.get("hidden", []):
            add(item["kind"], Path(item["path"]))
    for kind, path in request.get("registered", []):
        if kind.lower() in names:
            add(kind.lower(), Path(path))


def run(*args):
    return subprocess.run(
        args,
        check=False,
        capture_output=True,
        stdin=subprocess.DEVNULL,
        timeout=4,
        text=True,
        errors="replace",
    )


def version(kind, path):
    """Cache the semver, never an authentication result or command output."""
    exe = Path(path).resolve()
    key = hashlib.sha256((kind + "\0" + str(exe)).encode()).hexdigest()
    directory = home / ".panetide" / "cache"
    cache = directory / ("version-" + key + ".json")

    # npm launchers can remain byte-identical when their packages are upgraded.
    def signature(file):
        try:
            info = file.stat()
            return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]
        except OSError:
            return None

    stamp = [signature(exe), signature(exe.parent.parent / "package.json")]
    pattern = r"\d+\.\d+\.\d+(?:[-+][\w.-]+)?"
    can_store = False
    try:
        for parent in (directory.parent, directory):
            parent.mkdir(mode=0o700, exist_ok=True)
            if parent.is_symlink() or parent.stat().st_uid != os.getuid():
                raise OSError
        can_store = True
        if not cache.is_symlink() and cache.is_file() and cache.stat().st_size <= 1024:
            record = json.loads(cache.read_bytes())
            value = record.get("version", "")
            # A public gateway can stay byte-identical across vendor updates.
            # Refresh on demand only, never poll a provider in the background.
            managed = any(item["path"] == str(path) for item in published)
            current = not managed or 0 <= time.time() - cache.stat().st_mtime < 300
            if (
                current
                and record.get("stamp") == stamp
                and re.fullmatch(pattern, value)
            ):
                return value
    except (TypeError, ValueError, OSError, AttributeError):
        pass
    result = run(path, "--version")
    info = (result.stdout or result.stderr).strip()
    match = re.search(pattern, info)
    if (
        result.returncode
        or not match
        or (kind == "codex" and "codex" not in info.lower())
    ):
        return ""
    value = match.group(0)[:64]
    if can_store:
        try:
            with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
                tmp.write(json.dumps({"stamp": stamp, "version": value}).encode())
            try:
                os.replace(tmp.name, cache)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
        except OSError:
            pass
    return value


def check(pair):
    kind, path = pair
    item = {
        "kind": kind,
        "name": names[kind],
        "path": path,
        "version": "",
        "problem": "",
    }
    try:
        item["version"] = version(kind, path)
        if not item["version"]:
            item["problem"] = "无法识别 " + names[kind] + " 版本"
        elif PT_AGENTS[kind]["protocol"] == "terminal" and not shutil.which("tmux"):
            item["problem"] = "工作环境中缺少 tmux"
        elif kind == "qoder":
            # A system-wide Qoder binary still uses the SSH login's own account.
            # Only consume the explicit boolean. Older CLI variants can omit it.
            try:
                status = run(path, *PT_AGENTS[kind]["status"])
                if (
                    status.returncode in (0, 1)
                    and len(status.stdout) < 262144
                    and json.loads(status.stdout).get("logged_in") is False
                ):
                    item["signedOut"] = True
                    item["problem"] = "尚未登录，请在设备管理中登录"
            except (ValueError, AttributeError, subprocess.TimeoutExpired):
                pass
        elif kind == "codex":
            linked = Path(path).parent / ".panetide-node"
            node = str(linked) if linked.is_file() else shutil.which("node")
            if not node or int((version("node", node) or "0").split(".")[0]) < 18:
                item["problem"] = "需要 Node.js 18 或更新版本"
            else:
                auth = run(path, *PT_AGENTS[kind]["status"])
                if auth.returncode:
                    item["signedOut"] = (
                        auth.returncode == 1
                        and "not logged in" in (auth.stderr + auth.stdout).lower()
                    )
                    item["problem"] = (
                        "尚未登录" if item["signedOut"] else "无法确认 Codex 登录状态"
                    )
    except subprocess.TimeoutExpired:
        item["problem"] = "检测超时，请重试"
    except (ValueError, OSError):
        item["problem"] = "无法运行，请检查依赖和权限"
    return item


if request.get("inventory"):
    # Login must not depend on any vendor executable, login or version check.
    agents = [
        dict(kind=kind, name=names[kind], path=path, version="", problem="")
        for kind, path in candidates.values()
    ]
else:
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        agents = list(pool.map(check, candidates.values()))
programs = list(request.get("registered", [])) + list(candidates.values())
programs.extend((p["kind"], p["path"]) for p in published)
excluded = {a["path"] for a in agents if a.get("signedOut")}
excluded.update(request.get("hidden", []))
print(
    json.dumps(
        {
            "runtimeHome": str(home),
            "root": os.path.abspath(cwd),
            "agents": agents,
            "publicAgents": published,
            "quotaSnapshot": quota_snapshots(
                ((kind, path) for kind, path in programs if path not in excluded),
                published,
            ),
        }
    )
)
