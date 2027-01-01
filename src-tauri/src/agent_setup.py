"""Run once inside the selected runtime. Only the app supplies the signed-off release list."""

import hashlib
import http.client
import json
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

PT_AGENTS = globals().get("PT_AGENTS") or json.loads(
    Path(__file__).with_name("agent-registry.json").read_text()
)
NODE = tuple(k for k, spec in PT_AGENTS.items() if spec.get("runtime") == "node")
AGENTS = tuple(PT_AGENTS)


class ReleaseError(ValueError):
    pass


def version_key(label):
    match = re.fullmatch(
        r"v?(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?(?:\+[a-zA-Z0-9.-]+)?", label or ""
    )
    if not match or len(label) > 96:
        raise ReleaseError("无法识别版本，请查看官方发布说明")
    pre = match.group(4)
    return (
        *map(int, match.groups()[:3]),
        not pre,
        tuple((0, int(p)) if p.isdigit() else (1, p) for p in (pre or "").split(".")),
    )


def target_key():
    machine = platform.machine().lower()
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}.get(machine, machine)
    return platform.system().lower() + "-" + arch


def folder(raw):
    p = Path(raw)
    if (
        not p.is_absolute()
        or ".." in p.parts
        or p == p.parent
        or any(ord(c) < 32 or ord(c) == 127 for c in raw)
        or (":" in raw[len(p.drive) :] if os.name == "nt" else ":" in raw)
        or (
            os.name == "nt"
            and (
                p.drive.startswith("\\\\")
                or any(os.path.isreserved(part) for part in p.parts[1:])
            )
        )
    ):
        sys.exit("请选择有效的绝对目录，路径中不能含冒号或控制字符")
    return p


def private(path, mask=0):
    if os.name == "nt":
        from pt_windows import check_private

        try:
            check_private(path)
            return True
        except OSError:
            return False
    meta = path.stat()
    return meta.st_uid == os.getuid() and not meta.st_mode & mask


def node_package(node):
    if not node:
        return None
    archive = Path(node).with_name("npm.zip")
    if (
        archive.is_file()
        and not archive.is_symlink()
        and archive.parent.name == "node"
        and archive.parent.parent.name == "runtime"
    ):
        return str(archive)
    return None


def launch(args, *, env=None, timeout=16, cwd=None):
    return subprocess.run(
        args,
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=timeout,
        env=env,
        cwd=cwd,
    )


def semver(executable):
    try:
        r = launch([executable, "--version"])
        if not r.returncode:
            v = re.search(rb"\b(?:v)?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)", r.stdout[:512])
            if v:
                return v[1].decode()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return ""


def usable_node(kind, node):
    if not node:
        return False
    v = semver(node)
    if not v:
        return False
    major, minor, patch = map(int, re.split("[.+-]", v)[:3])
    if kind == "dsh":
        return (major == 24 and (minor, patch) >= (22, 3)) or (major, minor, patch) >= (
            26,
            13,
            1,
        )
    return (major, minor) >= ((20, 9) if kind == "qoder" else (18, 0))


