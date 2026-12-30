"""Stage tracked-style sources for builds on filesystems without executable bits or symlinks.

Run python3 scripts/stage.py, cd to the printed directory, then npm ci and npm run package.
No credentials or working data are included.
"""

import os
import shutil
from pathlib import Path

root = Path(__file__).resolve().parents[1]
cache = Path(os.getenv("PANETIDE_CACHE", Path.home() / "Library/Caches/panetide-dev"))
work = cache / "work"
work.mkdir(parents=True, exist_ok=True)
if root == work.resolve() or root in work.resolve().parents:
    raise ValueError("Use a separate local staging directory")
files = set()
for group in ["src", "tests", "scripts", "src-tauri", "public", "fixtures"]:
    for path in (root / group).rglob("*"):
        key = path.relative_to(root)
        if not path.is_file() or any(
            x.startswith(".") or x in ("gen", "target", "__pycache__")
            for x in key.parts
        ):
            continue
        files.add(key)
for pattern in [
    "*.json",
    "*.ts",
    "*.html",
    "*.mjs",
    "*.cjs",
    "*.css",
    "LICENSE*",
    "*.svg",
]:
    files.update(
        p.relative_to(root) for p in root.glob(pattern) if not p.name.startswith(".")
    )
files.add(Path(".prettierrc.json"))
manifest = cache / "staged-files.txt"
if manifest.exists():
    for line in manifest.read_text().splitlines():
        path = work / line
        if work.resolve() in path.resolve().parents and Path(line) not in files:
            path.unlink(missing_ok=True)
for key in sorted(files):
    source, dest = root / key, work / key
    if not dest.exists() or source.read_bytes() != dest.read_bytes():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
manifest.write_text("".join(f"{p}\n" for p in sorted(files)))
print(work)
