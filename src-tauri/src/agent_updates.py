"""Release discovery runs only for an explicit button request. No agent login is used."""

import base64
import ctypes
import contextlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

# The application packs these two source files in one isolated interpreter.
if TYPE_CHECKING or __name__ != "__main__":
    from agent_setup import (
        KEYS,
        NODE,
        ReleaseError,
        digest,
        folder,
        launch,
        marker,
        package_inventory,
        publish,
        entry,
        node_package,
        private,
        release,
        semver,
        target_key,
        usable_node,
        version_key,
    )


def metadata(url):
    r = launch(
        [
            "curl",
            "-q",
            "-fsS",
            "--proto",
            "=https",
            "--max-time",
            "16",
            "--max-filesize",
            "4194304",
            url,
        ],
        timeout=18,
    )
    if r.returncode:
        cause = {
            6: "域名解析失败",
            22: "发行服务暂不可用",
            28: "连接超时",
            60: "证书校验失败",
        }.get(r.returncode, "连接失败")
        raise ReleaseError(urlsplit(url).hostname + " · " + cause)
    return json.loads(r.stdout)


def latest_release(index, kind):
    platform_name = target_key()
    bundled, _ = release(index, kind)
    if kind in (*NODE, "claude"):
        package = bundled.split("registry.npmjs.org/")[1].split("/-/")[0]
        meta = metadata(
            "https://registry.npmjs.org/" + package.replace("/", "%2F") + "/latest"
        )
        version = meta["version"]
        item = meta["dist"]
        url = item["tarball"]
        if (
            meta["name"] != package
            or not url.startswith("https://registry.npmjs.org/" + package + "/-/")
            or not item["integrity"].startswith("sha512-")
        ):
            raise ReleaseError("npm 发行信息校验失败")
        checksum = base64.b64decode(item["integrity"][7:], validate=True).hex()
    elif kind == "opencode":
        meta = metadata(
            "https://api.github.com/repos/anomalyco/opencode/releases/latest"
        )
        version = meta["tag_name"].removeprefix("v")
        name = bundled.rsplit("/", 1)[-1]
        asset = next((a for a in meta["assets"] if a["name"] == name), None)
        if not asset or meta.get("draft") or meta.get("prerelease"):
            raise ReleaseError("未找到适合当前系统的正式版本")
        url = asset["browser_download_url"]
        checksum = (asset.get("digest") or "").removeprefix("sha256:")
        if (
            url
            != "https://github.com/anomalyco/opencode/releases/download/v"
            + version
            + "/"
            + name
        ):
            raise ReleaseError("无法验证 OpenCode 发行地址")
    elif kind == "antigravity":
        key = platform_name.replace("-x64", "_amd64").replace("-arm64", "_arm64")
        meta = metadata(
            "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/"
            + key
            + ".json"
        )
        url, version, checksum = meta["url"], meta["version"], meta["sha512"]
        if not url.startswith(
            "https://storage.googleapis.com/antigravity-public/antigravity-cli/"
            + version
            + "-"
        ) or not url.endswith("/" + bundled.rsplit("/", 1)[1]):
            raise ReleaseError("无法验证 Antigravity 发行地址")
    else:
        raise ReleaseError("未找到官方更新来源")
    version_key(version)
    if not re.fullmatch("[a-f0-9]{%d}" % (64 if kind == "opencode" else 128), checksum):
        raise ReleaseError("官方未提供有效校验值，已停止更新")
    return dict(version=version, targets={platform_name: [url, checksum]})


def owned(path, kind):
    meta = marker(path.parent)
    if path != entry(path.parent, kind) or not (meta.is_symlink() or meta.exists()):
        return None
    for obj in (path.parent, meta, path):
        if obj.is_symlink() or not private(obj, 0o022):
            raise ReleaseError("安装目录归属或权限发生变化")
    if not meta.is_file() or meta.stat().st_size > 4096 or not path.is_file():
        raise ReleaseError("安装信息损坏")
    record = json.loads(meta.read_bytes())
    if (
        not isinstance(record, dict)
        or record.get("kind") != kind
        or record.get("entry") != digest(path)
        or not re.fullmatch(r"[a-f0-9]{64}(?:[a-f0-9]{64})?", record.get("archive", ""))
    ):
        raise ReleaseError("程序已被外部修改，已保留现有文件")
    version_key(record["version"])
    if path.parent.name not in (
        kind,
        kind + "-" + record.get("original", record["version"]),
    ):
        raise ReleaseError("无法验证原安装目录")
    return record