def digest(path, length=64):
    h = hashlib.sha256() if length == 64 else hashlib.sha512()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(256 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def package_inventory(root):
    # Record a single fingerprint rather than a second copy of the file list.
    # Never follow package symlinks. A new user file makes uninstall ineligible.
    value = hashlib.sha256()

    def walk(path):
        for p in sorted(path.iterdir()):
            if p == marker(root):
                continue
            info = p.lstat()
            if (
                os.name != "nt"
                and info.st_uid != os.getuid()
                or os.name == "nt"
                and p.is_junction()
            ):
                raise ValueError
            if p.is_symlink():
                item = ["link", os.readlink(p)]
            elif p.is_file():
                item = ["file", info.st_size, info.st_mtime_ns]
            elif p.is_dir() and not os.path.ismount(p):
                item = ["dir"]
            else:
                raise ValueError
            value.update(json.dumps([str(p.relative_to(root)), item]).encode() + b"\n")
            if item == ["dir"]:
                walk(p)

    walk(root)
    return value.hexdigest()


def release(index, name):
    row = index[name]["targets"]
    item = row.get(target_key(), row.get("any"))
    if item is None or target_key() not in index["node"]["targets"]:
        sys.exit("此系统或处理器暂无可用安装包，请关联已有程序")
    return item


_report = False


def progress(stage, component, **detail):
    if _report:
        print(
            "PT_PROGRESS "
            + json.dumps({"stage": stage, "component": component, **detail}),
            flush=True,
        )


def fetch(command, name, archive):
    if not _report:
        return launch(command, timeout=630)
    header = archive.with_suffix(".headers")
    command[2:2] = ["--dump-header", str(header)]
    started = time.monotonic()
    with subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as p:
        try:
            while p.poll() is None:
                elapsed = time.monotonic() - started
                if elapsed >= 630:
                    raise subprocess.TimeoutExpired(command, 630)
                size = archive.stat().st_size if archive.is_file() else 0
                total = 0
                if header.is_file() and header.stat().st_size < 131072:
                    last = header.read_bytes().split(b"HTTP/")[-1]
                    length = re.search(rb"(?im)^content-length:\s*(\d{1,16})", last)
                    if length:
                        total = int(length[1])
                progress(
                    "download",
                    name,
                    bytes=size,
                    total=total,
                    speed=int(size / max(elapsed, 0.01)),
                )
                try:
                    p.wait(0.32)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()
        return p


def download(index, name, archive):
    url, expected = release(index, name)
    host = urlsplit(url).hostname
    if not shutil.which("curl"):
        sys.exit("运行环境缺少 curl，无法下载程序")
    command = [
        "curl",
        "-q",
        "-fsSL",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--connect-timeout",
        "15",
        "--max-time",
        "300",
        "--retry",
        "1",
        "--output",
        archive,
        url,
    ]
    result = fetch(command.copy(), name, archive)
    if result.returncode in (16, 92):
        # Some proxies terminate an HTTP/2 stream midway. Keep HTTPS and
        # the same pinned archive and retry this transport failure once.
        archive.unlink(missing_ok=True)
        result = fetch([*command[:2], "--http1.1", *command[2:]], name, archive)
    if result.returncode:
        why = {
            6: "域名解析失败",
            7: "无法连接",
            22: "安装包不可用",
            23: "写入失败，请检查磁盘空间",
            16: "传输协议错误，请检查代理设置",
            92: "下载被中断，请检查网络或代理",
            28: "下载超时",
            35: "建立安全连接失败",
            60: "证书验证失败",
        }.get(result.returncode, "下载失败")
        sys.exit(f"{host} · {why}（curl {result.returncode}）")
    progress("verify", name)
    if digest(archive, len(expected)) != expected:
        sys.exit("安装包校验失败，已取消安装")


def unpack(archive, root, strip=False, kind=None):
    if os.name == "nt" and kind == "antigravity":
        shutil.copyfile(archive, root / "antigravity.exe")
    elif zipfile.is_zipfile(archive) and kind == "node":
        with zipfile.ZipFile(archive) as z:
            for info in z.infolist():
                parts = info.filename.split("/")[1:]
                if not parts or info.is_dir():
                    continue
                if any(v in ("", ".", "..") or "\\" in v or ":" in v for v in parts):
                    raise ValueError("环境压缩包路径无效")
                path = root.joinpath(*parts)
                path.parent.mkdir(parents=True, exist_ok=True)
                with z.open(info) as src, path.open("xb") as dest:
                    shutil.copyfileobj(src, dest)
    elif zipfile.is_zipfile(archive):
        file = entry(root, "opencode")
        with (
            zipfile.ZipFile(archive) as z,
            z.open(file.name) as src,
            file.open("xb") as dst,
        ):
            shutil.copyfileobj(src, dst)
        file.chmod(0o700)
    else:
        args = ["tar", "-xf", archive, "-C", root]
        if strip:
            args.append("--strip-components=1")
        if launch(args, timeout=70).returncode:
            sys.exit("无法解压安装包，请检查磁盘空间与 tar 版本")


def npm_install(binary, node, archive, root, cache, kind):
    # Separate npm config/cache. Package lifecycle scripts never run.
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.lower().startswith(("npm_", "node_"))
    }
    env["PATH"] = str(Path(node).parent) + os.pathsep + env.get("PATH", os.defpath)
    env["npm_config_userconfig"] = os.devnull
    env["npm_config_globalconfig"] = str(cache / "config")
    env["npm_config_cache"] = str(cache)
    env["npm_config_update_notifier"] = "false"
    run = [binary]
    if Path(binary).name == "npm.zip":
        # The portable bundle keeps npm compressed until an explicit install.
        with zipfile.ZipFile(binary) as archive_file:
            archive_file.extractall(cache / "npm")
        run = [node, cache / "npm/bin/npm-cli.js"]
    log = cache / "result"
    with log.open("wb") as f:
        proc = subprocess.run(
            [
                *run,
                "install",
                "--prefix",
                root,
                "--no-save",
                "--no-package-lock",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--fetch-retries=1",
                "--registry=https://registry.npmjs.org",
                archive,
            ],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=f,
            stderr=f,
            env=env,
            cwd=root,
            timeout=480,
        )
    if proc.returncode:
        with log.open("rb") as stream:
            reason = re.search(
                rb"(?:error|ERR!) code ([A-Z0-9_]{1,40})", stream.read(65536)
            )
        code = reason[1].decode() if reason else str(proc.returncode)
        sys.exit(f"npm 安装失败（{code}），请检查网络与磁盘空间")
    binary_name = "qoderclicn" if kind == "qoder" else kind
    if not (root / "node_modules" / ".bin" / binary_name).is_file():
        sys.exit("安装包未提供预期的程序入口")
    return "node_modules/.bin/" + binary_name


