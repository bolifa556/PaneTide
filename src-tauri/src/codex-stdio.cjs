// Same app-server protocol on platforms without Codex's Unix daemon.
// No public listening port. Only this adapter inherits the per-chat I/O.
const { EventEmitter } = require('node:events')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')

module.exports = function stdio(request) {
  const api = new EventEmitter()
  api.readyState = 0
  const child = spawnCodex(request.executable, ['app-server', '--listen', 'stdio://'], {
    cwd: request.cwd,
    windowsHide: true,
    env: request.childEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout })
  child.once('spawn', () => {
    api.readyState = 1
    api.emit('open')
  })
  const failed = (error) => {
    if (api.readyState < 2) api.emit('error', error)
    api.terminate()
  }
  child.on('error', failed)
  child.stdin.on('error', failed)
  child.stdout.on('error', failed)
  lines.on('line', (line) => {
    if (line.length > 48 * 1024 * 1024) return failed(Error('app-server message too large'))
    api.emit('message', line)
  })
  child.once('close', () => {
    api.readyState = 3
    lines.close()
    api.emit('close')
  })
  api.pause = () => lines.pause()
  api.resume = () => lines.resume()
  api.send = (text, options, onWrite) => {
    if (api.readyState !== 1) {
      if (onWrite) onWrite(Error('Codex disconnected'))
      else throw Error('Codex disconnected')
    } else {
      child.stdin.write(options?.fin === false ? text : text + '\n', onWrite)
    }
  }
  api.terminate = () => {
    if (api.readyState === 3) return
    api.readyState = 2
    child.stdin.destroy()
    child.kill()
  }
  api.close = () => {
    if (api.readyState >= 2) return
    api.readyState = 2
    child.stdin.end()
    setTimeout(api.terminate, 1500).unref()
  }
  return api
}

// Node cannot safely execute a .cmd shim with an argv vector. Use the
// vendor's CLI in that same npm installation. Never interpolate a command
// string or fall back to another Codex on PATH.
function spawnCodex(executable, args, options) {
  if (process.platform === 'win32' && /\.cmd$/i.test(executable)) {
    const path = require('node:path')
    const fs = require('node:fs')
    const dir = path.dirname(executable)
    const modules = path.basename(dir) === '.bin' ? path.dirname(dir) : path.join(dir, 'node_modules')
    const root = path.join(modules, '@openai', 'codex')
    const binary = 'vendor/x86_64-pc-windows-msvc/bin/codex.exe'
    for (const folder of [
      path.join(root, 'node_modules/@openai/codex-win32-x64'),
      path.join(modules, '@openai/codex-win32-x64'),
      root,
    ]) {
      const file = path.join(folder, binary)
      if (fs.existsSync(file)) return spawn(file, args, options)
    }
    const script = path.join(root, 'bin/codex.js')
    if (fs.existsSync(script)) return spawn(process.execPath, [script, ...args], options)
    throw Error('请选择 Codex 的可执行文件或 npm 安装目录')
  }
  return spawn(executable, args, options)
}
module.exports.spawnCodex = spawnCodex
