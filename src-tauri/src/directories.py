"""Directory browsing in the selected runtime, with directory-relative, no-overwrite mkdir."""

import json
import os
import sys
from pathlib import Path


def main(req):
    if "project" in req:
        home = Path.home().resolve()
        parent = home
        for name in ("PaneTide", req["account"], "projects", req["project"]):
            if (
                not name.strip()
                or name in (".", "..")
                or "/" in name
                or "\\" in name
                or not name.isprintable()
            ):
                sys.exit("项目名不能包含路径或控制字符")
            parent = parent / name
            try:
                parent.mkdir(mode=0o700)
                exists = False
            except FileExistsError:
                exists = True
            if parent.is_symlink() or not parent.is_dir():
                sys.exit("路径已被文件或链接占用，请选择其他目录")
        return {"path": str(parent), "exists": exists}
    raw = req["path"]
    if not raw or not (raw.startswith(("/", "~/")) or raw == "~"):
        sys.exit("请使用 / 或 ~/ 开头的服务器路径")
    home = Path.home().resolve()
    parent = Path(raw).expanduser()
    if req.get("initial") and not req.get("verify") and req.get("create") is None:
        while not (parent.is_dir() and os.access(parent, os.R_OK | os.X_OK)):
            if parent == home or parent == parent.parent:
                parent = home
                break
            parent = parent.parent
    parent = parent.resolve(strict=True)
    if parent != home and home not in parent.parents:
        sys.exit("只能选择自己家目录下的文件夹")
    if parent == home and req.get("verify"):
        sys.exit("请选择具体项目目录，不能共享整个家目录")
    if not parent.is_dir() or not os.access(parent, os.X_OK):
        sys.exit("不能进入此目录")
    if req.get("verify"):
        return {"path": str(parent)}
    create = req.get("create")
    if create is not None:
        if (
            not create.strip()
            or create in (".", "..")
            or "/" in create
            or len(create.encode()) > 255
            or any(ord(c) < 32 or ord(c) == 127 for c in create)
        ):
            sys.exit("请输入有效的文件夹名称，不能包含 /")
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if Path(f"/proc/self/fd/{fd}").resolve(strict=True) != parent:
                sys.exit("目录已变更，请刷新后重试")
            os.mkdir(create, mode=0o700, dir_fd=fd)
        finally:
            os.close(fd)
    entries = []
    files = set()
    query = req.get("filter", "").casefold()
    with os.scandir(parent) as items:
        for entry in items:
            name = entry.name
            if name.startswith(".") and not req.get("hidden"):
                continue
            if query not in name.casefold() or not name.isprintable():
                continue
            try:
                if entry.is_dir() and (
                    not entry.is_symlink() or home in Path(entry.path).resolve().parents
                ):
                    entries.append(name)
                elif req.get("includeFiles") and entry.is_file(follow_symlinks=False):
                    files.add(name)
                    entries.append(name)
            except OSError:
                continue
    entries.sort(key=lambda n: (n in files, n.casefold()))
    start = req.get("offset", 0)
    return {
        "path": str(parent),
        "folders": entries[start : start + 300],
        "count": len(entries),
        "files": [n for n in entries[start : start + 300] if n in files],
        "writable": os.access(parent, os.W_OK | os.X_OK),
    }


def respond(req):
    try:
        return main(req)
    except SystemExit as e:
        return {"error": str(e)}
    except FileExistsError:
        return {"error": "同名文件或文件夹已存在"}
    except FileNotFoundError:
        return {"error": "服务器上没有这个目录"}
    except PermissionError:
        return {"error": "没有访问或新建权限"}
    except (OSError, ValueError, RuntimeError):
        return {"error": "目录不可用，请检查路径和权限"}


if __name__ == "__main__":
    if sys.argv[1:] == ["--browse"]:
        import signal

        while True:
            signal.alarm(45)
            line = sys.stdin.buffer.readline(65537)
            if not line.endswith(b"\n") or len(line) > 65536:
                break
            print(json.dumps(respond(json.loads(line))), flush=True)
    else:
        reply = respond(json.load(sys.stdin))
        if "error" in reply:
            sys.exit(reply["error"])
        print(json.dumps(reply, ensure_ascii=False))
