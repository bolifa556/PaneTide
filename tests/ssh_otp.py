"""One disposable keyboard-interactive login. No real password, key or remote host."""

import asyncio
import json
import os
import shlex
import sys
import tempfile
from pathlib import Path

import asyncssh


async def run():
    cycles = int(os.getenv("PANETIDE_OTP_CYCLES", "1"))
    assert 1 <= cycles <= 1000
    events = []
    commands = []
    complete = asyncio.Event()

    class Server(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def kbdint_auth_supported(self):
            return True

        def get_kbdint_challenge(self, username, lang, submethods):
            events.append(username)
            return "", "", "", [("Fixture verification:", False)]

        def validate_kbdint_response(self, username, responses):
            return username == "fixture" and responses == ["fixture-only"]

    async def process(proc):
        if proc.command == "probe":
            complete.clear()
        commands.append(proc.command)
        if os.getenv("PANETIDE_TEST_CASE") == "shared_authenticated_master":
            if proc.command == "probe":
                proc.stdout.write(b"ok\n")
            elif "draft_models(sys.argv[1])" in proc.command:
                assert not proc.get_terminal_type()
                assert (
                    "/usr/bin/codex" in proc.command
                    and "/opt/fixture" not in proc.command
                )
                proc.stdout.write(
                    b'[{"id":"fixture-one","name":"Model A","efforts":["medium"]}]\n'
                )
            elif (
                "rateLimitsByLimitId" in proc.command
                and "/opt/fixture/other-codex" in proc.command
            ):
                assert not proc.get_terminal_type()
                proc.stdout.write(b'{"email":"second@test.invalid","remaining":47}\n')
            elif "rateLimitsByLimitId" in proc.command:
                assert not proc.get_terminal_type()
                assert (
                    "/usr/bin/codex" in proc.command
                    and "/opt/fixture" not in proc.command
                )
                proc.stdout.write(
                    b'{"email":"example@test.invalid","remaining":53,"secret":"never-forward","meters":[{"period":"5h","remaining":57},{"period":"balance","remaining":85}]}\n'
                )
            elif "projectOnly" in proc.command:
                assert not proc.get_terminal_type()
                args = json.loads(await proc.stdin.read())
                assert args.get("projectOnly") is True and not args.get("stream")
                assert args["cwd"] == str(root / "workspace")
                read = await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-I",
                    str(
                        Path(__file__).resolve().parents[1]
                        / "src-tauri/src/document_read.py"
                    ),
                    cwd=root,
                    env={"HOME": str(root)},
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                result, err = await read.communicate(json.dumps(args).encode())
                proc.stdout.write(result)
                proc.stderr.write(err)
                proc.exit(read.returncode)
                return
            elif "附件传输未完成" in proc.command:
                assert not proc.get_terminal_type()
                args = shlex.split(proc.command)[-3:]
                assert args[1] in ("image.png", "large.bin")
                script = Path(__file__).resolve().parents[1] / "src-tauri/src/upload.py"
                upload = await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-I",
                    str(script),
                    *args,
                    cwd=root,
                    env={"HOME": str(root)},
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                )
                data, _ = await upload.communicate(await proc.stdin.read())
                assert upload.returncode == 0
                proc.stdout.write(data)
            elif "@panetide_channel" in proc.command:
                owner, rows = json.loads(await proc.stdin.read())
                assert not os.getenv("PANETIDE_TEST_STRUCTURED") and len(rows) == 1
                (root / "released").write_text(json.dumps([owner, *rows[0]]))
            elif "PTBUS1" in proc.command:
                # Real SSH transport and multiplexing, with no access to a
                # local Agent. The fixture substitutes only the final worker.
                assert not proc.get_terminal_type() and os.getenv(
                    "PANETIDE_TEST_STRUCTURED"
                )
                script = (
                    Path(__file__).resolve().parents[1] / "src-tauri/src/chat_bus.py"
                )
                worker = (
                    "import sys; print('SHARED-CHANNEL',flush=True); sys.stdin.read()"
                )
                relay = await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-I",
                    "-u",
                    "-c",
                    script.read_text() + "\nmain('a'*64,sys.argv[1])",
                    worker,
                    env={"HOME": str(root)},
                    cwd=root,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                )

                async def upstream():
                    try:
                        while data := await proc.stdin.read(65536):
                            relay.stdin.write(data)
                            await relay.stdin.drain()
                    finally:
                        relay.stdin.close()

                task = asyncio.create_task(upstream())
                try:
                    while data := await relay.stdout.read(65536):
                        proc.stdout.write(data)
                        await proc.stdout.drain()
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    await relay.wait()
            else:
                assert ".panetide/runtime" in proc.command
                assert not os.getenv("PANETIDE_TEST_STRUCTURED")
                proc.stdout.write(b"SHARED-CHANNEL\n")
                await proc.stdin.read()
            proc.exit(0)
            return
        if proc.command == "upload":
            assert await proc.stdin.read() == b"x" * 262144
            proc.stdout.write(b"received\n")
        else:
            proc.stdout.write(b"ok\n")
        if commands[-10:].count("pty") == 9 and "upload" in commands[-10:]:
            complete.set()
        if proc.command != "probe":
            await asyncio.wait_for(complete.wait(), timeout=10)
        proc.exit(0)

    key = asyncssh.generate_private_key("ssh-ed25519")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        if os.getenv("PANETIDE_TEST_CASE") == "shared_authenticated_master":
            (root / ".panetide").mkdir(mode=0o700)
            (root / ".panetide/runtime").mkdir(mode=0o700)
            folder = root / "workspace"
            folder.mkdir()
            (folder / "report.md").write_bytes(b"a" * 524288 + b"verified")
            (root / "unrelated.md").write_bytes(b"outside")
            (folder / "other.md").symlink_to(root / "unrelated.md")
        helper = root / "prompt"
        helper.write_text("#!/bin/sh\necho fixture-only\n")
        helper.chmod(0o700)
        async with await asyncssh.create_server(
            Server,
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
            child = await asyncio.create_subprocess_exec(
                "cargo",
                "test",
                "--locked",
                "--manifest-path",
                "src-tauri/Cargo.toml",
                os.getenv("PANETIDE_TEST_CASE", "multiplex::tests::otp_reuse"),
                "--",
                "--ignored",
                "--nocapture",
                env={
                    **os.environ,
                    "PANETIDE_OTP_FIXTURE": tmp,
                    "PANETIDE_OTP_PORT": str(port),
                },
            )
            assert await child.wait() == 0
    assert events == ["fixture"] * cycles, len(events)
    if os.getenv("PANETIDE_TEST_CASE") == "shared_authenticated_master":
        expect_upload = bool(os.getenv("PANETIDE_TEST_STRUCTURED"))
        assert (
            len(commands) == (10 if expect_upload else 9) and commands[0] == "probe"
        ), len(commands)
        print(
            "Remote peer read two versioned blocks over one SSH master. Unrelated chats, links outside the project and removed instances were refused."
        )
        if expect_upload:
            print(
                "Two devices, one SSH master: PNG + multipart file verified on target"
            )
        print(
            "One 2FA login served two agent instances, one draft menu and a peer session. Removing one instance left the other available."
        )
        return
    assert len(commands) == cycles * 11
    for start in range(0, len(commands), 11):
        assert sorted(commands[start : start + 11]) == ["probe"] + ["pty"] * 9 + [
            "upload"
        ]
    print("Verified login cycles", cycles)
    print(
        "One challenge for a probe, nine concurrent PTYs and a 256 KiB upload. Master loss blocked silent reauthentication."
    )


asyncio.run(run())
