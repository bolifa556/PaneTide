"""Exercise the real SSH setup with a disposable local user home and a single 2FA master."""

import asyncio
import os
import secrets
import tempfile
from pathlib import Path

import asyncssh


async def run():
    challenge = secrets.token_urlsafe(32)
    logins = []

    class Host(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def kbdint_auth_supported(self):
            return True

        def get_kbdint_challenge(self, username, lang, submethods):
            logins.append(username)
            return "", "", "", [("Test code:", False)]

        def validate_kbdint_response(self, username, responses):
            return username == "fixture" and responses == [challenge]

    with tempfile.TemporaryDirectory(prefix="pt-ssh-runtime-") as tmp:
        root = Path(tmp).resolve()
        home = root / "runtime home"
        home.mkdir(mode=0o700)
        shadow = root / "mock-bin"
        shadow.mkdir()
        for name in ("python3", "node"):
            (shadow / name).write_text("#!/bin/sh\nexit 127\n")
            (shadow / name).chmod(0o700)
        ask = root / "prompt"
        ask.write_text("#!/bin/sh\necho " + challenge + "\n")
        ask.chmod(0o700)

        async def process(channel):
            cmd = channel.command or ""
            if not cmd.startswith(("sh -c ", "'/usr/bin/env' sh -c ")):
                channel.exit(127)
                return
            child = await asyncio.create_subprocess_exec(
                "/bin/sh",
                "-c",
                cmd,
                cwd=home,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=dict(
                    PATH=f"{shadow}:/usr/bin:/bin:/usr/sbin:/sbin",
                    HOME=str(home),
                    TMPDIR=str(home),
                    LANG="en_US.UTF-8",
                ),
            )
            out, err = await child.communicate(await channel.stdin.read())
            channel.stdout.write(out)
            channel.stderr.write(err)
            channel.exit(child.returncode)

        key = asyncssh.generate_private_key("ssh-ed25519")
        async with await asyncssh.create_server(
            Host,
            "127.0.0.1",
            0,
            server_host_keys=[key],
            process_factory=process,
            encoding=None,
        ) as listener:
            port = listener.get_port()
            (root / "known_hosts").write_text(
                f"[127.0.0.1]:{port} " + key.export_public_key().decode()
            )
            run_test = await asyncio.create_subprocess_exec(
                "cargo",
                "test",
                "--manifest-path",
                "src-tauri/Cargo.toml",
                "--locked",
                "environment::tests::private_ssh_runtime",
                "--",
                "--ignored",
                "--nocapture",
                env=dict(
                    os.environ, PANETIDE_OTP_FIXTURE=tmp, PANETIDE_OTP_PORT=str(port)
                ),
            )
            assert await run_test.wait() == 0
        assert logins == ["fixture"]
        links = home / ".panetide" / "toolchain"
        for name in ("python3", "node", "npm"):
            assert links.joinpath(name).is_symlink()
            assert (home / "Workspace's 临时环境") in links.joinpath(
                name
            ).resolve().parents
        assert not any(
            home.joinpath(rc).exists() for rc in (".profile", ".zshrc", ".bashrc")
        )
        assert not list(home.rglob(".panetide-python.*"))
    print(
        "One SSH challenge, chosen private Python and Node, reused in host and launcher, cleaned isolated home"
    )


asyncio.run(run())
