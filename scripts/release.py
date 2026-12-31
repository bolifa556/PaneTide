#!/usr/bin/env python3
"""Publish prebuilt and signed PaneTide archives from a clean main branch."""

import argparse
import concurrent.futures
import gzip
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output"
REPO = "bolifa556/PaneTide"
API = f"repos/{REPO}"
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
TAG = "v" + VERSION
GH = shutil.which("gh") or str(Path.home() / ".local/bin/gh")


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def run(*cmd, **kwargs):
    return subprocess.check_output(cmd, cwd=ROOT, **kwargs).decode().strip()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def api(endpoint, method="GET", data=None, file=None):
    cmd = [GH, "api", "--hostname", "github.com", "--method", method, endpoint]
    if file:
        cmd += ["-H", "Content-Type: application/octet-stream", "--input", file]
    if data:
        cmd += ["--input", "-"]
    raw = run(
        *cmd,
        input=json.dumps(data).encode() if data else None,
        timeout=900 if file else 60,
    )
    return json.loads(raw) if raw else None


def verify_portable(archive, platform, folder):
    root = folder / platform
    root.mkdir()
    with zipfile.ZipFile(archive) as z:
        for name in ("bundle.json", "bundle.sig"):
            (root / name).write_bytes(z.read("PaneTide/resources/" + name))
        manifest = json.loads((root / "bundle.json").read_bytes())
        require(
            manifest["version"] == VERSION and manifest["target"] == platform,
            f"{platform} 版本或平台不一致",
        )
        files = {
            f.filename.removeprefix("PaneTide/"): sha(z.read(f))
            for f in z.infolist()
            if not f.is_dir()
            and f.filename
            not in ("PaneTide/resources/bundle.json", "PaneTide/resources/bundle.sig")
        }
        require(files == manifest["files"], f"{platform} 安装包文件与清单不一致")
        network = z.read("PaneTide/plugins/PaneTide-Network.ptplugin.gz")
        require(
            sha(gzip.decompress(network)) == manifest["network"], "网络组件校验失败"
        )
    return root / "bundle.json"


def preflight():
    require(re.fullmatch(r"\d+\.\d+\.\d+", VERSION), "请使用正式版版本号")
    require(
        json.loads((ROOT / "src-tauri/tauri.conf.json").read_text())["version"]
        == VERSION,
        "Tauri 版本不一致",
    )
    net = re.search(
        r'^version\s*=\s*"([^"]+)"',
        (ROOT / "network/Cargo.toml").read_text(),
        re.MULTILINE,
    )[1]
    prefix = f"PaneTide-{VERSION}-"
    platforms = ["Windows-x64", "Linux-x64", "macOS-arm64"]
    names = [prefix + p + ".zip" for p in platforms] + [
        f"PaneTide-Network-{net}.source.zip"
    ]
    assets = [OUT / (prefix + "macOS-NOTICES.txt")]
    for name in names:
        path, check = OUT / name, OUT / (name + ".sha256")
        require(
            check.read_text().split() == [sha(path.read_bytes()), name],
            f"{name} 摘要不一致",
        )
        assets.extend([path, check])
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        manifests = [
            verify_portable(OUT / (prefix + p + ".zip"), p, folder)
            for p in platforms[:2]
        ]
        verifier = folder / "verify"
        run("swiftc", "scripts/sign-portable.swift", "-o", verifier)
        run(verifier, "--verify", "src-tauri/src/platform/release.pub", *manifests)
        run("ditto", "-x", "-k", OUT / names[2], folder)
        app = folder / "PaneTide.app"
        run("codesign", "--verify", "--deep", "--strict", app)
        run(
            "codesign",
            "-d",
            "--extract-certificates=" + str(folder / "cert"),
            app,
            stderr=subprocess.DEVNULL,
        )
        pin = re.search(
            r"^expected=([a-f0-9]{64})$",
            (ROOT / "scripts/install-macos.command").read_text(),
            re.MULTILINE,
        )[1]
        require(sha((folder / "cert0").read_bytes()) == pin, "macOS 签名身份不一致")
        require(
            run(
                "plutil",
                "-extract",
                "CFBundleShortVersionString",
                "raw",
                app / "Contents/Info.plist",
            )
            == VERSION,
            "macOS 版本不一致",
        )
    return {
        p.name: (p.stat().st_size, "sha256:" + sha(p.read_bytes()), "uploaded")
        for p in assets
    }


