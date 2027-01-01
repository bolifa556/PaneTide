"""Make offline third-party notices for the signed desktop distribution.

Run in the staged project after installing dependencies and compiling tests.
The Rust list includes build dependencies. License texts are grouped, unedited.
"""

import json
import re
import subprocess
import sys
import zipfile
from collections import defaultdict
from pathlib import Path

root = Path(__file__).resolve().parent.parent
extra = root / "docs/licenses"
network, output = map(Path, sys.argv[1:3])
index = []
texts = defaultdict(list)


def add(name, location, license_id, directory, fallback=None):
    index.append(f"{name} | {license_id} | {location}")
    files = [
        file
        for file in sorted(directory.iterdir())
        if file.is_file()
        and re.match(
            r"^(COPYING|LICENSE|LICENCE|NOTICE|COPYRIGHT)([._-].*)?$", file.name, re.I
        )
    ]
    if not files and fallback:
        files = [fallback]
    for file in files:
        body = file.read_text(errors="replace").strip()
        if body and name not in texts[body]:
            texts[body].append(name)


platform = (
    sys.argv[3]
    if len(sys.argv) > 3
    else (
        subprocess.check_output(["rustc", "-vV"], text=True)
        .split("host: ")[1]
        .splitlines()[0]
    )
)
packages = json.loads(
    subprocess.check_output(
        [
            "cargo",
            "metadata",
            "--manifest-path",
            "src-tauri/Cargo.toml",
            "--locked",
            "--offline",
            "--format-version",
            "1",
            "--filter-platform",
            platform,
        ]
    )
)["packages"]
for crate in sorted(packages, key=lambda c: (c["name"], c["version"])):
    if not crate["source"]:
        continue
    name, version = crate["name"], crate["version"]
    folder = Path(crate["manifest_path"]).parent
    fallback = None
    if name in ("tauri-plugin", "alloc-stdlib"):
        fallback = extra / (name + ".txt")
    elif name == "block2" or name.startswith("objc2"):
        fallback = extra / "objc2.md"
    add(
        f"{name} {version}",
        f"https://crates.io/crates/{name}/{version}",
        crate.get("license") or "See upstream",
        folder,
        fallback,
    )

# The adapter is compiled by the Rust build. Its npm packages are build
# dependencies even though their JavaScript ships inside the application.
adapter = set(
    json.loads(subprocess.check_output(["node", "scripts/pack-claude.mjs", "--list"]))
)
for directory, record in sorted(
    json.loads(Path("package-lock.json").read_text())["packages"].items()
):
    if (
        not directory
        or (record.get("dev") and directory not in adapter)
        or not Path(directory).is_dir()
    ):
        continue
    package = json.loads((Path(directory) / "package.json").read_text())
    name, version = package["name"], package["version"]
    assert version == record["version"]
    add(
        f"{name} {version}",
        f"https://www.npmjs.com/package/{name}/v/{version}",
        package.get("license") or "See upstream",
        Path(directory),
        extra / "remark-math.txt" if name == "remark-math" else None,
    )

for name, path in [
    ("Brand icons", "public/agents/LICENSE.txt"),
    ("WebRTC", "public/third-party/webrtc.txt"),
    ("shadcn/ui", "docs/shadcn-LICENSE.md"),
    ("ws", "docs/ws-LICENSE.md"),
]:
    texts[(root / path).read_text().strip()].append(name)
with zipfile.ZipFile(network) as z:
    module = "\n\n".join(
        z.read(f).decode() for f in ("network/LICENSE", "network/THIRD-PARTY.txt")
    )
with output.open("w", encoding="utf-8") as out:
    print("PaneTide — Third-party notices\n", file=out)
    print(
        "Unmodified dependency sources are available at the listed package URLs, including files under MPL 2.0 (https://mozilla.org/MPL/2.0/).",
        file=out,
    )
    print(
        "The optional network component is distributed under EUPL 1.2. Corresponding source is included with the release at https://github.com/bolifa556/PaneTide/releases.\n",
        file=out,
    )
    print("\n".join(index), file=out)
    for text, names in texts.items():
        print("\n" + "-" * 70 + "\n" + ", ".join(names) + "\n\n" + text, file=out)
    print("\nPaneTide Network\n\n" + module, file=out)