def describe(root, kind, index):
    # An Agent keeps the same path and registration across manual updates.
    # Node is a shared dependency with explicit version compatibility.
    if kind == "node":
        return root / ("node-" + index[kind]["version"])
    return root / kind


def marker(path):
    return path / ".panetide-install.json"


def entry(path, kind):
    if os.name == "nt":
        return path / (kind + ".exe")
    return path / "bin/node" if kind == "node" else path / kind


class Occupied(Exception):
    """Routable picker error. Never overwrite an unknown program or dependency."""


def checked(index, path, kind):
    if not path.is_symlink() and not path.exists():
        return False
    label = str(path)

    def conflict():
        raise Occupied("目录已存在或内容有变，请另选位置 · " + label)

    meta, exe = marker(path), entry(path, kind)
    if path.is_symlink() or not path.is_dir() or not private(path):
        conflict()
    if any(p.is_symlink() or not p.is_file() or not private(p) for p in (meta, exe)):
        conflict()
    try:
        saved = json.loads(meta.read_bytes()) if meta.stat().st_size < 4096 else {}
        if not isinstance(saved, dict) or saved.get("kind") != kind:
            conflict()
        expected = index[kind]["version"]
        checksum = release(index, kind)[1]
        version = saved.get("version")
        pinned = version == expected and saved.get("archive") == checksum
        if "original" in saved:
            # A later PaneTide release may now pin the exact version and digest
            # installed by a manual update. Otherwise require its original pin.
            if kind not in AGENTS or any(
                not private(p, 0o022) for p in (meta, path, exe)
            ):
                conflict()
            if not pinned and (
                saved["original"] != expected
                or saved.get("originalArchive") != checksum
                or not isinstance(version, str)
                or version_key(version) <= version_key(expected)
                or not re.fullmatch(
                    r"[0-9a-f]{64}(?:[0-9a-f]{64})?", saved.get("archive", "")
                )
            ):
                conflict()
        elif not pinned:
            conflict()
        if saved.get("entry") != digest(exe):
            conflict()
    except (ValueError, TypeError):
        conflict()
    if semver(exe) != version:
        raise Occupied("已有程序无法运行，请检查依赖或另选位置 · " + label)
    return version


def publish(index, parent, kind, node=None, npm=None):
    # Multiple SSH logins can target the same managed runtime. Lock the
    # directory itself, then recheck the manifest before downloading.
    if kind != "node":
        return install(index, parent, kind, node, npm)
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name == "nt":
        from pt_windows import locked

        with locked(parent):
            return install(index, parent, kind, node, npm)
    import fcntl

    fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return install(index, parent, kind, node, npm)
    finally:
        os.close(fd)


