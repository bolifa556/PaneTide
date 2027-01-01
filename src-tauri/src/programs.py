"""Read-only browsing for existing programs in the selected Agent runtime."""

import json
import os
import re
import subprocess
import sys
from itertools import islice
from pathlib import Path

r = json.load(sys.stdin)
kind = r["kind"]
PT_AGENTS = globals().get("PT_AGENTS") or json.loads(
    Path(__file__).with_name("agent-registry.json").read_text()
)
if kind not in PT_AGENTS:
    sys.exit("不支持此程序")
req = r["request"]
parent = Path(req["path"]).expanduser()
if not parent.is_absolute() or ".." in parent.parts:
    sys.exit("请选择绝对路径")


def executable(p):
    return p.is_file() and os.access(p, os.X_OK)


if "publications" not in globals():
    import runpy

    publications = runpy.run_path(str(Path(__file__).with_name("publications.py")))[
        "publications"
    ]


def names(key):
    return (key, *PT_AGENTS[key].get("aliases", ()))


def bundles(base):
    for folder in ("", "ChatGPT.app", "Codex.app"):
        directory = base / folder / "Contents/Resources"
        wrapper = directory / "codex-cli/bin/codex"
        yield (
            wrapper
            if executable(wrapper)
            else directory / "codex-cli/CodexCLI.app/Contents/MacOS/codex"
        )
        yield directory / "codex"


def user_bins(home):
    # One shallow pass over the login's own home. Do not descend into user
    # documents, other logins, caches, repositories or symbolic links.
    try:
        with os.scandir(home) as items:
            for item in islice(items, 128):
                if (
                    not item.name.startswith(".")
                    and item.name
                    not in {
                        "Desktop",
                        "Documents",
                        "Downloads",
                        "Library",
                        "Movies",
                        "Music",
                        "Pictures",
                        "Public",
                    }
                    and item.is_dir(follow_symlinks=False)
                ):
                    path = Path(item.path) / "bin"
                    if not path.is_symlink():
                        yield path
    except OSError:
        return


def indexed(home):
    # Ask an existing system index only. No index is built, and no result
    # is executed. Only show executable names belonging to this installation.
    tool = next(
        (p for p in ("/usr/bin/plocate", "/usr/bin/locate") if os.access(p, os.X_OK)),
        None,
    )
    if not tool or sys.platform != "linux" or home == Path("/"):
        return
    pattern = "|".join(re.escape(name) for key in PT_AGENTS for name in names(key))
    try:
        paths = subprocess.run(
            [
                tool,
                "-0",
                "-l",
                "64",
                "--regex",
                "^" + re.escape(str(home)) + "/(.*/)?(" + pattern + ")$",
            ],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=0.4,
        )
        if paths.returncode:
            return
        for value in paths.stdout.split(b"\0"):
            path = Path(os.fsdecode(value))
            if not path.is_absolute() or home not in path.parents or ".." in path.parts:
                continue
            if any(
                d in path.parts for d in (".cache", ".git", "node_modules", ".Trash")
            ):
                continue
            if executable(path) and home in path.resolve().parents:
                yield path
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
        return


if r.get("find"):
    # A single lookup covers every supported agent in this environment.
    # Only established install paths are considered. No third-party code runs.
    home = Path.home()
    locations = [Path(p) for p in os.get_exec_path() if os.path.isabs(p)][:64]
    locations.extend(
        home / p
        for p in (
            ".local/bin",
            ".npm-global/bin",
            ".volta/bin",
            ".opencode/bin",
            ".bun/bin",
            "bin",
            ".local/share/pnpm",
            ".nodenv/shims",
            ".asdf/shims",
            ".local/share/mise/shims",
            ".cargo/bin",
            ".yarn/bin",
            "Tools/bin",
            ".local/share/fnm/aliases/default/bin",
            "Library/pnpm",
        )
    )
    locations.extend(
        sorted((home / ".nvm/versions/node").glob("*/bin"), reverse=True)[:5]
    )
    locations.extend(
        Path(p) for p in ("/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin")
    )
    locations.extend(user_bins(home))
    roots = [p for p in dict.fromkeys(locations) if p.is_dir()]
    results = list(indexed(home))
    shared = publications(PT_AGENTS)
    index = {}
    for k in PT_AGENTS:
        found = {}

        def add(file, found=found):
            if executable(file):
                found.setdefault(os.path.realpath(file), str(file))

        for root in roots:
            for name in names(k):
                add(root / name)
        if k == "codex" and sys.platform == "darwin":
            for base in (Path("/Applications"), home / "Applications"):
                for p in bundles(base):
                    add(p)
        for prefix in (
            home / ".panetide/agents" / k,
            home / "Tools" / k,
            home / "tools" / k,
            home / "Applications" / k,
            home / ("." + k),
            Path("/opt") / k,
        ):
            if prefix.is_dir():
                for name in names(k):
                    add(prefix / name)
                    add(prefix / "bin" / name)
        for path in results:
            if path.name in names(k):
                add(path)
        for item in shared:
            if item["kind"] == k:
                add(Path(item["path"]))
        if found:
            index[k] = list(found.values())
    print(json.dumps(index))
    sys.exit(0)

if req.get("initial") and not r["choose"] and not parent.is_file():
    while not (parent.is_dir() and os.access(parent, os.R_OK | os.X_OK)):
        if parent.parent == Path("/"):
            parent = Path.home()
            break
        if parent.parent == parent:
            break
        parent = parent.parent
if r["choose"]:
    chosen = parent
    if parent.is_dir():
        paths = [
            parent / p / name
            for p in ("", "bin", ".bin", "node_modules/.bin")
            for name in names(kind)
        ]
        if kind == "codex":
            paths.extend(bundles(parent))
        valid = list(dict.fromkeys(p.resolve() for p in paths if executable(p)))
        if not valid:
            sys.exit("未找到可执行的 " + kind + "，请选择程序文件或其所在目录")
        if len(valid) > 1:
            print(
                json.dumps(
                    [
                        str(
                            next(
                                p
                                for p in paths
                                if executable(p) and p.resolve() == match
                            )
                        )
                        for match in valid
                    ]
                )
            )
            sys.exit(0)
        chosen = next(p for p in paths if executable(p))
    if not executable(chosen):
        sys.exit("程序不存在或没有执行权限")
    print(json.dumps(str(chosen)))
elif parent.is_file():
    if not executable(parent):
        sys.exit("程序没有执行权限")
    print(
        json.dumps(
            {
                "path": str(parent.parent),
                "count": 1,
                "selected": parent.name,
                "folders": [parent.name],
                "files": [parent.name],
                "writable": False,
            }
        )
    )
else:
    entries = []
    query = req.get("filter", "").casefold()
    try:
        with os.scandir(parent) as items:
            for item in items:
                name = item.name
                if name.startswith(".") and not req.get("hidden"):
                    continue
                if not name.isprintable() or query not in name.casefold():
                    continue
                try:
                    if item.is_dir():
                        entries.append((1, name))
                    elif item.is_file() and os.access(item.path, os.X_OK):
                        entries.append((0 if name == kind else 2, name))
                except OSError:
                    continue
    except OSError:
        sys.exit("目录不可访问，请检查路径和权限")
    entries.sort(key=lambda e: (e[0], e[1].casefold()))
    start = req.get("offset", 0)
    rows = entries[start : start + 300]
    print(
        json.dumps(
            {
                "path": str(parent),
                "writable": False,
                "count": len(entries),
                "folders": [n for _, n in rows],
                "files": [n for t, n in rows if t != 1],
            }
        )
    )