def identity(asset):
    return asset["size"], asset.get("digest"), asset["state"]


def upload(release_id, name, expected):
    endpoint = f"{API}/releases/{release_id}/assets"
    for attempt in range(4):
        try:
            existing = next((x for x in api(endpoint) if x["name"] == name), None)
            if existing and identity(existing) == expected:
                print("已核对", name, flush=True)
                return
            if existing:
                # GitHub may leave an empty starter after an interrupted transfer.
                require(
                    existing["state"] == "starter"
                    and not existing["size"]
                    and api(f"{API}/releases/{release_id}")["draft"],
                    f"{name} 存在不同的同名文件，已停止覆盖",
                )
                api(f"{API}/releases/assets/{existing['id']}", "DELETE")
            item = api(
                f"https://uploads.github.com/{endpoint}?name={name}",
                "POST",
                file=OUT / name,
            )
            require(identity(item) == expected, f"{name} 上传后校验失败")
            print("已上传", name, flush=True)
            return
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            if attempt == 3:
                raise
            time.sleep(3 * 2**attempt)


def publish(expected):
    require(
        run("git", "branch", "--show-current") == "main"
        and not run("git", "status", "--porcelain"),
        "请先在 main 提交本次改动",
    )
    require(
        run("git", "remote", "get-url", "--push", "origin")
        == f"git@github.com:{REPO}.git",
        "请核对 origin",
    )
    require(api(API)["permissions"]["push"], "当前 GitHub 账号没有发布权限")
    title, body = (
        (ROOT / f"docs/{VERSION}/RELEASE.md").read_text().strip().split("\n", 1)
    )
    require(VERSION in title, "发布说明版本不一致")
    readme = (ROOT / "README.md").read_text()
    require(f"/download/{TAG}/" in readme, "请先更新 README 下载链接")
    body += (
        "\n"
        + readme.split("## 下载 " + VERSION + "\n", 1)[1].split("\n将整个压缩包", 1)[0]
    )
    commit = run("git", "rev-parse", "HEAD")
    if run("git", "tag", "--list", TAG):
        require(run("git", "rev-list", "-1", TAG) == commit, "标签已指向其他提交")
    else:
        run("git", "tag", TAG, commit)
    run(
        "git",
        "push",
        "--atomic",
        "origin",
        commit + ":refs/heads/main",
        "refs/tags/" + TAG,
    )
    release = next(
        (r for r in api(API + "/releases?per_page=100") if r["tag_name"] == TAG), None
    )
    if not release:
        release = api(
            API + "/releases",
            "POST",
            {"tag_name": TAG, "name": title, "body": body.strip(), "draft": True},
        )
    endpoint = f"{API}/releases/{release['id']}"
    if release["draft"]:
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            tasks = [
                pool.submit(upload, release["id"], name, value)
                for name, value in sorted(expected.items(), key=lambda x: -x[1][0])
            ]
            for task in concurrent.futures.as_completed(tasks):
                task.result()
    release = api(endpoint)
    require(
        {a["name"]: identity(a) for a in release["assets"]} == expected,
        "附件不完整或内容不一致",
    )
    require(api(f"{API}/git/ref/tags/{TAG}")["object"]["sha"] == commit, "标签已改变")
    if release["draft"]:
        require(
            release["tag_name"] == TAG and release["name"] == title,
            "请核对草稿标题及标签",
        )
        release = api(
            endpoint,
            "PATCH",
            {"draft": False, "prerelease": False, "make_latest": "true"},
        )
    require(not release["draft"] and not release["prerelease"], "请核对发布状态")
    print(release["html_url"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="仅验证本地文件")
    args = parser.parse_args()
    files = preflight()
    print(TAG, len(files), "个附件校验通过", flush=True)
    if not args.check:
        publish(files)
