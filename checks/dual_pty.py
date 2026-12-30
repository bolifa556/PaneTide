"""Run two native Codex TUIs in a shared temporary home without sending prompts."""
import fcntl, os, pty, select, struct, subprocess, tempfile, termios, time, shutil
from pathlib import Path

with tempfile.TemporaryDirectory() as folder:
    (Path(folder)/'auth.json').write_text('{"OPENAI_API_KEY":"sk-test-placeholder"}')
    env = dict(HOME=folder, CODEX_HOME=folder, PATH=os.environ['PATH'],
               TERM='xterm-256color', LANG='en_US.UTF-8',
               OPENAI_BASE_URL='http://127.0.0.1:1/v1')
    clients = {}
    def start(width):
        master, slave = pty.openpty()
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH',32,width,0,0))
        try:
            clients[master] = subprocess.Popen(['codex'], env=env, cwd=folder, stdin=slave,
                stdout=slave, stderr=slave, start_new_session=True,
                preexec_fn=lambda: fcntl.ioctl(0,termios.TIOCSCTTY,0))
        finally:
            os.close(slave)
        return master

    def read(seconds):
        outputs = {fd:bytearray() for fd in clients}
        end = time.monotonic()+seconds
        while time.monotonic()<end:
            for fd in select.select(list(clients),[],[],.1)[0]:
                chunk = os.read(fd,16384)
                if not chunk: raise RuntimeError('closed terminal')
                outputs[fd].extend(chunk)
                if b'\033[6n' in chunk: os.write(fd,b'\033[1;1R')
                if b'\033[c' in chunk: os.write(fd,b'\033[?1;2c')
        return outputs
    def daemon(action):
        return subprocess.run(['codex','app-server','daemon',action],env=env,cwd=folder,
            capture_output=True,text=True,timeout=8)
    try:
        a=start(110)
        read(2)
        b=start(84)
        read(2)
        print('PIDs', [p.pid for p in clients.values()])
        print(daemon('version').stdout)
        if shutil.which('lsof'):
            result=subprocess.run(['lsof','-a','-p',','.join(str(p.pid) for p in clients.values()),'-U'],capture_output=True,text=True)
            peers = {line.split('->')[-1].strip():line.split()[1] for line in result.stdout.splitlines() if '->' in line}
            sockets = subprocess.run(['lsof','-a','-c','codex','-U'],capture_output=True,text=True)
            for line in sockets.stdout.splitlines():
                fields=line.split()
                if len(fields)>5 and fields[5] in peers and fields[1] not in peers.values():
                    print('client',peers[fields[5]],'peer PID',fields[1])
                    print(subprocess.run(['ps','-p',fields[1],'-o','command='],capture_output=True,text=True).stdout[:280])
                if folder in line and 'control.sock' in line: print('daemon socket owner',fields[1])
        os.write(a,b'ALPHA472')
        os.write(b,b'BRAVO638')
        output=read(1)
        for fd,own,other in [(a,b'ALPHA472',b'BRAVO638'),(b,b'BRAVO638',b'ALPHA472')]:
            print(own,own in output[fd], 'other',other in output[fd])
            if own not in output[fd] or other in output[fd]:
                raise RuntimeError('check terminal rendering')
        clients[a].terminate()
        clients[a].wait(timeout=6)
        os.close(a)
        del clients[a]
        os.write(b,b'CONTINUE99')
        if b'CONTINUE99' not in read(1)[b]: raise RuntimeError('B unavailable')
        print('B still editable')
    finally:
        for fd,p in clients.items():
            p.terminate()
            try: p.wait(timeout=4)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            os.close(fd)
        daemon('stop')
        time.sleep(2)
