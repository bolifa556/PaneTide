"""Test the real installer with signed releases and a simulated launch acknowledgement.

Only the final LaunchServices call is substituted. The user's application, TCC,
credentials and profile are never opened. Run with two local release archives.
"""

from pathlib import Path
import hashlib
import plistlib
import subprocess
import sys
import tempfile
import uuid

source = Path(__file__).resolve().parents[1] / "scripts/install-macos.command"
old, new = map(lambda p: Path(p).resolve(), sys.argv[1:])


def version(app):
    return plistlib.loads((app / "Contents/Info.plist").read_bytes())[
        "CFBundleShortVersionString"
    ]


def fingerprint(app):
    return hashlib.sha256((app / "Contents/MacOS/panetide").read_bytes()).hexdigest()


def extract(zipfile, folder):
    subprocess.run(["/usr/bin/ditto", "-x", "-k", zipfile, folder], check=True)
    return folder / "PaneTide.app"


with tempfile.TemporaryDirectory(prefix="panetide-install-") as created:
    home = Path(created).resolve()
    apps = home / "Applications"
    target = apps / "PaneTide.app"
    env = {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "LANG": "en_US.UTF-8",
    }
    previous = extract(old, home / "previous")
    helper = previous.parent / "install"
    helper.write_bytes(source.read_bytes())
    subprocess.run(["/bin/bash", helper], env=env, check=True, capture_output=True)
    before = version(previous)
    assert version(target) == before and fingerprint(target) == fingerprint(previous)
    state = home / ".panetide/desktop"
    pin = (state / "installed-signing.sha256").read_bytes()
    (state / "fixture").write_bytes(b"preserve")
    plugin = state / "network-v1/panetide-network"
    plugin.parent.mkdir()
    plugin.write_bytes(b"prior helper")

    def prepare():
        token = str(uuid.uuid4())
        path = apps / (".panetide-update-" + token)
        app = extract(new, path)
        runner = path / "install"
        return token, path, app, runner

    for case in ["wrong-version", "bad-signature", "no-launch", "no-ack", "healthy"]:
        token, path, app, runner = prepare()
        nextver = version(app)
        newhash = fingerprint(app)
        if case == "bad-signature":
            with (app / "Contents/MacOS/panetide").open("ab") as stream:
                stream.write(b"tamper")
        script = source.read_text()
        run = '/usr/bin/open -n "$dest" --args "--panetide-update=$token"'
        restore = '/usr/bin/open -n "$dest" --args --panetide-rollback'
        assert run in script and restore in script
        launch = {
            "no-launch": "false",
            "no-ack": 'echo 99999999 > "$source_dir/starting"',
        }.get(case, 'printf "%s" "$version" > "$source_dir/healthy"')
        script = script.replace(run, launch).replace(
            restore, 'printf "restored" > "$HOME/result"'
        )
        assert "/usr/bin/open" not in script
        runner.write_text(script)

        def call(op):
            return subprocess.run(
                [
                    "/bin/bash",
                    runner,
                    op,
                    token,
                    "99.1.1" if case == "wrong-version" else nextver,
                    "99999999",
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=25,
            )

        result = call("verify-update")
        if case in ("wrong-version", "bad-signature"):
            assert result.returncode != 0, case
        else:
            assert result.returncode == 0, result.stderr
            assert version(target) == before
            result = call("apply-update")
            assert (result.returncode == 0) == (case == "healthy"), result.stderr
            assert not path.exists()
            if case != "healthy":
                assert (home / "result").read_text() == "restored"
                (home / "result").unlink()
        assert (state / "fixture").read_bytes() == b"preserve"
        assert (state / "installed-signing.sha256").read_bytes() == pin
        if case == "healthy":
            assert version(target) == nextver and fingerprint(target) == newhash
            assert plugin.read_bytes() != b"prior helper"
            subprocess.run(
                ["/usr/bin/codesign", "--verify", "--deep", "--strict", target],
                check=True,
            )
        else:
            assert version(target) == before and fingerprint(target) == fingerprint(
                previous
            )
            assert plugin.read_bytes() == b"prior helper"
        assert not list(apps.glob(".panetide.*"))
        print(case, "passed", before, "→", version(target))
