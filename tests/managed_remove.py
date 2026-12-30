"""Removal requires an unchanged install inventory. Never follow user-added links."""

import json
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

src = Path(__file__).resolve().parents[1] / "src-tauri/src"
sys.path.insert(0, str(src))
import agent_updates as updates
import agent_setup as setup

index = json.loads((src / "agent-releases.json").read_text())
with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp).resolve()
    root = home / "opencode"
    root.mkdir(mode=0o700)
    p = root / "opencode"
    p.write_text("fixture")
    p.chmod(0o700)
    row = {"kind": "opencode", "path": str(p)}
    assert not updates.uninstall_candidate(row, index, False)
    safe = home / "keep"
    safe.write_text("keep")
    (root / "package-link").symlink_to(safe)
    setup.marker(root).write_text(
        json.dumps(
            dict(
                kind="opencode",
                version=index["opencode"]["version"],
                entry=setup.digest(p),
                archive=setup.release(index, "opencode")[1],
                inventory=setup.package_inventory(root),
            )
        )
    )
    assert updates.uninstall_candidate(row, index, False)
    extra = root / "work"
    extra.write_text("test")
    assert not updates.uninstall_candidate(row, index, True) and extra.exists()
    extra.unlink()
    with patch.object(updates, "active_program", return_value=True):
        try:
            updates.uninstall_candidate(row, index, True)
        except setup.ReleaseError:
            pass
        else:
            raise AssertionError
    assert p.exists()
    assert updates.uninstall_candidate(row, index, True)
    assert not root.exists() and safe.read_text() == "keep"
    print("PASS explicit uninstall, outside link, unowned data and active process")
