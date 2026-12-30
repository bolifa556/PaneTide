"""One real SSH master, one OTP, two disposable Agent HOMEs.

The fixture uses a launcher to simulate a managed container. There is no Docker
daemon, user password, physical server, or actual vendor session involved.
"""

import asyncio
import os
import secrets
import shutil
import tempfile
from pathlib import Path

import asyncssh


async def run():
    challenge = secrets.token_urlsafe(32)
    logins, forwards = [], set()

    class Server(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def kbdint_auth_supported(self):
            return True

        def get_kbdint_challenge(self, username, lang, submethods):
            logins.append(username)
            return "", "", "", [("Test OTP:", False)]

        def validate_kbdint_response(self, username, responses):
            return username == "fixture" and responses == [challenge]

        def unix_server_requested(self, path):
            # The two approved socket parents are both within the disposable tree.
            if Path(path).parent not in (home / ".panetide", container / ".panetide"):
                return False
            forwards.add(str(Path(path).parent))
            return True

    with tempfile.TemporaryDirectory(dir="/tmp", prefix="pt-") as tmp:
        root = Path(tmp).resolve()
        home = root / "host"
        container = home / "qa-stack/home"
        tools = root / "tools"
        for directory in (
            home,
            container,
            tools,
            home / "qa-stack/bin",
            root / "desktop",
        ):
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)

        def exe(path, text):
            path.write_text("#!/bin/sh\nset -eu\n" + text + "\n")
            path.chmod(0o700)

        exe(root / "prompt", "echo " + challenge)
        (home / ".panetide").mkdir(mode=0o700)
        (home / "notes.md").write_text("host")
        (container / "notes.md").write_text("container")
        (home / ".panetide/launcher").symlink_to(home / "qa-stack/bin/enter")
        exe(
            home / "qa-stack/bin/enter",
            'if test -e "$HOME/container-off"; then exit 3; fi\nexport HOME="$HOME/qa-stack/home"\ncd "$HOME"\nexport PT_VARIANT=container\nexec "$@"',
        )
        exe(tools / "tmux", 'echo "$PT_OWNER"')
        exe(
            tools / "codex",
            """case "$1" in
--version) if [ "$PT_VARIANT" = container ]; then echo codex-cli 0.180.2; else echo codex-cli 0.180.1; fi;;
login) [ "$2" = status ]; if [ -f "$HOME/off" ]; then echo "Not logged in" >&2; exit 1; fi;;
logout) touch "$HOME/off";;
*) exit 3;;
esac""",
        )
        node = shutil.which("node")
        assert node
        (tools / "node").symlink_to(node)

        async def process(channel):
            child = await asyncio.create_subprocess_exec(
                "/bin/sh",
                "-c",
                channel.command,
                cwd=home,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env={
                    "HOME": str(home),
                    "TMPDIR": str(root),
                    "LANG": "en_US.UTF-8",
                    "PT_VARIANT": "host",
                    "PATH": f"{tools}:/usr/bin:/bin:/usr/sbin:/sbin",
                },
            )
            out, err = await child.communicate(await channel.stdin.read())
            channel.stdout.write(out)
            channel.stderr.write(err)
            channel.exit(child.returncode)

        hostkey = asyncssh.generate_private_key("ssh-ed25519")
        async with await asyncssh.create_server(
            Server,
            "127.0.0.1",
            0,
            server_host_keys=[hostkey],
            process_factory=process,
            encoding=None,
        ) as listener:
            port = listener.get_port()
            (root / "known_hosts").write_text(
                f"[127.0.0.1]:{port} " + hostkey.export_public_key().decode()
            )
            runner = await asyncio.create_subprocess_exec(
                "cargo",
                "test",
                "--locked",
                "--manifest-path",
                "src-tauri/Cargo.toml",
                "dual_runtime_with_one_master",
                "--",
                "--ignored",
                "--nocapture",
                env=dict(
                    os.environ,
                    PANETIDE_OTP_FIXTURE=str(root),
                    PANETIDE_OTP_PORT=str(port),
                ),
            )
            assert await runner.wait() == 0
        assert logins == ["fixture"], logins
        assert len(forwards) == 2, forwards
        for directory in (home, container):
            assert not (directory / ".profile").exists()
            assert not (directory / ".zshrc").exists()
            assert not (directory / ".panetide/bin/pt").exists()
        print(
            "Verified one OTP, two distinct runtime HOMEs, two pt reverse sockets, cleanup OK"
        )


if __name__ == "__main__":
    asyncio.run(run())
