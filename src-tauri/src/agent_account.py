"""Only run the vendor's own command, selected from the embedded registry.
No tokens, CLI output or account files pass through the client.
"""

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path


def signed_in(kind, executable, registry):
    result = subprocess.run(
        [executable, *registry[kind]["status"]],
        check=False,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        cwd=Path.home(),
        timeout=12,
    )
    if result.returncode not in (0, 1):
        sys.exit("无法确认登录状态，请检查程序和运行环境")
    if kind in ("claude", "qoder"):
        active = json.loads(result.stdout).get(
            "loggedIn" if kind == "claude" else "logged_in"
        )
        if not isinstance(active, bool):
            sys.exit("程序未返回登录状态")
        return active
    if (
        kind == "codex"
        and result.returncode
        and b"not logged in" not in (result.stdout + result.stderr).lower()
    ):
        sys.exit("无法确认 Codex 登录状态，请检查授权配置")
    return result.returncode == 0


def invalidate(paths, base, kind):
    # Invalidate only PaneTide caches for the affected identity. The CLI owns
    # its credentials, configuration, native project data and conversations.
    cache = Path.home() / ".panetide/cache"
    quota = Path(base) if base else cache
    root = {
        "codex": os.environ.get("CODEX_HOME", str(Path.home() / ".codex")),
        "antigravity": str(Path.home() / ".gemini" / "antigravity-cli"),
        "qoder": os.getenv("QODERCN_CONFIG_DIR") or str(Path.home() / ".qoder-cn"),
        "claude": os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")),
    }[kind]
    for path in paths:
        q = hashlib.sha256((os.path.realpath(path) + "\0" + root).encode()).hexdigest()
        partition = (
            "panetide-models-v1",
            str(Path(root).resolve()),
            str(Path(path).resolve()),
        )
        m = hashlib.sha256(json.dumps(partition, sort_keys=True).encode()).hexdigest()
        menu = hashlib.sha256(
            json.dumps(
                [
                    kind,
                    os.path.abspath(path),
                    os.path.realpath(path),
                    os.getenv("XDG_CONFIG_HOME", ""),
                    os.getenv("DSH_HOME", ""),
                ]
            ).encode()
        ).hexdigest()
        for directory, name in (
            (quota, f"menu-{menu}.json"),
            (quota, f"quota-{q}.json"),
            (cache, f"models-{m}.json"),
        ):
            if kind != "codex" and name.startswith("models-"):
                continue
            if directory.is_symlink() or directory.parent.is_symlink():
                continue
            f = directory / name
            if (
                f.is_file()
                and not f.is_symlink()
                and (os.name == "nt" or f.stat().st_uid == os.getuid())
            ):
                f.unlink(missing_ok=True)


def account(request, registry):
    kind, exe = request["kind"], request["path"]
    logout = registry[kind].get("logout")
    if (
        not logout and (kind != "qoder" or request["action"] == "logout")
    ) or not os.path.isabs(exe):
        sys.exit("请在原生程序中管理账号")
    active = signed_in(kind, exe, registry)
    if request["action"] == "logout" and active:
        result = subprocess.run(
            [exe, *logout],
            check=False,
            cwd=Path.home(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=24,
        )
        if result.returncode:
            sys.exit("退出失败，请在原生程序中检查登录状态")
        if signed_in(kind, exe, registry):
            sys.exit("仍有可用登录凭据，请检查环境变量或原生程序设置")
        active = False
    if (
        kind in ("codex", "antigravity", "claude", "qoder")
        and request["action"] != "status"
    ):
        invalidate(request["paths"], request.get("base"), kind)
    return {"active": active}


if __name__ == "__main__":
    try:
        registry = globals().get("PT_AGENTS") or json.loads(
            Path(__file__).with_name("agent-registry.json").read_text()
        )
        print(json.dumps(account(json.load(sys.stdin), registry)))
    except subprocess.TimeoutExpired:
        sys.exit("账号操作超时，请重新检查登录状态")
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        sys.exit("无法确认账号状态，请检查程序及目录权限")
