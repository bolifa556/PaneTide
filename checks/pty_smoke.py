"""Local Unix PTY smoke test. No prompt or real credentials required."""
import fcntl, os, pty, select, struct, subprocess, tempfile, termios, time
from pathlib import Path

with tempfile.TemporaryDirectory() as folder:
    home = Path(folder)
    (home/'auth.json').write_text('{"OPENAI_API_KEY":"sk-test-placeholder"}')
    (home/'config.toml').write_text("""[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = "cat > session-test.json"
""")
    env = dict(HOME=folder, CODEX_HOME=folder, PATH=os.environ['PATH'],
               TERM='xterm-256color', LANG='en_US.UTF-8',
               OPENAI_BASE_URL='http://127.0.0.1:1/v1')
    master, slave = pty.openpty()
    def resize(rows, columns):
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))
    resize(32, 110)
    proc = subprocess.Popen(['codex'], env=env, cwd=folder, stdin=slave,
                            stdout=slave, stderr=slave, start_new_session=True,
                            preexec_fn=lambda: fcntl.ioctl(0,termios.TIOCSCTTY,0))
    os.close(slave)
    def read(seconds):
        data = bytearray()
        end = time.monotonic()+seconds
        while time.monotonic()<end and proc.poll() is None:
            if select.select([master], [], [], .15)[0]:
                chunk = os.read(master, 8192)
                if not chunk: break
                data.extend(chunk)
                if b'\033[6n' in chunk: os.write(master,b'\033[1;1R')
                if b'\033[c' in chunk: os.write(master,b'\033[?1;2c')
        return data
    try:
        first = read(2.5)
        resize(26, 76)
        second = read(1)
        print('initial bytes',len(first),'ANSI',b'\033[' in first,
              'composer',b'Ask Codex' in first,'after resize', len(second),
              'running',proc.poll() is None)
        if (home/'session-test.json').exists():
            import json
            event = json.loads((home/'session-test.json').read_text())
            print('hook',event.get('hook_event_name'),'id received',bool(event.get('session_id')))
        else:
            print('no SessionStart observed')
        if not first or not second or proc.poll() is not None: raise SystemExit(1)
    finally:
        proc.terminate()
        try: proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        os.close(master)
