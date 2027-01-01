// Read-only app-server handshake. No thread, project creation, tool call or login.
const { spawnCodex } = require('./codex-stdio.cjs')
const { createInterface } = require('node:readline')
const { discover, settings, modelsForAccount } = require('./codex-settings.cjs')
const skillIndex = require('./codex-skills.cjs')

async function menu(call, cwd, needModels) {
  const [options, config, features, models, skills] = await Promise.all([
    discover(call, cwd),
    call('config/read', { cwd, includeLayers: false })
      .then((v) => v.config)
      .catch(() => null),
    call('experimentalFeature/list', { limit: 500 })
      .then((v) => v.data)
      .catch(() => []),
    needModels ? modelsForAccount(call).catch(() => []) : undefined,
    skillIndex(call, cwd)
      .list(new Set())
      .catch(() => undefined),
  ])
  // A nullable reviewer in config/read means that the default is inherited.
  // The active thread reports the effective policy again before the first send.
  const { profiles, modes } = settings(options, {
    model: config?.model,
    approvalsReviewer: config?.approvals_reviewer,
    supportsReviewer: config && Object.hasOwn(config, 'approvals_reviewer'),
  }).describe()
  const goal = features.some((f) => f.name === 'goals' && f.enabled === true)
  return {
    models,
    settings: { profiles, modes },
    caps: { files: true, images: true, skills: !!skills, goal },
    ...skills,
  }
}

async function inspect(executable, cwd, needModels) {
  const child = spawnCodex(executable, ['app-server'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const pending = new Map()
  let seq = 0
  function end() {
    for (const p of pending.values()) p.reject(Error('closed'))
    pending.clear()
    child.stdin.end()
  }
  child.on('error', end)
  child.stdin.on('error', end)
  const input = createInterface({ input: child.stdout })
  input.on('close', end)
  const write = (value) => child.stdin.write(JSON.stringify(value) + '\n')
  input.on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg?.method) {
      if (msg.id != null)
        write({ id: msg.id, error: { code: -32601, message: 'Unavailable during setup' } })
      return
    }
    const entry = pending.get(msg?.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.error) entry.reject(Error('unavailable'))
    else entry.resolve(msg.result)
  })
  function call(method, params) {
    return new Promise((resolve, reject) => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return reject(Error('closed'))
      const id = ++seq
      pending.set(id, { resolve, reject })
      write({ id, method, params })
    })
  }
  const timer = setTimeout(end, 20000)
  try {
    await call('initialize', {
      clientInfo: {
        name: 'panetide_terminal',
        title: 'PaneTide',
        version: require('../../package.json').version,
      },
      capabilities: { experimentalApi: true },
    })
    write({ method: 'initialized' })
    return await menu(call, cwd, needModels)
  } finally {
    clearTimeout(timer)
    end()
    setTimeout(() => child.kill('SIGKILL'), 1000).unref()
  }
}
if (require.main === module || process.argv[1] === '-') {
  inspect(process.argv[2], process.argv[3], process.argv[4] === '1')
    .then((result) => console.log(JSON.stringify(result)))
    .catch(() => {
      process.exitCode = 1
    })
}
module.exports = menu
