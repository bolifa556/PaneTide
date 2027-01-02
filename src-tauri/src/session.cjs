// One trusted launch request. Only structured mode keeps the channel for turns.
const WebSocket = require('ws')
const { once } = require('node:events')
const { createInterface } = require('node:readline')

const { writerConflict } = require('./conversation.cjs')
const { accessLabel, modelsForAccount } = require('./codex-settings.cjs')

async function prepare(request) {
  const { socket, cwd, thread, context } = request
  const searchController = request.search ? new AbortController() : undefined
  const cancelSearch = () => searchController?.abort()
  if (searchController) input.once('line', cancelSearch)
  const stdio =
    request.stdio &&
    ((request.local && process.platform === 'win32') ||
      (request.remove && process.argv[2] === 'panetide-remove'))
  if (!stdio && !/^\/[a-zA-Z0-9_./-]+$/.test(socket)) throw Error('invalid private socket')
  const ws = stdio
    ? require('./codex-stdio.cjs')(request)
    : new WebSocket('ws+unix:' + socket + ':/', {
        handshakeTimeout: 4500,
        perMessageDeflate: false,
        maxPayload: 48 * 1024 * 1024,
      })
  const send = require('./images.cjs').writer(ws, request.executionEnvironment && request.chat)
  const reply = (text) => {
    void send(text).catch(() => ws.terminate())
  }
  let session, initialUsage
  const pending = new Map()
  let seq = 0
  const fail = () => {
    for (const p of pending.values()) p.reject(Error('Codex disconnected'))
    pending.clear()
  }
  ws.on('error', fail)
  ws.on('close', fail)
  ws.on('message', (bytes) => {
    let msg
    try {
      msg = JSON.parse(bytes.toString())
    } catch {
      return
    }
    if ('method' in msg) {
      if (
        !session &&
        thread &&
        msg.method === 'thread/tokenUsage/updated' &&
        msg.params?.threadId === thread
      ) {
        initialUsage = msg
        return
      }
      if (msg.method === 'thread/search/partial') {
        pending.get(msg.params?.requestId)?.partial?.(msg.params)
        return
      }
      if (session?.event(msg)) return
      if ('id' in msg)
        reply(
          JSON.stringify({
            id: msg.id,
            error: { code: -32601, message: 'No interactive tools in startup client' },
          }),
        )
      return
    }
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    if (msg.error) p.reject(Object.assign(Error(msg.error.message), { code: msg.error.code }))
    else p.resolve(msg.result)
  })
  await once(ws, 'open')
  const call = (method, params, signal, partial) => {
    signal?.throwIfAborted()
    const id = ++seq
    const cancel = () => {
      const request = pending.get(id)
      if (!request) return
      pending.delete(id)
      request.reject(Error('cancelled'))
      if (
        ws.readyState === WebSocket.OPEN &&
        (method === 'thread/sample' || method === 'thread/search/stream')
      )
        reply(JSON.stringify({ id: ++seq, method: method + '/cancel', params: { requestId: id } }))
    }
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, partial })
      signal?.addEventListener('abort', cancel, { once: true })
      send({ id, method, params }).catch((error) => {
        pending.delete(id)
        reject(error)
      })
    })
    return signal ? result.finally(() => signal.removeEventListener('abort', cancel)) : result
  }
  await call('initialize', {
    clientInfo: {
      name: 'panetide_terminal',
      title: 'PaneTide',
      version: require('../../package.json').version,
    },
    capabilities: { experimentalApi: true },
  })
  reply(JSON.stringify({ method: 'initialized' }))
  if (request.search) {
    const timer = setTimeout(cancelSearch, 3200)
    try {
      const result = await require('./codex-history.cjs').search(
        call,
        request.search,
        searchController.signal,
        (rows) => process.stdout.write('PT_PROGRESS ' + JSON.stringify(rows) + '\n'),
      )
      process.stdout.write(JSON.stringify(result) + '\n')
    } finally {
      clearTimeout(timer)
      cancelSearch()
      input.off('line', cancelSearch)
      ws.close()
      input.close()
    }
    return
  }
  if (request.remove) {
    // Verify the full attachment tree before deleting any member. Independent
    // forks are not attached children, even when they share a source turn.
    const { attachments } = require('./codex-history.cjs')
    const source = request.remove
    if (request.parent === source) throw Error('invalid parent')
    let current
    try {
      current = (await call('thread/read', { threadId: source, includeTurns: false })).thread
    } catch (error) {
      // A retry may follow a lost response. Only acknowledge an explicit
      // native not-found error, never a partial list or changed parent.
      if (!request.parent || !/thread not (?:found|loaded)|no rollout found/i.test(error.message))
        throw error
      for await (const { row } of attachments(call, request.parent)) if (row.id === source) throw error
      ws.close()
      return process.stdout.write(
        JSON.stringify(request.checkOnly ? { checked: source } : { removed: source }) + '\n',
        () => process.exit(0),
      )
    }
    if (request.parent && current.attachedToThreadId !== request.parent) throw Error('invalid parent')
    if (current.id !== source || current.status?.type === 'active') throw Error('busy')
    const seen = new Set([source])
    for (const parent of seen) {
      for await (const { row } of attachments(call, parent)) {
        if (seen.has(row.id)) throw Error('invalid tree')
        if (row.status?.type === 'active') throw Error('busy')
        seen.add(row.id)
      }
    }
    // Avoid removing companions only to discover that their parent cannot
    // be removed. A single deletion is already atomic in the native store.
    if (seen.size > 1) {
      for (const archived of [false, true]) {
        let cursor
        do {
          const page = await call('thread/list', {
            archived,
            limit: 64,
            cursor,
            sortKey: 'created_at',
            sortDirection: 'desc',
            modelProviders: [],
          })
          // The list projection can omit forkedFromId. Only inspect metadata
          // for newer candidates, never hydrate a transcript or export it.
          for (const row of page.data) {
            if (seen.has(row.id) || row.createdAt < current.createdAt) continue
            const origin =
              row.forkedFromId ||
              (await call('thread/read', { threadId: row.id, includeTurns: false })).thread.forkedFromId
            if (seen.has(origin)) throw Error('referenced')
          }
          cursor = page.data.at(-1)?.createdAt < current.createdAt ? null : page.nextCursor
        } while (cursor)
      }
    }
    if (!request.checkOnly)
      for (const threadId of [...seen].reverse()) await call('thread/delete', { threadId })
    ws.close()
    return process.stdout.write(
      JSON.stringify(request.checkOnly ? { checked: source } : { removed: source }) + '\n',
      () => process.exit(0),
    )
  }
  if (request.catalog) {
    const models = await modelsForAccount(call)
    ws.close()
    return process.stdout.write(JSON.stringify({ models }) + '\n', () => process.exit(0))
  }
  if (request.accessThread) {
    // Legacy live TUI without a permission status line. Rejoin only an
    // already-loaded thread, without overrides, turns or a settings update.
    const threadId = request.accessThread
    const loaded = await call('thread/loaded/list', {})
    let access
    if (loaded.data.includes(threadId)) {
      const current = await call('thread/resume', { threadId, excludeTurns: true })
      if (current.thread.id === threadId) access = accessLabel(current)
    }
    ws.close()
    process.stdout.write(JSON.stringify({ access }) + '\n', () => process.exit(0))
    return
  }
  if (request.observe) {
    const result = {}
    // Never subscribe, start a turn, or ask for transcript bodies when observing.
    for (let i = 0; i < request.observe.length; i += 8) {
      await Promise.all(
        request.observe.slice(i, i + 8).map(async (threadId) => {
          try {
            const { thread } = await call('thread/read', { threadId, includeTurns: false })
            const status = thread.status
            if (thread.id !== threadId) return
            if (status.type === 'idle') result[threadId] = 'idle'
            if (status.type === 'active')
              result[threadId] = status.activeFlags?.length ? 'waiting' : 'working'
          } catch {
            /* Unknown threads are left untouched. */
          }
        }),
      )
    }
    ws.close()
    process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0))
    return
  }
  // A daemon can outlive its client. Only rejoin a running turn when the
  // current pane still remembers that exact turn. Never take another writer.
  let readOnly = false,
    announced = false,
    readState,
    recovering
  const announce = (thread, access) => {
    if (announced) return
    announced = true
    process.stdout.write(JSON.stringify({ type: 'ready', thread, access }) + '\n')
  }
  if (request.structured && thread) {
    const metadata = await call('thread/read', { threadId: thread, includeTurns: false })
    const current = metadata.thread
    readState = metadata.readState
    if (current.id !== thread) throw Error('Wrong thread')
    if (current.status?.type === 'active') {
      readOnly = true
      if (!current.status.activeFlags?.length) {
        announce(thread)
        const request = new Promise((resolve) => {
          const finish = (line) => {
            clearTimeout(timer)
            input.off('line', finish)
            try {
              const msg = JSON.parse(line)
              resolve(msg.op === 'recover' ? msg.turnId : null)
            } catch {
              resolve(null)
            }
          }
          const timer = setTimeout(finish, 4000)
          input.once('line', finish)
        })
        process.stdout.write('{"type":"recover"}\n')
        const expected = await request
        if (typeof expected === 'string' && expected) {
          const { data } = await call('thread/turns/list', {
            threadId: thread,
            limit: 1,
            sortDirection: 'desc',
            itemsView: 'full',
            deferImages: true,
          })
          if (data[0]?.id === expected && data[0].status === 'inProgress') {
            recovering = expected
            readOnly = false
          }
        }
      }
    }
  }
  // A published Codex can run in a separate container. Bind every native tool to
  // the executor on the user's side of that boundary, including resumed chats.
  const endpoint = request.executionEnvironment
  if (endpoint) {
    try {
      await call('environment/add', endpoint)
    } catch (error) {
      // Some daemon versions reject a second registration of the same id.
      if (!/already exists|already registered|duplicate/i.test(error.message)) throw error
    }
    await call('environment/info', { environmentId: endpoint.environmentId })
  }
  const environments = endpoint ? [{ environmentId: endpoint.environmentId, cwd }] : undefined
  const overrides = {
    cwd,
    // The thread already carries its initial instructions on resume.
    ...((!thread || request.local) && context ? { developerInstructions: context } : {}),
    // Commands run in the shared daemon, not the tmux client. Scope both
    // values to this thread without changing login files or other sessions.
    config: {
      // Codex otherwise retains the idle writer for a minute after the last unsubscribe.
      ...(request.structured ? { thread_unload_delay_secs: 1 } : {}),
      ...(request.toolPath
        ? {
            ...request.vars,
            'shell_environment_policy.set.PATH': request.toolPath,
            'shell_environment_policy.set.PANETIDE_CHAT': request.chat,
            ...(request.structured
              ? {
                  'shell_environment_policy.set.PANETIDE_ROUTE': request.owner,
                  'shell_environment_policy.set.PANETIDE_GENERATION': request.generation,
                }
              : {}),
          }
        : {}),
    },
  }
  if (!thread && request.project?.native) overrides.projectId = request.project.native
  else if (!thread && request.project) {
    const project = request.project
    try {
      const created = await call('project/create', {
        name: project.name,
        idempotencyKey: 'panetide-' + project.id,
        roots: project.remote || endpoint ? [] : [{ path: cwd }],
      })
      if (created.project?.id) overrides.projectId = created.project.id
    } catch (e) {
      if (!/method not found|unknown method|-32601/i.test(String(e))) throw e
    }
  }
  // Fork only on first open. Subsequent launches resume the recorded child
  // even after its source is removed. The new workspace/pt lease is explicit.
  const fork = !thread && request.fork
  const resume = async () => {
    if (!readOnly) {
      try {
        return await call('thread/resume', { ...overrides, threadId: thread, excludeTurns: true })
      } catch (e) {
        if (!request.structured || !writerConflict(e)) throw e
        readOnly = true
      }
    }
    return { thread: { id: thread } }
  }
  const result = thread
    ? await resume()
    : fork
      ? await call('thread/fork', {
          cwd,
          config: overrides.config,
          threadId: fork.threadId,
          ...(fork.lastTurnId?.startsWith('before:')
            ? { beforeTurnId: fork.lastTurnId.slice(7) }
            : { lastTurnId: fork.lastTurnId }),
          excludeTurns: true,
          attachToSource: false,
        })
      : await call('thread/start', {
          ...overrides,
          ...(environments ? { environments } : {}),
          historyMode: 'paginated',
        })
  const id = result.thread.id
  if (fork) {
    if (
      !id ||
      id === fork.threadId ||
      result.thread.attachedToThreadId ||
      (result.thread.forkedFromId && result.thread.forkedFromId !== fork.threadId)
    )
      throw Error('invalid branch')
    if (overrides.projectId && result.thread.projectId !== overrides.projectId)
      await call('thread/metadata/update', { threadId: id, projectId: overrides.projectId })
  }
  if (thread && id !== thread) throw Error('Wrong thread')
  // A new thread has no rollout until materialized. Only the brand-new, empty thread is read.
  if (!thread && !fork)
    readState = (await call('thread/read', { threadId: id, includeTurns: true })).readState
  if (readState && !result.readState) result.readState = readState
  announce(id, accessLabel(result))
  if (request.structured) {
    clearTimeout(hardStop)
    ws.once('close', () => process.exit(0))
    let leaving = false
    async function release() {
      if (leaving) return
      leaving = true
      session?.cancelPrediction()
      // Relinquish our subscriptions on clean detach. A running turn is never interrupted.
      const threads = readOnly ? [] : [id, ...companions]
      await Promise.allSettled(threads.map((threadId) => call('thread/unsubscribe', { threadId })))
      ws.close()
    }
    process.stdin.once('end', release)
    // Only attached companions and verified, live children may use this lease.
    const workers = new Map()
    const companions = new Set()
    const save = () => {
      if (!request.companionPath) return
      const fs = require('node:fs')
      const threads = [...workers.keys(), ...companions]
      if (!threads.length) {
        fs.rmSync(request.companionPath, { force: true })
        return
      }
      const tmp = request.companionPath + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ parent: id, threads }), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, request.companionPath)
    }
    const bind = (thread, attached) => {
      if (attached) companions.add(thread)
      else {
        companions.delete(thread)
        for (const [worker, parent] of workers) if (parent === thread) workers.delete(worker)
      }
      save()
    }
    const worker = (parent, peer, running) => {
      if (parent !== id && !companions.has(parent)) return
      if (running && workers.size < 100) workers.set(peer, parent)
      else if (!running) workers.delete(peer)
      save()
    }
    session = require('./conversation.cjs')(
      { send: reply, pause: () => ws.pause(), resume: () => ws.resume() },
      call,
      input,
      id,
      {
        cwd,
        modelsForAccount: () => modelsForAccount(call),
        environments,
        readOnly,
        recovering,
        bind,
        worker,
        config: overrides.config,
      },
    )
    if (initialUsage) session.event(initialUsage)
    await session.open(result, !thread && !fork)
    // Only this event loop can atomically check the native turn, its side
    // conversations and outstanding approvals before releasing the lease.
    if (!readOnly && request.transferPath && !leaving) {
      const proof =
        process.platform === 'win32' ? require('node:crypto').randomUUID().replaceAll('-', '') : ''
      const server = require('node:net').createServer((socket) => {
        socket.setTimeout(650, () => socket.destroy())
        socket.on('error', () => {})
        let packet = ''
        socket.on('data', (data) => {
          packet += data.toString()
          if (packet.length <= proof.length) return
          socket.pause()
          if (packet.length !== proof.length + 1 || !packet.startsWith(proof)) return socket.destroy()
          if (leaving || session.busy() || workers.size) return socket.end('b')
          if (packet.at(-1) !== 'c') return socket.end('i')
          input.close()
          server.close()
          socket.end('y')
          process.stdout.write(JSON.stringify({ type: 'transferred' }) + '\n')
          void release()
        })
      })
      server.on('error', () => {}) // An unavailable handoff never stops a chat.
      if (proof)
        server.listen(0, '127.0.0.1', () => {
          try {
            require('node:fs').writeFileSync(
              request.transferPath,
              server.address().port + '\n' + proof,
              { flag: 'wx', mode: 0o600 },
            )
          } catch {
            server.close()
          }
        })
      else server.listen(request.transferPath)
    }
    return
  }
  // Keep this subscription until codex resume owns the conversation. Releasing earlier
  // can unload the thread together with the per-thread tools and identity.
  process.stdin.once('end', () => ws.close())
}

