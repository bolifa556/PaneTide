"""Prepare on Ubuntu, review and sign the exact file manifest on the release host."""

import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
TARGETS = {
    "Linux-x64": "x86_64-unknown-linux-gnu",
    "Windows-x64": "x86_64-pc-windows-gnu",
}
NODE = "24.24.0"
ARCHIVES = {
    f"node-v{NODE}-linux-x64.tar.xz": "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
    f"node-v{NODE}-win-x64.zip": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
    "python-3.14.11-embed-amd64.zip": "52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964",
    "WebView2SDK.zip": "56c9f26bdd07916a2d1949fb58a5c7e434dfa1173577dca879206050c4e718db",
    "refs-net48.zip": "8a7e348538e7eb91351696911689f49e3d4f63f8bab517432bbe159b8b1104a2",
}
SOURCES = {
    f"node-v{NODE}-linux-x64.tar.xz": f"https://nodejs.org/dist/v{NODE}/node-v{NODE}-linux-x64.tar.xz",
    f"node-v{NODE}-win-x64.zip": f"https://nodejs.org/dist/v{NODE}/node-v{NODE}-win-x64.zip",
    "WebView2SDK.zip": "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3800.47/microsoft.web.webview2.1.0.3800.47.nupkg",
    "refs-net48.zip": "https://api.nuget.org/v3-flatcontainer/microsoft.netframework.referenceassemblies.net48/1.0.3/microsoft.netframework.referenceassemblies.net48.1.0.3.nupkg",
    "python-3.14.11-embed-amd64.zip": "https://www.python.org/ftp/python/3.14.11/python-3.14.11-embed-amd64.zip",
}


def fetch(args, folder):
    import tempfile

    args.tools.mkdir(parents=True, exist_ok=True)
    for name, url in SOURCES.items():
        if (args.target == "Linux-x64") != ("-linux-" in name):
            continue
        path = args.tools / name
        if not path.exists():
            with tempfile.TemporaryDirectory(dir=args.tools) as tmp:
                destination = Path(tmp) / name
                subprocess.run(
                    [
                        "curl",
                        "--disable",
                        "-fsSL",
                        "--proto",
                        "=https",
                        "--proto-redir",
                        "=https",
                        "--retry",
                        "2",
                        "--max-time",
                        "1800",
                        "-o",
                        destination,
                        url,
                    ],
                    check=True,
                )
                checked(Path(tmp), name)
                destination.replace(path)
        checked(args.tools, name)
        print("verified", name)


EXECUTABLES = {"PaneTide", "runtime/node/node", "runtime/bin/curl"}


def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as file:
        for data in iter(lambda: file.read(262144), b""):
            h.update(data)
    return h.hexdigest()


def checked(tools, name):
    path = tools / name
    if sha(path) != ARCHIVES[name]:
        raise ValueError("Unexpected download: " + name)
    return path


def checked_member(name):
    if not name or any(
        part in ("", ".", "..") or ":" in part or "\\" in part
        for part in name.split("/")
    ):
        raise ValueError("Invalid file name")
    return name


def payload(folder):
    for path in sorted(folder.rglob("*")):
        if path.is_symlink():
            raise ValueError("Symbolic links are not portable")
        if path.is_file():
            name = checked_member(path.relative_to(folder).as_posix())
            if name.startswith(".") or "/._" in name or name.endswith(".pyc"):
                raise ValueError("Unexpected generated data")
            yield name, path


def entry(z, name, contents, mode=0o644, compressed=True):
    info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | mode) << 16
    z.writestr(
        info,
        contents,
        compress_type=zipfile.ZIP_DEFLATED if compressed else zipfile.ZIP_STORED,
    )


def node_runtime(folder, tools, windows):
    folder.mkdir(parents=True)
    archive = checked(
        tools,
        f"node-v{NODE}-win-x64.zip" if windows else f"node-v{NODE}-linux-x64.tar.xz",
    )

    def files():
        if windows:
            with zipfile.ZipFile(archive) as z:
                for n in z.namelist():
                    if not n.endswith("/"):
                        yield n.split("/", 1)[1], z.read(n)
        else:
            with tarfile.open(archive, "r|xz") as z:
                for f in z:
                    if f.isfile():
                        name = f.name.split("/", 1)[1]
                        if name in ("bin/node", "LICENSE") or name.startswith(
                            "lib/node_modules/npm/"
                        ):
                            yield name.removeprefix("lib/"), z.extractfile(f).read()

    with zipfile.ZipFile(folder / "npm.zip", "w") as npm:
        for name, data in files():
            if name in ("node.exe", "bin/node", "LICENSE"):
                path = folder / Path(name).name
                path.write_bytes(data)
                if name == "bin/node":
                    path.chmod(0o755)
            elif name.startswith("node_modules/npm/"):
                entry(npm, checked_member(name[len("node_modules/npm/") :]), data)
        if "bin/npm-cli.js" not in npm.namelist():
            raise ValueError("npm entry missing")


