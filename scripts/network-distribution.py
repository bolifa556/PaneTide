"""Package corresponding source and dependency notices next to the optional module."""

from pathlib import Path
import collections
import hashlib
import json
import re
import subprocess
import sys
import zipfile

root = Path(__file__).resolve().parent.parent
artifact = Path(sys.argv[1]).resolve()
archive = (
    artifact
    if artifact.name.endswith(".source.zip")
    else artifact.with_suffix(".source.zip")
)
targets = sys.argv[2:] or [
    subprocess.check_output(["rustc", "-vV"], text=True)
    .split("host: ")[1]
    .splitlines()[0]
]
sources = {}
for target in targets:
    data = subprocess.check_output(
        [
            "cargo",
            "metadata",
            "--manifest-path",
            "Cargo.toml",
            "--offline",
            "--locked",
            "--format-version",
            "1",
            "--filter-platform",
            target,
        ]
    )
    for package in json.loads(data)["packages"]:
        sources[package["id"]] = package
packages = sources.values()
credits = []
notices = collections.defaultdict(list)
for crate in sorted(packages, key=lambda a: (a["name"], a["version"])):
    if not crate["source"]:
        continue
    name = f"{crate['name']} {crate['version']}"
    credits.append(
        f"{name} | {crate['license'] or 'See license file'} | https://crates.io/crates/{crate['name']}/{crate['version']}"
    )
    folder = Path(crate["manifest_path"]).parent
    for path in sorted(folder.iterdir()):
        if path.is_file() and re.match(
            "^(COPYING|LICENSE|LICENCE|NOTICE)([._-].+)?$", path.name, re.I
        ):
            text = path.read_text(errors="replace").strip()
            if text:
                notices[text].append(name)
with zipfile.ZipFile(
    archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
) as out:
    for f in sorted((root / "network").rglob("*")):
        if (
            f.is_file()
            and not f.is_symlink()
            and not any(
                p.startswith(".") or p == "target" for p in f.relative_to(root).parts
            )
        ):
            out.write(f, f.relative_to(root))
    out.write(root / "scripts/build-network.sh", "scripts/build-network.sh")
    out.write(root / "scripts/build-portable.sh", "scripts/build-portable.sh")
    out.write(root / "scripts/release-paths.sh", "scripts/release-paths.sh")
    out.write(root / "scripts/sign-macos.py", "scripts/sign-macos.py")
    out.write(
        root / "scripts/network-distribution.py", "scripts/network-distribution.py"
    )
    out.write(root / "tests/network_package.py", "tests/network_package.py")
    out.writestr(
        "network/THIRD-PARTY.txt",
        "\n".join(credits)
        + "\n\n"
        + "\n\n".join(
            ", ".join(names) + "\n" + text for text, names in notices.items()
        ),
    )
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n")