def current_agent(row):
    exe = folder(row["path"])
    if any(part.endswith(".app") for part in exe.parts):
        return dict(source="desktop", current=row["version"])
    marker_info = owned(exe, row["kind"])
    if marker_info and row["kind"] in NODE:
        modules = exe.parent / "node_modules"
        if modules.is_symlink() or (
            modules.exists() and (not modules.is_dir() or not private(modules, 0o022))
        ):
            raise ReleaseError("依赖目录已更改，已保留原目录")
        if (
            row["kind"] == "codex"
            and os.name != "nt"
            and not marker_info.get("bundledNode")
        ):
            link = exe.parent / ".panetide-node"
            if (
                not link.is_symlink()
                or not link.is_file()
                or (
                    "export PATH="
                    + shlex.quote(str(Path(os.readlink(link)).parent))
                    + ':"$PATH"'
                )
                not in exe.read_text().splitlines()
            ):
                raise ReleaseError("Node.js 路径已改变，请检查运行环境")
    actual = semver(exe)
    if not actual:
        raise ReleaseError("无法运行此程序，请检查路径或依赖")
    if marker_info and marker_info["version"] != actual:
        raise ReleaseError("当前程序版本与安装记录不符")
    return dict(source="managed" if marker_info else "external", current=actual)


def check_updates(rows, index):
    # Share one response per distribution for this click, including installations
    # of the same Agent in two different folders. No permanent update cache.
    results = {}
    with ThreadPoolExecutor(max_workers=3) as pool:
        releases = {}
        probes = [pool.submit(current_agent, row) for row in rows]
        for row, probe in zip(rows, probes):
            kind, key = row["kind"], row["key"]
            try:
                info = results[key] = probe.result()
                if info["source"] != "desktop" and kind not in releases:
                    releases[kind] = pool.submit(latest_release, index, kind)
            except (OSError, ValueError, SystemExit, KeyError, TypeError) as err:
                results[key] = dict(
                    error=str(err)
                    if isinstance(err, ReleaseError)
                    else "当前程序不可用，请检查路径"
                )
        for row in rows:
            info = results[row["key"]]
            if "error" in info or info["source"] == "desktop":
                continue
            try:
                newest = releases[row["kind"]].result()["version"]
                info.update(
                    latest=newest,
                    newer=version_key(newest) > version_key(info["current"]),
                )
            except (Exception, SystemExit) as err:
                info["error"] = (
                    str(err)
                    if isinstance(err, (ReleaseError, SystemExit))
                    else "无法核对官方版本，请稍后重试"
                )
    return results


def swap(a, b):
    # Both paths have been built on the same volume. An atomic exchange leaves
    # the last good package in place even when the target filesystem refuses it.
    if os.name == "nt":
        backup = b.parent / "previous"
        a.rename(backup)
        try:
            b.rename(a)
        except BaseException:
            backup.rename(a)
            raise
        try:
            backup.rename(b)
        except BaseException:
            a.rename(b)
            backup.rename(a)
            raise
        return
    libc = ctypes.CDLL(None, use_errno=True)
    x, y = os.fsencode(a), os.fsencode(b)
    if sys.platform == "darwin" and hasattr(libc, "renamex_np"):
        result = libc.renamex_np(x, y, 2)  # RENAME_SWAP
    elif sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        result = libc.renameat2(-100, x, -100, y, 2)  # AT_FDCWD, RENAME_EXCHANGE
    else:
        raise ReleaseError("当前系统不支持安全切换安装目录")
    if result:
        raise ReleaseError("无法切换版本 · " + os.strerror(ctypes.get_errno()))


def active_program(root):
    # Library updates must not replace code under a long-lived CLI. Inspect
    # locally within the target user; never return command lines to the UI.
    if os.name == "nt":
        # The desktop has already checked its own sessions. Windows also
        # prevents moving a mapped image, including a second app's launcher.
        return False
    result = launch(["ps", "-U", str(os.getuid()), "-ww", "-o", "command="], timeout=5)
    if result.returncode:
        raise ReleaseError("无法检查程序是否仍在使用")
    return any(os.fsencode(root) + b"/" in line for line in result.stdout.splitlines())


@contextlib.contextmanager
def installation_lock(root):
    if os.name == "nt":
        from pt_windows import locked

        with locked(root, 0):
            yield marker(root).stat()
    else:
        import fcntl

        with marker(root).open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield os.fstat(lock.fileno())


