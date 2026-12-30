"""One bounded, version-checked range from the SSH user's workspace."""

import base64
import json
import os
import stat
import sys
from pathlib import Path

r = json.load(sys.stdin)
given = Path(r["path"]).expanduser()
cwd = Path(r["cwd"])
try:
    path = (given if given.is_absolute() else cwd / given).resolve(strict=True)
    home = Path.home().resolve()
    project = cwd.resolve() if cwd.is_absolute() else None
    in_project = project and project.parent != project and path.is_relative_to(project)
    # A grant for a shared SSH application covers its conversation folder only.
    if r.get("projectOnly") and (
        not in_project
        or any(part.startswith(".") for part in path.relative_to(project).parts)
    ):
        sys.exit("共享对话只能读取工作目录内的普通文件")
    if not (path.is_relative_to(home) or in_project):
        sys.exit("文件不在工作区或当前用户目录内")
    if (
        any(
            part
            in {
                ".ssh",
                ".gnupg",
                ".aws",
                ".panetide",
                ".config",
                ".codex",
                ".kube",
                ".docker",
            }
            for part in path.parts
        )
        or path.name in {"auth.json", ".env", ".npmrc", ".netrc", ".git-credentials"}
        or path.name.startswith(".env.")
    ):
        sys.exit("此类文件请在原设备查看")
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as f:
        meta = os.fstat(f.fileno())
        if not stat.S_ISREG(meta.st_mode):
            sys.exit("仅支持普通文件")
        stamp = f"{meta.st_dev}/{meta.st_ino}/{meta.st_size}/{meta.st_mtime_ns}"
        if r.get("stamp") and r["stamp"] != stamp:
            sys.exit("文件已变化，请重新打开")
        if r.get("stream"):
            # Strictly framed, authenticated SSH stdout. Do not materialize a full document.
            sys.stdout.buffer.write(b"PTFILE1\n")
            left = meta.st_size
            while left:
                data = f.read(min(left, 262144))
                if not data:
                    sys.exit("文件传输中断")
                sys.stdout.buffer.write(data)
                left -= len(data)
            if os.fstat(f.fileno()).st_mtime_ns != meta.st_mtime_ns:
                sys.exit("文件已变化，请重新打开")
            sys.exit(0)
        f.seek(r["offset"])
        part = f.read(min(524288, max(0, r["length"])))
        if os.fstat(f.fileno()).st_mtime_ns != meta.st_mtime_ns:
            sys.exit("文件已变化，请重新打开")
        print(
            json.dumps(
                dict(
                    size=meta.st_size, stamp=stamp, data=base64.b64encode(part).decode()
                )
            )
        )
except FileNotFoundError:
    sys.exit("文件不存在，请检查路径")
except (ValueError, OSError):
    sys.exit("文件无法读取，请确认访问权限")