def prepare(args, folder):
    target = TARGETS[args.target]
    windows = args.target == "Windows-x64"
    suffix = ".exe" if windows else ""
    release = args.build / target / "release"
    folder.mkdir(parents=True)
    plugins = folder / "plugins"
    plugins.mkdir()
    resources = folder / "resources"
    resources.mkdir()
    shutil.copyfile(
        args.tools / (target + "-notices.txt"), resources / "THIRD-PARTY.txt"
    )
    exe = folder / ("PaneTide" + suffix)
    shutil.copyfile(release / ("panetide" + suffix), exe)
    exe.chmod(0o755)
    # A rebuilt executable may have a different digest even when its source
    # has not changed. Keep the previously signed module for the same release
    # so existing installations still match the desktop's pinned digest.
    binary = release / ("panetide-network" + suffix)
    if original := os.environ.get("PANETIDE_NETWORK_BINARY"):
        binary = Path(original)
        expected = os.environ.get("PANETIDE_NETWORK_SHA256")
        if not binary.is_file() or binary.is_symlink() or sha(binary) != expected:
            raise ValueError("Original network component does not match its signed digest")
    with (plugins / "PaneTide-Network.ptplugin.gz").open("wb") as dst:
        with gzip.GzipFile(filename="", mode="wb", fileobj=dst, mtime=0) as z:
            z.write(binary.read_bytes())
    runtime = folder / "runtime"
    node_runtime(runtime / "node", args.tools, windows)
    if windows:
        shutil.copyfile(
            args.build / "PaneTide.Display.exe", runtime / "PaneTide.Display.exe"
        )
        runtime_version = json.loads(
            (ROOT / "src-tauri/desktop/WebView2.json").read_bytes()
        )["version"]
        with zipfile.ZipFile(checked(args.tools, "WebView2SDK.zip")) as sdk:
            dll = release / "WebView2Loader.dll"
            if (
                sdk.read("runtimes/win-x64/native/WebView2Loader.dll")
                != dll.read_bytes()
            ):
                raise ValueError("Unexpected WebView2 loader version")
            with (resources / "WebView2-NOTICES.txt").open("wb") as out:
                out.write(
                    f"Microsoft Edge WebView2 Fixed Version Runtime {runtime_version} (x64)\nhttps://developer.microsoft.com/microsoft-edge/webview2/\nMicrosoft.Web.WebView2 SDK 1.0.3800.47\n\n".encode("ascii")
                )
                out.write(sdk.read("LICENSE.txt") + b"\n\n" + sdk.read("NOTICE.txt"))
            shutil.copyfile(dll, folder / "WebView2Loader.dll")
        shutil.copyfile(release / "pt-channel.exe", runtime / "pt-channel.exe")
        shutil.copyfile(
            args.build / "PaneTide.Desktop.exe", plugins / "PaneTide.Desktop.exe"
        )
        python = runtime / "python"
        python.mkdir()
        with zipfile.ZipFile(
            checked(args.tools, "python-3.14.11-embed-amd64.zip")
        ) as z:
            for name in z.namelist():
                if name not in (
                    "pythonw.exe",
                    "python.cat",
                ) and "/" not in checked_member(name):
                    (python / name).write_bytes(z.read(name))
        shutil.copyfile(
            ROOT / "src-tauri/src/platform/pt_windows.py", python / "pt_windows.py"
        )
    else:
        shutil.copyfile(ROOT / "src-tauri/icons/icon.png", resources / "icon.png")
        (runtime / "bin").mkdir()
        shutil.copy("/usr/bin/curl", runtime / "bin/curl")
        shutil.copyfile("/usr/share/doc/curl/copyright", resources / "curl-LICENSE.txt")
    files = {name: sha(item) for name, item in payload(folder)}
    manifest = {
        "product": "dev.panetide.desktop",
        "target": args.target,
        "version": VERSION,
        "files": files,
        "network": sha(binary),
    }
    (resources / "bundle.json").write_text(
        json.dumps(manifest, sort_keys=True, indent=2) + "\n", encoding="ascii"
    )
    print(
        args.target,
        len(files),
        "files",
        sum(p.stat().st_size for _, p in payload(folder)),
        "bytes",
    )


def package(args, folder):
    manifest = folder / "resources/bundle.json"
    obj = json.loads(manifest.read_bytes())
    if obj["target"] != args.target or obj["version"] != VERSION:
        raise ValueError("Wrong build")
    files = {
        n: sha(f)
        for n, f in payload(folder)
        if n not in ("resources/bundle.json", "resources/bundle.sig")
    }
    if files != obj["files"]:
        raise ValueError("Bundle changed since preparation")
    if (
        hashlib.sha256(
            gzip.decompress(
                (folder / "plugins/PaneTide-Network.ptplugin.gz").read_bytes()
            )
        ).hexdigest()
        != obj["network"]
    ):
        raise ValueError("Network module mismatch")
    if args.signer:
        subprocess.run(
            [
                args.signer,
                "--sign",
                ROOT / "src-tauri/src/platform/release.pub",
                manifest,
            ],
            check=True,
        )
    if not (folder / "resources/bundle.sig").is_file():
        raise ValueError("Missing signature")
    out = args.output / f"PaneTide-{VERSION}-{args.target}.zip"
    args.output.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w") as z:
        for name, path in payload(folder):
            info = zipfile.ZipInfo("PaneTide/" + name, (2026, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (
                stat.S_IFREG | (0o755 if name in EXECUTABLES else 0o644)
            ) << 16
            if not name.endswith((".gz", ".zip")):
                info.compress_type = zipfile.ZIP_DEFLATED
            with path.open("rb") as src, z.open(info, "w") as dest:
                shutil.copyfileobj(src, dest, 262144)
    with zipfile.ZipFile(out) as z:
        if z.testzip() is not None:
            raise ValueError("Damaged archive")
    out.with_suffix(".zip.sha256").write_text(sha(out) + "  " + out.name + "\n")
    print(out, out.stat().st_size)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["fetch", "prepare", "package"])
    parser.add_argument("target", choices=TARGETS)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--tools", type=Path)
    parser.add_argument("--build", type=Path)
    parser.add_argument("--signer", type=Path)
    parser.add_argument("--output", type=Path, default=ROOT / "output")
    opts = parser.parse_args()
    {"fetch": fetch, "prepare": prepare, "package": package}[opts.action](
        opts, opts.folder / "PaneTide"
    )