def replace_program(row, index, expected):
    kind = row["kind"]
    exe = folder(row["path"])
    root = exe.parent
    if current_agent(row)["source"] != "managed":
        raise ReleaseError("请使用原安装来源更新")
    with installation_lock(root) as acquired:
        old = owned(exe, kind)
        if not old or not os.path.samestat(acquired, marker(root).stat()):
            raise ReleaseError("程序已变更，请重新检查")
        if active_program(root):
            raise ReleaseError("此 Agent 仍在运行，请在任务结束后更新")
        release_info = latest_release(index, kind)
        if release_info["version"] != expected or version_key(expected) <= version_key(
            old["version"]
        ):
            raise ReleaseError("版本已变化，请重新检查更新")
        manifest = {**index, kind: release_info}
        with tempfile.TemporaryDirectory(
            prefix=".panetide-update-", dir=root.parent
        ) as tmp:
            stage = Path(tmp)
            node, npm = None, None
            if kind in NODE and (os.name == "nt" or old.get("bundledNode")):
                node = shutil.which("node")
                npm = node_package(node) or shutil.which("npm")
                if not usable_node(kind, node) or not npm:
                    raise ReleaseError("请使用完整安装包或配置 Node.js")
            elif kind in NODE:
                # Preserve the runtime chosen for this installation, even if
                # another valid Node is first on PATH during the update.
                with exe.open() as launcher:
                    launcher.readline()
                    export = launcher.readline().rstrip()
                if not export.startswith("export PATH=") or not export.endswith(
                    ':"$PATH"'
                ):
                    raise ReleaseError("无法识别原安装的运行环境")
                parts = shlex.split(
                    export.removeprefix("export PATH=").removesuffix(':"$PATH"')
                )
                if len(parts) != 1 or not Path(parts[0]).is_absolute():
                    raise ReleaseError("无法识别 Node.js 目录")
                node = str(Path(parts[0]) / "node")
                npm = node_package(node) or shutil.which(
                    "npm",
                    path=parts[0] + os.pathsep + os.environ.get("PATH", os.defpath),
                )
                if not usable_node(kind, node) or not npm:
                    raise ReleaseError(
                        "新版需要可用的 Node.js 和 npm，请先在设备详情中配置运行环境"
                    )
            candidate = publish(manifest, stage, kind, node, npm)
            fresh = candidate.parent
            info = json.loads(marker(fresh).read_bytes())
            info["original"] = old.get("original", old["version"])
            info["originalArchive"] = old.get("originalArchive", old["archive"])
            marker(fresh).write_text(json.dumps(info))
            # Unexpected top-level entries might be user data. Do not unlink them.
            accepted = {p.name for p in fresh.iterdir()}
            if kind in KEYS:
                key = root / ".provider-key"
                if key.is_symlink():
                    raise ReleaseError("授权文件无效")
                if key.exists():
                    if (
                        not key.is_file()
                        or not private(key, 0o077)
                        or key.stat().st_size > (4096 if os.name == "nt" else 1030)
                    ):
                        raise ReleaseError("请检查授权文件权限")
                    if os.name == "nt":
                        shutil.copyfile(key, fresh / key.name)
                    else:
                        os.link(key, fresh / key.name, follow_symlinks=False)
                    accepted.add(key.name)
            if any(p.name not in accepted for p in root.iterdir()):
                raise ReleaseError("安装目录含额外文件，已保留原目录")
            if active_program(root):
                raise ReleaseError("此 Agent 仍在运行，请在任务结束后更新")
            if (
                not os.path.samestat(acquired, marker(root).stat())
                or owned(exe, kind) != old
            ):
                raise ReleaseError("程序已变更，请重新检查")
            swap(root, fresh)
            try:
                if semver(exe) != expected or owned(exe, kind) != info:
                    raise ReleaseError("新版本验证失败，已恢复原版本")
            except BaseException:
                swap(root, fresh)
                raise
    return dict(
        current=expected, source="managed", latest=expected, newer=False, updated=True
    )


def uninstall_candidate(row, index, apply):
    kind = row["kind"]
    exe = folder(row["path"])
    root = exe.parent
    if root.resolve() != root or ".app/" in str(exe) or not marker(root).is_file():
        return False
    saved = owned(exe, kind)
    if not saved or not (
        saved.get("archive") == release(index, kind)[1]
        or saved.get("originalArchive") == release(index, kind)[1]
    ):
        return False

    def intact():
        if saved.get("inventory"):
            return package_inventory(root) == saved["inventory"]
        # Earlier standalone distributions only contained these two files.
        return {p.name for p in root.iterdir()} == {kind, marker(root).name}

    if not intact():
        return False
    if not apply:
        return True
    with installation_lock(root) as acquired:
        if active_program(root):
            raise ReleaseError("请先关闭正在使用该程序的对话")
        if (
            not os.path.samestat(acquired, marker(root).stat())
            or owned(exe, kind) != saved
            or not intact()
        ):
            raise ReleaseError("安装目录已变化，请重新检查")
        # Stage only this verified directory on its own volume. Runtime,
        # account configuration and other programs are always left in place.
        with tempfile.TemporaryDirectory(
            dir=root.parent, prefix=".panetide-remove-"
        ) as stage:
            root.rename(Path(stage) / kind)
    return True


def update_request(request, index):
    rows = request["rows"]
    if "uninstall" in request:
        if len(rows) != 1:
            raise ReleaseError("请选择要移除的程序")
        return uninstall_candidate(rows[0], index, request["uninstall"])
    if not request.get("version"):
        return check_updates(rows, index)
    if len(rows) != 1:
        raise ReleaseError("请选择要更新的程序")
    return {rows[0]["key"]: replace_program(rows[0], index, request["version"])}


def run_update(data):
    try:
        print(json.dumps(update_request(data["request"], data["releases"])))
    except (
        ReleaseError,
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.TimeoutExpired,
    ) as e:
        sys.exit(
            str(e)
            if isinstance(e, ReleaseError)
            else "无法核对或安装版本，原程序未切换"
        )
