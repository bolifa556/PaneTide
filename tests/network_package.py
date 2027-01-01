"""Check a release plugin offline, without touching the user's Keychain or devices."""

import gzip
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

app, binary = (Path(value).resolve() for value in sys.argv[1:3])


def rule(path):
    return subprocess.check_output(
        ["/usr/bin/codesign", "-dr-", path], stderr=subprocess.DEVNULL, text=True
    ).strip()


leaf = re.fullmatch(
    r'designated => identifier "dev\.panetide\.desktop" and certificate leaf = H"([0-9a-f]{40})"',
    rule(app),
)
assert leaf
condition = (
    '=identifier "dev.panetide.desktop.network" and certificate leaf = H"'
    + leaf.group(1)
    + '"'
)


def verified(path):
    return (
        subprocess.run(
            ["/usr/bin/codesign", "--verify", "--strict", "-R", condition, path],
            capture_output=True,
        ).returncode
        == 0
    )


assert verified(binary) and not verified(app)
module = app / "Contents/Resources/PaneTide-Network.ptplugin.gz"
standalone = sys.argv[3:] == ["--standalone"]
if not standalone:
    assert module.is_file() and not module.is_symlink()
    assert gzip.decompress(module.read_bytes()) == binary.read_bytes()

with tempfile.TemporaryDirectory() as temp:
    scratch = Path(temp) / "plugin"
    data = bytearray(binary.read_bytes())
    data[len(data) // 2] ^= 1
    scratch.write_bytes(data)
    scratch.chmod(0o700)
    assert not verified(scratch)
    scratch.write_bytes(binary.read_bytes())
    assert verified(scratch)
    assert (
        subprocess.check_output([scratch, "--policy-version"], text=True).strip()
        == "1.1.1"
    )

    def probe(key):
        result = subprocess.check_output(
            [scratch],
            input=json.dumps(dict(port=0, token="", secret=list(key))) + "\n",
            text=True,
            timeout=6,
        ).strip()
        assert re.fullmatch("[0-9a-f]{64}", result)
        return result

    key = secrets.token_bytes(32)
    assert probe(key) == probe(key) != probe(secrets.token_bytes(32))
print(
    "Verified bundle pairing, tamper rejection, offline self-check and persistent endpoint identity."
)

if len(sys.argv) > 3 and not standalone:
    installer = Path(sys.argv[3]).resolve()
    assert app.parent == installer.parent
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        root = home / ".panetide/desktop"
        other = root / "accounts" / ("b" * 64)
        untouched = root / "accounts" / ("c" * 64)
        untouched.mkdir(parents=True)
        for scope in (root, other):
            folder = scope / "network-v1"
            folder.mkdir(parents=True)
            helper = folder / "panetide-network"
            helper.write_bytes(b"old transport")
            helper.chmod(0o700)
            (folder / "config.json").write_text('{"public": false}')
        (root / "network-source").write_text("/old")

        def update():
            subprocess.run(
                [installer],
                env={**os.environ, "HOME": str(home)},
                capture_output=True,
                check=True,
                timeout=60,
            )

        update()
        for scope in (root, other):
            plugin = scope / "network-v1"
            assert verified(plugin / "panetide-network")
            assert (plugin / "panetide-network").read_bytes() == binary.read_bytes()
            assert (plugin / "config.json").read_text() == '{"public": false}'
        assert not (root / "network-source").exists()
        assert not (untouched / "network-v1").exists()
        assert not list((home / "Applications").glob(".panetide.*"))
        print(
            "PASS installed helper updated for both profiles, consent unchanged, third profile untouched"
        )
