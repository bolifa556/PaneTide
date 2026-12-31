// Local sessions share the installed Codex daemon. Do not give the daemon
// (which outlives this UI) the private, expiring pt entry of one conversation.
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const fs = require('node:fs')
const path = require('node:path')
module.exports = async function station(request) {
  const env = { ...process.env }
  const cli = env.PANETIDE_CLI
  if (!cli || !env.PANETIDE_CONTEXT || !env.PANETIDE_MACHINE) throw Error('missing bridge')
  const vars = {}
  for (const key of [
    'PANETIDE_CLI',
    'PANETIDE_CONTEXT',
    'PANETIDE_MACHINE',
    'PANETIDE_WORKSPACE',
    'PANETIDE_PYTHON',
  ]) {
    if (env[key]) vars['shell_environment_policy.set.' + key] = env[key]
  }
  const toolPath = env.PATH || env.Path || ''
  delete env.Path
  env.PATH = toolPath
    .split(path.delimiter)
    .filter((x) => x !== path.dirname(cli))
    .join(path.delimiter)
  for (const key of Object.keys(env)) {
    if (key.startsWith('PANETIDE_') || key.startsWith('NODE_') || key === 'CODEX_THREAD_ID')
      delete env[key]
  }
  if (process.platform === 'win32') {
    return { ...request, toolPath, local: true, vars, stdio: true, childEnv: env, structured: true }
  }
  async function daemon(action) {
    try {
      const { stdout } = await promisify(execFile)(
        request.executable,
        ['app-server', 'daemon', action],
        { env, timeout: 15000, maxBuffer: 65536, cwd: env.HOME },
      )
      return JSON.parse(stdout)
    } catch (err) {
      if (
        action === 'version' &&
        /connect/i.test(err.stderr) &&
        /no such file|connection refused/i.test(err.stderr)
      )
        return { status: 'notRunning' }
      throw err
    }
  }
  let info = await daemon('version')
  if (['notRunning', 'stopped'].includes(info.status)) {
    try {
      await daemon('start')
    } catch {
      /* A simultaneous first chat may have started it. */
    }
    info = await daemon('version')
  }
  if (info.status !== 'running' || !info.socketPath) throw Error('daemon')
  const socket = fs.realpathSync(info.socketPath)
  const st = fs.lstatSync(socket)
  if (!st.isSocket() || st.uid !== process.getuid() || st.mode & 0o077) throw Error('socket')
  return { ...request, toolPath, local: true, vars, socket, structured: true }
}
