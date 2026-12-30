#!/usr/bin/env python3
"""Exercise the shipped CLI over a real loopback OpenSSH Unix forward.
Only the fixed test marker is accepted. The SSH fixture never runs commands.
"""

import asyncio
import json
import struct
import sys
import tempfile
import uuid
from pathlib import Path

import asyncssh


async def exercise(root):
    route, chat, ticket = (uuid.uuid4() for _ in range(3))
    data = root / ".panetide"
    data.mkdir()
    remote = data / f"d-{route.hex}.sock"
    local = root / "target"
    helper = root / "tmux"
    helper.write_text(f"#!/bin/sh\necho {route}\n")
    helper.chmod(0o700)
    host = asyncssh.generate_private_key("ssh-ed25519")
    user = asyncssh.generate_private_key("ssh-ed25519")
    key = root / "id"
    key.write_bytes(user.export_private_key())
    key.chmod(0o600)

    class Server(asyncssh.SSHServer):
        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, public):
            return username == "fixture" and public == user.convert_to_public()

        def unix_server_requested(self, listen_path):
            return listen_path == str(remote)

    calls = []

    async def device(r, w):
        try:
            packet = json.loads(await r.readline())
            if not calls:
                assert packet == {
                    "chatId": str(chat),
                    "tool": "terminal_connect",
                    "args": {
                        "device": "Mac",
                        "mode": "exec",
                        "command": "printf marker",
                    },
                }
                answer = {"terminal": 1, "route": str(route), "reverse": str(ticket)}
                w.write(
                    json.dumps({"ok": True, "result": json.dumps(answer)}).encode()
                    + b"\n"
                )
            else:
                assert packet == {"reverse": str(ticket)}
                w.write(b"1")
                await w.drain()
                assert await r.readexactly(5) == struct.pack("!BI", 2, 0)
                w.write(
                    struct.pack("!BI", 11, 6)
                    + b"marker"
                    + struct.pack("!BII", 13, 4, 23)
                )
            calls.append(packet)
            await w.drain()
        finally:
            w.close()

    async with (
        await asyncio.start_unix_server(device, path=local),
        await asyncssh.create_server(
            Server, "127.0.0.1", 0, server_host_keys=[host]
        ) as listener,
    ):
        port = listener.get_port()
        known = root / "known_hosts"
        known.write_bytes(f"[127.0.0.1]:{port} ".encode() + host.export_public_key())
        ssh = await asyncio.create_subprocess_exec(
            "ssh",
            "-N",
            "-F",
            "/dev/null",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "IdentityAgent=none",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            f"UserKnownHostsFile={known}",
            "-o",
            "ExitOnForwardFailure=yes",
            "-i",
            str(key),
            "-R",
            f"{remote}:{local}",
            "-p",
            str(port),
            "fixture@127.0.0.1",
        )
        try:
            while not remote.exists():
                assert ssh.returncode is None
                await asyncio.sleep(0.02)
            cli = await asyncio.create_subprocess_exec(
                sys.executable,
                "src-tauri/src/panetide_cli.py",
                "--chat",
                str(chat),
                "device",
                "Mac",
                "printf marker",
                env={"HOME": str(root), "PATH": str(root)},
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
            )
            try:
                output, _ = await cli.communicate()
                assert cli.returncode == 23 and output == b"marker" and len(calls) == 2
            finally:
                if cli.returncode is None:
                    cli.kill()
                    await cli.wait()
        finally:
            if ssh.returncode is None:
                ssh.terminate()
            await ssh.wait()
    print("CLI control and terminal streams passed through one isolated SSH login")


with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
    asyncio.run(asyncio.wait_for(exercise(Path(tmp)), 15))
