"""Read the last complete allowance sample without taking the writer's lock."""

import hashlib
import json
import os
import stat
import time
from pathlib import Path


def quota_file(directory, exe, kind):
    root = {
        "codex": os.environ.get("CODEX_HOME", str(Path.home() / ".codex")),
        "antigravity": str(Path.home() / ".gemini" / "antigravity-cli"),
        "qoder": os.getenv("QODERCN_CONFIG_DIR") or str(Path.home() / ".qoder-cn"),
        "claude": os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")),
    }[kind]
    key = hashlib.sha256((os.path.realpath(exe) + "\0" + root).encode()).hexdigest()
    return directory / ("quota-" + key + ".json")


def display_quota(data, age, now):
    # Provider diagnostics, account IDs, balances and tokens never enter this cache.
    if not isinstance(data, dict) or not 0 <= age < 31 * 86400:
        return {}
    out = {}
    for field in ("name", "email", "plan", "poolId"):
        value = data.get(field)
        if isinstance(value, str) and value.isprintable() and 0 < len(value) <= 254:
            out[field] = value
    meters = []
    periods = {"5h": 18000, "week": 604800, "month": 31 * 86400, "plan": 86400}
    windows = data.get("meters")
    if isinstance(windows, list):
        for item in windows[:32]:
            if not isinstance(item, dict):
                continue
            period, value = item.get("period"), item.get("remaining")
            if not isinstance(period, str) or period not in periods:
                continue
            if type(value) is not int or not 0 <= value <= 100:
                continue
            reset, group = item.get("resetsAt"), item.get("group")
            meter = {"period": period, "remaining": value}
            if period == "plan":
                left, total = item.get("credits"), item.get("total")
                if not (
                    type(left) in (int, float)
                    and type(total) in (int, float)
                    and 0 <= left <= total <= 1e12
                    and total
                ):
                    continue
                meter.update(credits=left, total=total)
            if reset is not None:
                if type(reset) is not int or not now < reset < 4102444800:
                    continue
                meter["resetsAt"] = reset
            elif age >= periods[period]:
                continue
            if isinstance(group, str) and group.isprintable() and 0 < len(group) <= 72:
                meter["group"] = group
            if period == "week":
                out.setdefault("remaining", value)
            meters.append(meter)
    if meters:
        out["meters"] = meters
    elif windows or age >= 300:
        # A reset window must not keep a fresh cache hit from requesting its successor.
        return {}
    if out and age:
        out["ageMs"] = int(age * 1000)
    return out


def cached_quota(path):
    try:
        # Writers publish by rename. Use one descriptor for both age and contents.
        if path.is_symlink() or not path.is_file():
            return {}
        flags = os.O_RDONLY
        if os.name != "nt":
            flags |= os.O_NONBLOCK | os.O_NOFOLLOW
        with os.fdopen(os.open(path, flags), "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size < 32768:
                return {}
            if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o022):
                return {}
            now = time.time()
            return display_quota(json.loads(f.read(32768)), now - info.st_mtime, now)
    except (OSError, ValueError, RecursionError):
        return {}


def quota_snapshots(programs, published):
    directory = Path.home() / ".panetide" / "cache"
    result = {}
    try:
        for folder in (directory.parent, directory):
            info = folder.lstat()
            if (
                not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o022
            ):
                return {}
    except OSError:
        return {}
    available = {(p["kind"], p["path"]) for p in published}
    seen = set()
    for kind, path in programs:
        kind = kind.lower()
        if (
            kind not in ("codex", "antigravity", "qoder")
            or not os.path.isabs(path)
            or (kind, path) in seen
        ):
            continue
        seen.add((kind, path))
        try:
            if not os.access(path, os.X_OK):
                continue
            if (
                os.path.basename(os.path.realpath(path)) == "gateway.py"
                and (kind, path) not in available
            ):
                continue
            data = cached_quota(quota_file(directory, path, kind))
        except (OSError, ValueError):
            continue
        if data.get("meters"):
            result[kind + ":" + path] = data
    return result
