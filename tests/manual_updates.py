"""Manual checks and atomic swaps in disposable homes. No model or user login."""

import json
import os
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / "src-tauri/src"
sys.path.insert(0, str(source))
import agent_setup as setup
import agent_updates as updates

catalog = json.loads((source / "agent-releases.json").read_text())


def real(kind):
    with tempfile.TemporaryDirectory(prefix="panetide-upgrade-") as tmp:
        home = Path(tmp).resolve()
        env = {
            k: v
            for k, v in os.environ.items()
            if k in ("PATH", "LANG", "LC_ALL", "TMPDIR", "USER", "SHELL")
        }
        env.update(
            HOME=str(home),
            TMPDIR=str(home),
            XDG_CACHE_HOME=str(home / "cache"),
            XDG_CONFIG_HOME=str(home / "config"),
            CI="true",
            OPENCODE_DISABLE_AUTOUPDATE="1",
        )

        base = (
            "PT_AGENTS = "
            + (source / "agent-registry.json").read_text()
            + "\n"
            + (source / "agent_setup.py").read_text()
        )
        updater = (source / "agent_updates.py").read_text() + "\n" + base

        def execute(request, update=False):
            code = updater if update else base
            r = subprocess.run(
                [sys.executable, "-I", "-c", code],
                input=json.dumps(dict(request=request, releases=catalog)).encode(),
                env=env,
                cwd=home,
                capture_output=True,
                timeout=1900,
            )
            if r.returncode:
                raise RuntimeError(r.stderr[-520:].decode())
            return json.loads(r.stdout)

        args = dict(
            kind=kind,
            directory=str(home / "installed apps"),
            environment=str(home / "deps"),
        )
        initial = execute(dict(args, action="install"))
        print("original", kind, initial["version"], flush=True)
        path = Path(initial["programPath"])
        assert path.parent.name == kind
        params = dict(
            rows=[dict(key="id", kind=kind, path=str(path), version=initial["version"])]
        )
        row = execute(params, True)["id"]
        print("checked", kind, row, flush=True)
        assert row["source"] == "managed" and "latest" in row
        if row.get("newer"):
            result = execute(dict(params, version=row["latest"]), True)["id"]
            assert result["updated"] and result["current"] == row["latest"]
            new = execute(params, True)["id"]
            assert new["current"] == row["latest"] and not new["newer"]
            assert not list(path.parent.parent.glob(".panetide-*"))
            reuse = execute(dict(args, action="plan"))
            assert reuse["installed"] and reuse["version"] == row["latest"]
            assert reuse["programPath"] == str(path)
            print(
                "PASS",
                kind,
                initial["version"],
                "->",
                result["current"],
                "same entry, new metadata, no staging directories",
                flush=True,
            )


