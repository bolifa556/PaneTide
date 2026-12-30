"""Read-only checks executed in the actual target runtime, without changing Codex permissions."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

exe, folder = sys.argv[1:3]
executor = {}
if sys.argv[3:] == ["published"]:
    # The runtime entrypoint owns the approved execution component path.
    try:
        provider = json.loads((Path(exe).parent / "provider.json").read_text())
        target = Path(provider["executor"])
        executor["executor"] = (
            target.is_absolute() and target.is_file() and os.access(target, os.X_OK)
        )
    except (OSError, TypeError, ValueError, KeyError):
        executor["executor"] = False


def check(job):
    try:
        result = subprocess.run(
            job,
            cwd=folder,
            check=False,
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=12,
        )
        return result.returncode == 0, result.stderr.decode(errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return False, ""


ok, err = check([exe, "sandbox", "--", "/bin/pwd"])
if ok:
    sandbox = "ok"
elif "bwrap:" in err and ("namespace" in err or "Operation not permitted" in err):
    sandbox = "namespace"
else:
    sandbox = "unavailable"
print(
    json.dumps(
        {
            **executor,
            "codex": check([exe, "--version"])[0],
            "login": check([exe, "login", "status"])[0],
            "tmux": bool(shutil.which("tmux")),
            "directory": os.path.isdir(folder),
            "sandbox": sandbox,
            "diagnostic": ""
            if ok
            else (
                "此系统限制了沙箱所需的用户命名空间，请让管理员检查 Bubblewrap 和 AppArmor 配置。"
                if sandbox == "namespace"
                else "请检查官方沙箱组件及执行权限。"
            )
            + ("\n" + err.strip()[-420:] if err else ""),
        }
    )
)
