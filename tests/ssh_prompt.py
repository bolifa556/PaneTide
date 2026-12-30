#!/usr/bin/env python3
"""Run the incognito WebKit build against two local authentication challenges."""

import asyncio
import os
import sys
import tempfile
from pathlib import Path

import asyncssh


async def run():
    challenges = []
    commands = []

    class Server(asyncssh.SSHServer):
        def kbdint_auth_supported(self):
            return True

        def get_kbdint_challenge(self, username, lang, submethods):
            assert username == "fixture"
            challenges.append("login")
            self.second = False
            return "", "", "", [("Password:", False)]

        def validate_kbdint_response(self, username, responses):
            if self.second:
                if responses != ["473829"]:
                    return False
                challenges.append("code")
                return True
            if responses != ["fixture-only"]:
                return False
            challenges.append("password")
            self.second = True
            return "", "", "", [("Verification code:", False)]

    async def process(proc):
        commands.append(proc.command)
        assert "PT_SETUP" in proc.command
        proc.stdout.write(
            "PT_SETUP\t1\t1\t0\tnone\t1000\tLinux\tx86_64\t/home/fixture\n"
        )
        proc.exit(0)

    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        key = asyncssh.generate_private_key("ssh-ed25519")
        async with await asyncssh.create_server(
            Server, "127.0.0.1", 0, server_host_keys=[key], process_factory=process
        ) as listener:
            port = listener.get_port()
            path = Path(tmp) / "known_hosts"
            path.write_bytes(f"[127.0.0.1]:{port} ".encode() + key.export_public_key())
            env = {
                **os.environ,
                "PANETIDE_QA_PORT": str(port),
                "PANETIDE_QA_HOSTS": str(path),
                "PANETIDE_OFFLINE_QA": "1",
            }
            proc = await asyncio.create_subprocess_exec(sys.argv[1], env=env)
            assert await proc.wait() == 0
            assert challenges == ["login", "password", "code"], challenges
            assert len(commands) == 2
            print("Two probes, one password, one OTP")


asyncio.run(run())