def install(index, parent, kind, node, npm):
    final = describe(parent, kind, index)
    version = index[kind]["version"]
    if checked(index, final, kind):
        return entry(final, kind)
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        sys.exit("目录不可写 · " + str(parent))
    with tempfile.TemporaryDirectory(prefix=".panetide-", dir=parent) as scratch:
        stage = Path(scratch)
        archive = stage / "package.tgz"
        work = stage / "install"
        work.mkdir(mode=0o700)
        download(index, kind, archive)
        progress("configure" if kind == "node" else "install", kind)
        exe = entry(work, kind)
        if kind in NODE:
            rel = npm_install(npm, node, archive, work, stage, kind)
            bundled = bool(node_package(node))
            if os.name == "nt":
                launcher = Path(sys.executable).parents[1] / "pt-channel.exe"
                shutil.copyfile(launcher, exe)
            else:
                # An absolute Node path also works for apps opened from Finder.
                secret = ""
                if kind in KEYS:
                    var = KEYS[kind]
                    secret = (
                        'f="$(dirname "$0")/.provider-key"\n'
                        'if [ -f "$f" ] && [ ! -L "$f" ]; then\n'
                        f'  IFS= read -r {var} < "$f" || exit 1\n  export {var}\nfi\n'
                    )
                # A portable installation can move after the Agent has been
                # downloaded. PaneTide adds its current runtime to PATH on launch.
                prefix = (
                    ""
                    if bundled
                    else "export PATH="
                    + shlex.quote(str(Path(node).parent))
                    + ':"$PATH"\n'
                )
                runner = (
                    "#!/bin/sh\n"
                    + prefix
                    + secret
                    + 'exec "$(dirname "$0")/'
                    + rel
                    + '" "$@"\n'
                )
                exe.write_text(runner)
                if kind == "codex" and not bundled:
                    (work / ".panetide-node").symlink_to(node)
        else:
            unpack(archive, work, kind in ("node", "claude"), kind=kind)
        if exe.is_symlink() or not exe.is_file():
            sys.exit("未找到安装包中的可执行程序")
        exe.chmod(0o700)
        progress("validate", kind)
        if semver(exe) != version:
            sys.exit("程序自检失败，请确认目录允许执行、架构及系统版本受支持")
        marker(work).write_text(
            json.dumps(
                {
                    "kind": kind,
                    "version": version,
                    "archive": release(index, kind)[1],
                    "entry": digest(exe),
                    **({"bundledNode": True} if kind in NODE and bundled else {}),
                    **(
                        {"inventory": package_inventory(work)} if kind != "node" else {}
                    ),
                }
            )
        )
        if final.exists() or final.is_symlink():
            sys.exit("安装目录已被占用，请重试")
        work.rename(final)
    return entry(final, kind)


def plan(request, index):
    kind = request["kind"]
    if kind not in AGENTS:
        sys.exit("不支持此 Agent")
    release(index, kind)
    base = folder(request.get("base") or str(Path.home() / ".panetide"))
    parent = folder(request.get("directory") or str(base / "agents"))
    env = folder(request.get("environment") or str(base / "environment"))
    final = describe(parent, kind, index)
    runtime = describe(env, "node", index)
    node, npm = None, None
    missing = []
    conflict = None
    conflict_target = None
    try:
        existing = checked(index, final, kind)
    except Occupied as e:
        existing = False
        conflict = str(e)
        conflict_target = "directory"
    if kind in NODE and not existing:
        node = shutil.which("node")
        bundled = node_package(node)
        npm = bundled or shutil.which("npm")
        if not usable_node(kind, node) or not npm or (not bundled and not semver(npm)):
            try:
                if checked(index, runtime, "node"):
                    node, npm = (
                        str(entry(runtime, "node")),
                        str(runtime / ("npm.cmd" if os.name == "nt" else "bin/npm")),
                    )
                    if not Path(npm).is_file():
                        raise Occupied("环境中的 npm 不可用，请另选目录")
                else:
                    node = None
            except Occupied as e:
                node = None
                if not conflict:
                    conflict = str(e)
                    conflict_target = "environment"
            if not node:
                missing.append("Node.js " + index["node"]["version"] + " 与 npm")
    return (
        {
            "kind": kind,
            "version": existing or index[kind]["version"],
            "directory": str(parent),
            "environment": str(env),
            "programPath": str(entry(final, kind)),
            "environmentPath": str(runtime),
            "home": str(Path.home()),
            "missing": missing,
            "installed": bool(existing),
            "conflict": conflict,
            "conflictTarget": conflict_target,
        },
        node,
        npm,
    )


KEYS = {k: spec["keyEnv"] for k, spec in PT_AGENTS.items() if "keyEnv" in spec}


def check_key(kind, key):
    # Only the provider’s fixed HTTPS origin. Never follow redirects.
    if not isinstance(key, str) or not re.fullmatch("[!-~]{8,1024}", key):
        sys.exit("请检查 API Key 格式")
    if kind == "dsh":
        host, path, headers = (
            "api.deepseek.com",
            "/models",
            {"Authorization": "Bearer " + key},
        )
    else:
        sys.exit("此程序不支持密钥授权")
    conn = http.client.HTTPSConnection(host, timeout=15)
    try:
        conn.request("GET", path, headers=headers)
        response = conn.getresponse()
        if response.status in (400, 401, 403):
            sys.exit("服务商拒绝了密钥，请检查密钥与访问权限")
        if response.status != 200:
            sys.exit(f"密钥验证失败 · {host} 返回 {response.status}")
        data = json.loads(response.read(1048576))
        if not isinstance(data, dict) or not isinstance(data.get("data"), list):
            sys.exit("未能确认服务商授权")
    except (OSError, ValueError, http.client.HTTPException):
        sys.exit("无法连接 " + host + " 验证密钥")
    finally:
        conn.close()


