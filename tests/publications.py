"""Non-admin registration, inventory, socket access and private worker staging."""

import json
import os
import runpy
import socket
import tempfile
from pathlib import Path
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
assembly = runpy.run_path(str(root / "scripts/shared/assemble.py"))
registry = json.loads((root / "src-tauri/src/agent-registry.json").read_text())
publications = runpy.run_path(str(root / "src-tauri/src/publications.py"))[
    "publications"
]

with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
    stage = Path(tmp)
    direct = stage / "app"
    direct.mkdir()
    (direct / "qodercn").write_text("#!/bin/sh\nexit 99\n")
    (direct / "qodercn").chmod(0o755)
    cfg = {
        "environments": [
            {
                "id": "host",
                "type": "native",
                "directory": str(direct),
                "searchPaths": [str(direct)],
                "label": "宿主机",
            },
            {
                "id": "test",
                "type": "docker",
                "directory": str(stage / "test/host"),
                "group": "trusted",
                "owner": "provider",
                "worker": "/home/provider/.panetide/published",
                "container": "dev-1",
                "home": "/home/provider",
                "programs": {"codex": "/bin/codex", "antigravity": "/bin/agy"},
                "label": "Docker",
                "executor": "/bin/executor",
            },
        ]
    }
    assembly["render"](cfg, registry, stage, scan=True, include_assets=True)
    manifest = stage / "environments.json"
    info = json.loads(manifest.read_text())
    env = info["environments"]
    assert env[0]["programs"] == {"qoder": str(direct / "qodercn")}
    assert env[1]["socket"] == "/run/panetide-test.sock"
    assert (stage / "test/host/codex").resolve().name == "gateway.py"
    assert (stage / "test/worker/index.py").is_file()
    assert not (stage / "test/worker/rpc.cjs").exists()
    assert "SocketMode=0660" in (stage / "panetide-test.socket").read_text()
    service = (stage / "panetide-test@.service").read_text()
    assert "--user=provider" in service and " /bin/sh" not in service
    endpoint = stage / "listener"
    env[1]["socket"] = str(endpoint)
    manifest.write_text(json.dumps(info))
    if os.getuid():
        assert not publications(registry, manifest)
    orig = Path.lstat

    def root_owned(path):
        st = orig(path)
        if path != manifest:
            return st
        return os.stat_result((*st[:4], 0, *st[5:]))

    with patch.object(Path, "lstat", root_owned):
        assert [v["kind"] for v in publications(registry, manifest)] == ["qoder"]
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(endpoint))
            assert [v["kind"] for v in publications(registry, manifest)] == [
                "qoder",
                "codex",
                "antigravity",
            ]
            with patch("os.access", lambda p, m: m != os.W_OK):
                assert [v["kind"] for v in publications(registry, manifest)] == [
                    "qoder"
                ]
            manifest.chmod(0o666)
            assert not publications(registry, manifest)
    host = stage / "shared-native"
    host.mkdir()
    native = {
        "id": "host-acp",
        "type": "native",
        "managed": True,
        "owner": "provider",
        "group": "trusted",
        "home": "/home/provider",
        "profiles": [".qoder-cn"],
        "worker": "/opt/shared",
        "directory": "/opt/shared",
        "programs": {"qoder": "/opt/direct/qoder"},
        "label": "Host",
    }
    assembly["render"]({"environments": [native]}, registry, host, include_assets=True)
    service = (host / "panetide-host-acp@.service").read_text()
    assert "User=provider" in service and "docker" not in service
    assert "ProtectHome=tmpfs" in service and "BindPaths=/home/provider/.qoder-cn:" in service
    managed = json.loads((host / "environments.json").read_text())["environments"][0]
    assert managed["managed"] and managed["programs"] == {"qoder": "/opt/shared/qoder"}
    assert (host / "host-acp/host/qoder").is_symlink()
    for invalid in ({"profiles": ["../bad"]}, {"owner": "00"}, {"profiles": []}):
        try:
            assembly["render"]({"environments": [{**native, **invalid}]}, registry, host)
        except ValueError:
            continue
        raise AssertionError(invalid)
    for kind, value in [
        ("owner", "root"),
        ("container", "--bad"),
        ("worker", "/some/../bad"),
        ("group", "x\ny"),
    ]:
        other = stage / kind
        other.mkdir()
        try:
            assembly["render"](
                {"environments": [{**cfg["environments"][1], kind: value}]},
                registry,
                other,
            )
        except ValueError:
            continue
        raise AssertionError(kind)
print(
    "PASS managed and host inventory, opt-in programs, ownership checks, bundle, invalid entries"
)
