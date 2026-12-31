"""Stage, replace and roll back only files owned by a verified PaneTide release."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import time
import zipfile

MANIFEST = "resources/bundle.json"
SIGNATURE = "resources/bundle.sig"
APP = "PaneTide.exe" if os.name == "nt" else "PaneTide"


def regular(root, name):
    path = root
    for part in name.split("/"):
        if (
            not part
            or part in (".", "..")
            or ":" in part
            or "\\" in part
            or part.endswith((" ", "."))
            or not part.isascii()
            or not part.isprintable()
            or (os.name == "nt" and os.path.isreserved(part))
        ):
            raise ValueError("更新包包含无效路径")
        path = path / part
        if path.is_symlink() or (os.name == "nt" and path.is_junction()):
            raise ValueError("目标目录含链接，请先移出链接后重试")
    return path


def unpack(stage):
    # Even an untrusted download can only create bounded regular files in a
    # fresh staging tree. The parent validates the signed manifest and every
    # file before starting an installer or importing any downloaded component.
    dest = stage / "next"
    dest.mkdir(mode=0o700)
    with zipfile.ZipFile(stage / "package.zip") as pack:
        rows = pack.infolist()
        if len(rows) > 1024 or sum(it.file_size for it in rows) > 768 * 1024**2:
            raise ValueError("安装包大小异常")
        for it in rows:
            if (
                not it.filename.startswith("PaneTide/")
                or it.orig_filename != it.filename
                or it.flag_bits & 1
                or stat.S_ISLNK(it.external_attr >> 16)
            ):
                raise ValueError("安装包结构异常")
            if it.is_dir():
                continue
            item = it.filename[len("PaneTide/") :]
            path = regular(dest, item)
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with pack.open(it) as source, path.open("xb") as out:
                shutil.copyfileobj(source, out, 262144)
            if os.name != "nt":
                path.chmod(
                    0o755
                    if item in (APP, "runtime/node/node", "runtime/bin/curl")
                    else 0o644
                )


def inventory(root):
    doc = json.loads(regular(root, MANIFEST).read_bytes())
    entries = dict(doc["files"])
    for key in (MANIFEST, SIGNATURE):
        entries[key] = digest(regular(root, key))
    return entries


def digest(path):
    with path.open("rb") as f:
        h = hashlib.sha256()
        for chunk in iter(lambda: f.read(262144), b""):
            h.update(chunk)
        return h.hexdigest()


def validate(old, new, root, incoming):
    for name, expected in new.items():
        staged = regular(incoming, name)
        if not staged.is_file() or digest(staged) != expected:
            raise ValueError("更新文件校验失败")
        target = regular(root, name)
        if name not in old and target.exists():
            raise ValueError("同名用户文件已保留，无法更新")
    for name, expected in old.items():
        target = regular(root, name)
        if not target.is_file() or digest(target) != expected:
            raise ValueError("已安装的程序文件有变化，已保留原版本")


def alive(pid):
    if os.name == "nt":
        import ctypes

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.OpenProcess.restype = ctypes.c_void_p
        h = k.OpenProcess(0x00100000, False, pid)
        if not h:
            return ctypes.get_last_error() != 87
        try:
            return k.WaitForSingleObject(ctypes.c_void_p(h), 0) != 0
        finally:
            k.CloseHandle(ctypes.c_void_p(h))
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A launcher may not have reaped the exited GUI yet. It has no files
    # open in that state, even though kill(pid, 0) still succeeds.
    if sys.platform.startswith("linux"):
        try:
            return (
                Path(f"/proc/{pid}/stat").read_bytes().rsplit(b") ", 1)[-1][:1] != b"Z"
            )
        except FileNotFoundError:
            return False
        except OSError:
            pass
    return True


def move(a, b):
    b.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    for i in range(60):
        try:
            if b.exists() or b.is_symlink():
                raise ValueError("更新位置有重名文件")
            a.rename(b)
            return
        except PermissionError:
            if i == 59:
                raise
            time.sleep(0.1)


def launch(root, flag):
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        not in (
            "WEBVIEW2_USER_DATA_FOLDER",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
            "PYTHONPATH",
            "PYTHONHOME",
        )
    }
    return subprocess.Popen(
        [str(root / APP), flag],
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.name != "nt",
    )


def switch(stage, version, pid, token):
    root = stage.parent
    incoming = stage / "next"
    backup = stage / "backup"
    old, new = inventory(root), inventory(incoming)
    validate(old, new, root, incoming)
    names = sorted(n for n in set(old) | set(new) if old.get(n) != new.get(n))
    if not names:
        raise ValueError("未发现需要替换的程序文件")
    backup.mkdir(mode=0o700)
    with (stage / "prepared").open("x") as f:
        f.write(version)
    deadline = time.monotonic() + 60
    while alive(pid):
        if time.monotonic() > deadline:
            raise ValueError("原程序尚未退出")
        time.sleep(0.1)
    saved = []
    placed = []
    child = None
    try:
        validate(old, new, root, incoming)
        for name in names:
            if name in old:
                move(regular(root, name), regular(backup, name))
                saved.append(name)
            if name in new:
                move(regular(incoming, name), regular(root, name))
                placed.append(name)
        child = launch(root, "--panetide-update=" + token)
        until = time.monotonic() + 65
        while time.monotonic() < until:
            if (stage / "healthy").exists() and (
                stage / "healthy"
            ).read_text() == version:
                (stage / "complete").write_text(token)
                return
            if child.poll() is not None:
                break
            time.sleep(0.2)
        raise ValueError("新版本启动未完成")
    except BaseException:
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        for name in reversed(placed):
            move(regular(root, name), regular(incoming, name))
        for name in reversed(saved):
            move(regular(backup, name), regular(root, name))
        (stage / "complete").write_text(token)
        launch(root, "--panetide-rollback=" + token)
        raise


if __name__ == "__main__":
    op, folder, version, parent, token = sys.argv[1:]
    stage = Path(folder)
    if (
        not stage.is_absolute()
        or stage.name != ".panetide-update-" + token
        or stage.is_symlink()
    ):
        sys.exit("更新目录无效")
    try:
        if op == "stage":
            unpack(stage)
        elif op == "apply":
            switch(stage, version, int(parent), token)
        else:
            sys.exit("更新操作无效")
    except ValueError as e:
        sys.exit(str(e))
    except (OSError, zipfile.BadZipFile):
        sys.exit("请检查安装目录写入权限、磁盘空间及程序占用")