def fake():
    assert updates.version_key("1.1.0-rc.11") > updates.version_key("1.1.0-rc.2")
    assert updates.version_key("1.1.0") > updates.version_key("1.1.0-rc.99")
    assert updates.version_key("1.1.0+1") == updates.version_key("1.1.0")
    with tempfile.TemporaryDirectory(prefix="pt-test-up-") as tmp:
        parent = Path(tmp).resolve()
        # This fixture may run on a server without a system npm installation.
        # Its managed Node and npm must win over the test runner's own PATH.
        runtime = parent / "dedicated runtime"
        runtime.mkdir(mode=0o700)
        for exe, version in [("node", "v24.24.0"), ("npm", "11.21.3")]:
            program = runtime / exe
            program.write_text("#!/bin/sh\necho " + version + "\n")
            program.chmod(0o700)

        def make(dest, version):
            dest.mkdir(mode=0o700)
            path = dest / "dsh"
            path.write_text(
                "#!/bin/sh\nexport PATH="
                + shlex.quote(str(runtime))
                + ':"$PATH"\necho '
                + version
                + "\n"
            )
            path.chmod(0o700)
            setup.marker(dest).write_text(
                json.dumps(
                    dict(
                        kind="dsh",
                        version=version,
                        archive="a" * 128,
                        entry=setup.digest(path),
                    )
                )
            )
            return path

        path = make(parent / "dsh-1.0.0", "1.0.0")
        other = make(parent / "dsh-0.9.0", "0.9.0")
        key = path.parent / ".provider-key"
        key.write_text("test-only-password")
        key.chmod(0o600)
        row = dict(key="alpha", path=str(path), kind="dsh", version="1.0.0")
        rows = [
            row,
            dict(row, key="beta", path=str(other)),
            dict(row, key="desktop", path="/Applications/Fixture.app/Contents/dsh"),
        ]
        with (
            patch.object(
                updates, "latest_release", return_value=dict(version="1.1.0")
            ) as fetch,
            patch.object(
                updates,
                "publish",
                side_effect=lambda _, tmp, *a: make(tmp / "new", "1.1.0"),
            ) as published,
        ):
            results = updates.check_updates(rows, catalog)
            assert fetch.call_count == 1 and results["desktop"]["source"] == "desktop"
            for case in ["busy", "extra", "rollback", "changed_version", "external"]:
                stranger = parent / "dsh"
                stranger.write_bytes(path.read_bytes())
                if case == "extra":
                    (path.parent / "keep").touch()
                try:
                    with (
                        patch.object(
                            updates, "active_program", return_value=case == "busy"
                        ),
                        patch.object(
                            updates, "semver", side_effect=["1.0.0", "broken"]
                        ),
                    ):
                        updates.replace_program(
                            dict(row, path=str(stranger))
                            if case == "external"
                            else row,
                            catalog,
                            "1.2.0" if case == "changed_version" else "1.1.0",
                        )
                except updates.ReleaseError as err:
                    if case == "rollback":
                        assert "已恢复" in str(err)
                else:
                    raise AssertionError("allowed " + case)
                if case == "extra":
                    (path.parent / "keep").unlink()
                assert (
                    setup.semver(path) == "1.0.0"
                    and key.read_text() == "test-only-password"
                )
                assert not list(parent.glob(".panetide-*"))
            with patch.object(updates, "active_program", return_value=False):
                result = updates.replace_program(row, catalog, "1.1.0")
            assert (
                result["updated"]
                and setup.semver(path) == "1.1.0"
                and key.read_text() == "test-only-password"
            )
            assert published.call_args.args[-2:] == (
                str(runtime / "node"),
                str(runtime / "npm"),
            )
            assert setup.semver(other) == "0.9.0" and not list(
                parent.glob(".panetide-*")
            )
        base = parent / "nested"
        initial = make(base, "1.1.0")
        record = json.loads(setup.marker(base).read_bytes())
        idx = dict(
            catalog,
            dsh={
                "version": "1.0.0",
                "targets": {"any": ["https://example.test/no", "a" * 128]},
            },
        )
        setup.marker(base).write_text(
            json.dumps(dict(record, original="1.0.0", originalArchive="a" * 128))
        )
        repinned = dict(idx, dsh=dict(idx["dsh"], version="1.1.0"))
        assert setup.checked(repinned, base, "dsh") == "1.1.0"
        for change in (
            {"original": "0.0.1"},
            {"originalArchive": "b" * 128},
            {"version": "0.1.0"},
            {"entry": "a" * 64},
        ):
            setup.marker(base).write_text(
                json.dumps(
                    dict(record, original="1.0.0", originalArchive="a" * 128) | change
                )
            )
            with patch.object(
                setup, "semver", side_effect=AssertionError("executed invalid upgrade")
            ):
                try:
                    setup.checked(idx, base, "dsh")
                except setup.Occupied:
                    pass
                else:
                    raise AssertionError("invalid marker accepted")
        assert setup.semver(initial) == "1.1.0"
        print(
            "PASS owner, instance, version order, dedup, external install refusal, busy, extras, rollback, key and cleanup"
        )


if __name__ == "__main__":
    fake()
    if "--real" in sys.argv:
        for kind in sys.argv[2:]:
            real(kind)