def login_status(kind, exe, secret=None):
    if kind in KEYS:
        path = exe.parent / ".provider-key"
        if secret is not None:
            if path.is_symlink() or path.exists():
                sys.exit("此安装已有密钥，请重新检查配置或另选安装位置")
            check_key(kind, secret)
            if os.name == "nt":
                from pt_windows import protect

                blob = protect(secret.encode())
                with path.open("xb") as keyfile:
                    keyfile.write(blob)
                return True
            if exe.parent.stat().st_mode & 0o077:
                sys.exit("此目录允许其他用户访问，请选择私有目录")
            with tempfile.NamedTemporaryFile(dir=exe.parent, mode="w") as keyfile:
                keyfile.write(secret + "\n")
                keyfile.flush()
                if os.stat(keyfile.name).st_mode & 0o077:
                    sys.exit("此磁盘不支持保护密钥，请选择私有目录")
                os.link(keyfile.name, path)
            return True
        return (
            not path.is_symlink()
            and path.is_file()
            and private(path, 0o077)
            and 8 < path.stat().st_size < (4096 if os.name == "nt" else 1030)
        )
    r = launch([exe, *PT_AGENTS[kind]["status"]], cwd=Path.home(), timeout=24)
    if r.returncode:
        return False
    if kind in ("qoder", "claude"):
        try:
            status = json.loads(r.stdout)
            return (
                isinstance(status, dict)
                and status.get("loggedIn" if kind == "claude" else "logged_in") is True
            )
        except ValueError:
            return False
    if kind == "opencode":
        try:
            providers = json.loads(r.stdout)
        except ValueError:
            return False
        return isinstance(providers, list) and any(
            isinstance(link, dict) and bool(link.get("id"))
            for provider in providers
            if isinstance(provider, dict)
            and isinstance(provider.get("connections"), list)
            for link in provider["connections"]
        )
    return True


def ensure_node(request, index):
    base = folder(request.get("base") or str(Path.home() / ".panetide"))
    parent = folder(request["environment"])
    tools = base / "toolchain"
    if base.is_symlink() or tools.is_symlink():
        sys.exit("PaneTide 环境目录无效")
    tools.mkdir(mode=0o700, parents=True, exist_ok=True)
    node = publish(index, parent, "node")
    for binary in (node, node.with_name("npm")):
        link = tools / binary.name
        if (
            link.is_symlink()
            and not link.exists()
            and re.fullmatch(r".+/node-[0-9.]+/bin/(node|npm)", os.readlink(link))
        ):
            link.unlink()
        if not link.is_symlink() and not link.exists():
            try:
                link.symlink_to(binary)
            except FileExistsError:
                pass
        if not link.is_symlink() or os.readlink(link) != str(binary):
            sys.exit("已有其他 Node.js 环境，请重新检测")
    return {"ready": True}


def run(request, index):
    if request["action"] == "node":
        return ensure_node(request, index)
    info, node, npm = plan(request, index)
    if request["action"] == "plan":
        return info
    if info["conflict"]:
        sys.exit(info["conflict"])
    if request["action"] in ("status", "credential"):
        if not info["installed"]:
            sys.exit("请先完成程序安装")
        key = request.get("secret") if request["action"] == "credential" else None
        return {
            "authorized": login_status(info["kind"], Path(info["programPath"]), key)
        }
    if request["action"] != "install":
        sys.exit("不支持的安装操作")
    if not request.get("directory"):
        sys.exit("请先选择安装位置")
    if info["missing"]:
        if not request.get("environment"):
            sys.exit("检测到缺少依赖，请选择环境位置")
        node = publish(index, Path(info["environment"]), "node")
        npm = node.with_name("npm.cmd" if os.name == "nt" else "npm")
    publish(index, Path(info["directory"]), info["kind"], node, npm)
    info.update(installed=True, missing=[])
    return info


if __name__ == "__main__":
    os.umask(0o077)
    try:
        data = json.load(sys.stdin)
        _report = data.get("progress") is True
        if "run_update" in globals():
            globals()["run_update"](data)
        else:
            print(json.dumps(run(data["request"], data["releases"])))
    except Occupied as e:
        sys.exit(str(e))
    except subprocess.TimeoutExpired:
        sys.exit("安装超时，请检查目标设备的网络连接")
    except OSError as e:
        sys.exit(f"无法写入或运行程序 · {e.filename or ''} · {e.strerror}")
