// The gateway already runs as the SSH user. Parent stdin owns the PTY lifetime.
// Never start a shell in the provider container or use the Agent's credentials.
const runner = String.raw`
import fcntl,json,os,pty,select,signal,struct,sys,termios,time
def size(fd,cols,rows):
    cols=max(2,min(800,int(cols)))
    rows=max(1,min(400,int(rows)))
    fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',rows,cols,0,0))
pid,fd=pty.fork()
if not pid:
    os.execv('/bin/sh',['/bin/sh','-i'])
size(fd,*sys.argv[1:3])
def stop(*_):
    raise SystemExit(1)
signal.signal(signal.SIGTERM,stop)
signal.signal(signal.SIGHUP,stop)
pending=bytearray()
try:
    while True:
        ready=select.select([fd,0],[],[])[0]
        if 0 in ready:
            chunk=os.read(0,32768)
            if not chunk:break
            pending.extend(chunk)
            if len(pending)>8388608:break
            while (i:=pending.find(10))>=0:
                m=json.loads(pending[:i])
                del pending[:i+1]
                if m['action']=='resize':size(fd,m['cols'],m['rows'])
                elif m['action']=='input':
                    data=memoryview(m['text'].encode())
                    while data:
                        writable=select.select([fd],[fd],[],1)
                        if writable[0]:
                            output=os.read(fd,32768)
                            if not output:raise EOFError
                            sys.stdout.buffer.write(output)
                            sys.stdout.buffer.flush()
                        if writable[1]:data=data[os.write(fd,data[:4096]):]
        if fd in ready:
            output=os.read(fd,32768)
            if not output:break
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()
except (OSError,EOFError):
    pass
finally:
    os.close(fd)
    for action in (signal.SIGHUP,signal.SIGKILL):
        if os.waitpid(pid,os.WNOHANG)[0]:break
        try:os.killpg(pid,action)
        except ProcessLookupError:pass
        time.sleep(.06)
    else:os.waitpid(pid,0)
`
module.exports = ({ cwd, config }, emit) => {
  let current
  const shell = (msg) => {
    if (msg.action === 'start' && !current) {
      const env = { ...process.env, TERM: 'xterm-256color' }
      for (const key of ['PATH', 'PANETIDE_ROUTE', 'PANETIDE_CHAT', 'PANETIDE_GENERATION']) {
        const v = config?.['shell_environment_policy.set.' + key]
        if (v) env[key] = v
      }
      const child = require('node:child_process').spawn(
        'python3',
        ['-I', '-c', runner, String(msg.cols || 80), String(msg.rows || 24)],
        { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] },
      )
      current = child
      child.stdin.on('error', () => {})
      child.stdout.on('data', (bytes) => {
        emit('shellData', { text: bytes.toString('base64') })
        if (process.stdout.writableNeedDrain) {
          child.stdout.pause()
          process.stdout.once('drain', () => child.stdout.resume())
        }
      })
      const done = (code) => {
        if (current !== child) return
        current = undefined
        emit('shellExit', { code: code ?? -1 })
      }
      child.once('error', () => done(-1))
      child.once('close', done)
    } else if (current) {
      if (msg.action === 'stop') {
        const p = current
        p.stdin.end()
        setTimeout(() => {
          if (current === p) p.kill()
        }, 1500).unref()
      } else if (
        (msg.action === 'input' && typeof msg.text === 'string') ||
        (msg.action === 'resize' && Number.isInteger(msg.rows) && Number.isInteger(msg.cols))
      ) {
        if (!current.stdin.destroyed && !current.stdin.writableEnded)
          current.stdin.write(JSON.stringify(msg) + '\n')
      }
    }
  }
  shell.busy = () => !!current
  return shell
}