const hardStop = setTimeout(() => process.exit(1), 60000)
hardStop.unref()
const input = createInterface({ input: process.stdin })
async function boot(line, local = false) {
  try {
    const req = JSON.parse(line)
    await prepare(local ? await require('./station.cjs')(req) : req)
  } catch (e) {
    // Do not forward untrusted daemon error strings, config values or tool arguments.
    const reason =
      e.message === 'referenced' || /forked history still references/.test(e.message)
        ? 'referenced'
        : e.message === 'busy' ||
            /active writer|thread is (?:still )?(?:running|active|in use)/i.test(e.message)
          ? 'busy'
          : /routing discovery timed out|account\/read.*timed out/i.test(e.message)
            ? 'timeout'
            : /no rollout found|thread not found/i.test(e.message)
              ? 'missing'
              : 'failed'
    if (local) process.exit(reason === 'busy' ? 72 : reason === 'missing' ? 77 : 78)
    process.stdout.write(JSON.stringify({ error: reason }) + '\n', () => process.exit(1))
  }
}
if (process.argv[1] === 'panetide-station') {
  const line = process.env.PANETIDE_BOOT
  delete process.env.PANETIDE_BOOT
  void boot(line, true)
} else if (process.argv[2] === 'panetide-remove') {
  void boot(process.argv[3])
} else input.once('line', (line) => void boot(line))
