// Protocol-only smoke checks. No live API, tool invocation or agent traffic.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const conversation = require('../src-tauri/src/conversation.cjs')

async function exercise() {
  const out = [],
    stdin = new EventEmitter(),
    writes = []
  let valid = true
  const samples = [],
    nativePredictions = [],
    reads = []
  let queue = [],
    direct = false
  const rpc = async (method, params, signal) => {
    if (method === 'thread/prediction/request') {
      nativePredictions.push(params)
      if (direct) return {}
      throw Object.assign(Error('unavailable'), { code: -32601 })
    }
    if (method === 'thread/queue/list') return { data: queue }
    if (method === 'thread/readState/update') {
      reads.push(params)
      return { readState: { revision: 'marked', firstUnread: null } }
    }
    if (method === 'thread/searchOccurrences') {
      return params.cursor
        ? { data: [{ itemId: 'second', snippet: '第二个' }] }
        : { data: [{ itemId: 'first', snippet: '第一个' }], nextCursor: 'next' }
    }
    if (method === 'thread/sample')
      return new Promise((resolve, reject) => samples.push({ params, signal, resolve, reject }))
    if (method === 'thread/read')
      return {
        thread: {
          id: params.threadId,
          parentThreadId: valid ? 'root' : 'not-root',
          status: { type: 'active', activeFlags: [] },
        },
      }
    if (method === 'thread/turns/list')
      return {
        data: params.threadId === 'helper' ? [{ id: 'act', status: 'inProgress', items: [] }] : [],
      }
    if (method === 'turn/steer') writes.push(params)
    if (method === 'thread/list') return { data: [] }
    return {}
  }
  const print = process.stdout.write
  process.stdout.write = (v) => {
    out.push(JSON.parse(v))
    return true
  }
  try {
    const env = {}
    const chat = conversation({}, rpc, stdin, 'root', env)
    await chat.open()
    const event = (method, data = {}) =>
      chat.event({ method, params: { threadId: 'root', turnId: 'first', ...data } })
    const send = async (msg) => {
      stdin.emit('line', JSON.stringify(msg))
      await new Promise(setImmediate)
    }
    event('thread/readState/changed', {
      readState: { revision: 'read', firstUnread: { type: 'turn', turnId: 'x' } },
    })
    await send({ op: 'markRead', token: 'stale' })
    assert.equal(reads.length, 0)
    await send({ op: 'markRead', token: 'read' })
    assert.deepEqual(reads, [
      { expectedRevision: 'read', operation: { type: 'read' }, threadId: 'root' },
    ])
    assert.equal(out.at(-1).unread, false)
    await send({ op: 'find', requestId: 'search', query: '个' })
    assert.deepEqual(
      out.filter((row) => row.type === 'occurrences').flatMap((row) => row.matches.map((x) => x.id)),
      ['first', 'second'],
    )
    queue = [
      { id: 'external', clientUserMessageId: 'receipt', input: [{ type: 'text', text: 'check' }] },
    ]
    event('thread/queue/changed')
    await new Promise(setImmediate)
    assert.deepEqual(out.at(-1).queue, [{ id: 'external', requestId: 'receipt', text: 'check' }])
    event('thread/status/changed', { status: { type: 'active' } })
    assert.equal(out.at(-1).state, 'active')
    event('thread/name/updated', { threadName: '新标题' })
    assert(out.at(-1).external && out.at(-1).name === '新标题')
    event('turn/started', { turn: { id: 'net' } })
    event('model/rerouted', { turnId: 'net', toModel: 'backup' })
    assert.equal(out.at(-1).text, 'backup')
    const diff = 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new\n'
    event('turn/diff/updated', { turnId: 'net', diff: diff.replace('new', 'NEVER_LOG') })
    event('turn/diff/updated', { turnId: 'net', diff })
    event('turn/completed', { turn: { id: 'net', status: 'completed' } })
    assert.deepEqual(
      out.filter((m) => m.kind === 'turnDiff').map((m) => m.changes[0].path),
      ['app.ts'],
    )
    event('turn/started', { turn: { id: 'undo' } })
    event('turn/diff/updated', { turnId: 'undo', diff })
    event('turn/diff/updated', { turnId: 'undo', diff: '' })
    event('turn/completed', { turn: { id: 'undo', status: 'completed' } })
    assert.deepEqual(out.filter((m) => m.kind === 'turnDiff').at(-1).changes, [])
    event('turn/started', { turn: { id: 'first', startedAt: Math.floor(Date.now() / 1000) - 2811 } })
    assert(out.at(-1).elapsedMs >= 2811000 && out.at(-1).elapsedMs < 2813000)
    event('item/reasoning/textDelta', { itemId: 'r1', delta: 'NEVER_LOG' })
    event('item/reasoning/summaryTextDelta', {
      itemId: 'r1',
      summaryIndex: 0,
      delta: 'Reviewing changes',
    })
    assert.equal(out.at(-1).text, 'Reviewing changes')
    event('error', {
      error: { message: 'Reconnecting... 2/5', additionalDetails: 'NEVER_LOG' },
      willRetry: true,
    })
    assert.equal(out.at(-1).message, '正在重新连接… 2/5')
    event('error', { error: { message: 'Reconnecting... waiting for network' }, willRetry: true })
    assert.equal(out.at(-1).message, '正在等待网络连接…')
    event('item/completed', {
      item: {
        type: 'userMessage',
        id: 'user',
        clientId: 'ack',
        content: [{ type: 'text', text: 'same' }],
      },
    })
    assert.equal(out.at(-1).requestId, 'ack')
    event('item/started', {
      item: { type: 'subAgentActivity', kind: 'started', agentThreadId: 'helper', id: 'child' },
    })
    await send({ op: 'inspect', id: 'helper', requestId: 'refresh' })
    assert.equal(out.find((m) => m.type === 'summary').requestId, 'refresh')
    const approval = (threadId) =>
      chat.event({
        id: 71,
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId: 'act', command: 'echo ok' },
      })
    assert.equal(approval('outside'), false)
    assert.equal(approval('helper'), true)
    assert.match(out.at(-1).title, /子代理.*执行命令/)
    event('serverRequest/resolved', { requestId: 71 })
    assert.equal(out.at(-1).type, 'approval')
    event('serverRequest/resolved', { threadId: 'helper', requestId: 71 })
    assert.equal(out.at(-1).type, 'resolved')
    assert.equal(out.find((m) => m.type === 'summary').guide, 'act')
    const msg = {
      op: 'guideWorker',
      id: 'helper',
      expectedTurnId: 'act',
      requestId: 'req',
      text: 'Hello',
    }
    await send({ ...msg, id: 'outside' })
    await send({ ...msg, expectedTurnId: 'stale' })
    valid = false
    await send(msg)
    assert.equal(writes.length, 0)
    valid = true
    await send(msg)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].threadId, 'helper')
    assert.equal(writes[0].expectedTurnId, 'act')
    event('turn/completed', {
      turn: { id: 'first', status: 'failed', error: { message: 'stream disconnected NEVER_LOG' } },
    })
    assert.match(out.at(-1).message, /连接已中断/)
    const count = () => out.filter((x) => x.type === 'prediction').length
    const start = (id, status = 'completed') => {
      event('turn/started', { turn: { id } })
      event('turn/completed', { turn: { id, status } })
    }
    const predict = (turnId) => send({ op: 'predict', turnId })
    await predict('first')
    start('stop', 'interrupted')
    await predict('stop')
    await send({ op: 'predict', side: true, target: 'closed', turnId: 'stop' })
    assert.equal(samples.length, 0)
    assert(!out.at(-1).message)
    start('t1')
    await predict('t1')
    await predict('t1')
    assert.equal(samples.length, 1)
    assert.equal(samples[0].params.expectedTurnId, 't1')
    assert.equal(samples[0].params.threadId, 'root')
    assert(samples[0].params.disableMcp)
    await send({ op: 'cancelPrediction', turnId: 't1' })
    assert(samples[0].signal.aborted)
    samples[0].resolve({ sourceTurnId: 't1', text: '{"suggestion":"NEVER_LOG"}' })
    await new Promise(setImmediate)
    assert.equal(count(), 0)
    start('t2')
    await predict('t2')
    start('t3')
    assert(samples[1].signal.aborted)
    await predict('t3')
    samples[2].resolve({ sourceTurnId: 't2', text: '{"suggestion":"NEVER_LOG"}' })
    await new Promise(setImmediate)
    assert.equal(out.at(-1).text, '')
    start('t4')
    await predict('t4')
    event('thread/prediction/updated', {
      sourceTurnId: 't4',
      result: { type: 'completed', text: '查看日志' },
    })
    assert(samples[3].signal.aborted)
    assert.equal(out.at(-1).text, '查看日志')
    samples[3].resolve({ sourceTurnId: 't4', text: '{"suggestion":"NEVER_LOG"}' })
    await new Promise(setImmediate)
    assert.equal(count(), 2)
    start('t5')
    await predict('t5')
    samples[4].resolve({ sourceTurnId: 't5', text: '{"suggestion":"/NEVER_LOG"}' })
    await new Promise(setImmediate)
    assert.equal(out.at(-1).text, '')
    start('t6')
    await predict('t6')
    samples[5].reject({ code: -32601 })
    await new Promise(setImmediate)
    assert.equal(out.at(-1).capabilities.prediction, false)
    start('t7')
    await predict('t7')
    assert.equal(nativePredictions.length, 1)
    env.noSamples = env.noPredictionRequest = false
    direct = true
    start('native')
    await predict('native')
    assert.equal(nativePredictions.at(-1).sourceTurnId, 'native')
    event('thread/prediction/updated', {
      sourceTurnId: 'native',
      result: { type: 'completed', text: '查看原生建议' },
    })
    assert.equal(out.at(-1).text, '查看原生建议')
    start('cancel')
    await predict('cancel')
    await send({ op: 'cancelPrediction', turnId: 'cancel' })
    event('thread/prediction/updated', {
      sourceTurnId: 'cancel',
      result: { type: 'completed', text: 'NEVER_LOG' },
    })
    assert.equal(samples.length, 6)
    assert(!JSON.stringify(out).includes('NEVER_LOG'))
  } finally {
    process.stdout.write = print
  }
  console.log(
    'PASS retry, public summary, scoped guidance, client receipts, redacted errors, prediction cancellation, stale results, unsupported RPC',
  )
}
exercise().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
