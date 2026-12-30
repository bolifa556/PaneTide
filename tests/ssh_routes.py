"""Two real OpenSSH transports against independent loopback fixtures. No shell."""

import asyncio
import os
import tempfile
from contextlib import AsyncExitStack
from pathlib import Path

import asyncssh


async def main():
    authenticated = []
    received = []

    class Server(asyncssh.SSHServer):
        def __init__(self, role):
            self.role = role

        def kbdint_auth_supported(self):
            return True

        def get_kbdint_challenge(self, username, lang, submethods):
            return "", "", "", [("Test only", False)]

        def validate_kbdint_response(self, username, responses):
            if username != "fixture" or responses != ["fixture-only"]:
                return False
            authenticated.append(self.role)
            return True

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        helper = root / "prompt"
        helper.write_text("#!/bin/sh\necho fixture-only\n")
        helper.chmod(0o700)
        ports = {}
        async with AsyncExitStack() as stack:
            for role in ("source", "target"):

                async def process(proc, role=role):
                    cmd = proc.command.removeprefix("exec ").removesuffix(" 2>&1")
                    received.append((role, cmd))
                    proc.stdout.write("x" * 150000 + "done" if cmd == "large" else role)
                    proc.exit({"unknown": 255, "fail": 1}.get(cmd, 0))

                key = asyncssh.generate_private_key("ssh-ed25519")
                listener = await stack.enter_async_context(
                    await asyncssh.create_server(
                        lambda role=role: Server(role),
                        "127.0.0.1",
                        0,
                        server_host_keys=[key],
                        process_factory=process,
                    )
                )
                port = listener.get_port()
                ports[f"PT_{role.upper()}_PORT"] = str(port)
                with (root / "known_hosts").open("a") as f:
                    f.write(f"[127.0.0.1]:{port} " + key.export_public_key().decode())
            child = await asyncio.create_subprocess_exec(
                "cargo",
                "test",
                "--locked",
                "--manifest-path",
                "src-tauri/Cargo.toml",
                "two_authenticated_targets",
                "--",
                "--ignored",
                "--nocapture",
                env={**os.environ, **ports, "PANETIDE_OTP_FIXTURE": tmp},
            )
            assert await child.wait() == 0
        assert authenticated == ["source", "target"], authenticated
        assert received == [
            ("target", cmd)
            for cmd in ["identity", "fail", "unknown", "large", "identity"]
        ], received
        print("2 authentications, 5 target commands, 0 source commands, 0 replays")


asyncio.run(main())
