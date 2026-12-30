// Protocol-only smoke checks. No live API, tool invocation or agent traffic.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const conversation = require('../src-tauri/src/conversation.cjs')

async function exercise() {
  const out = [],
    stdin = new EventEmitter(),
    writes = []
  let valid = true
  const samples = []
  const rpc = async (method, params, signal) => {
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
    const chat = conversation({}, rpc, stdin, 'root', {})
    await chat.open()
    const event = (method, data = {}) =>
      chat.event({ method, params: { threadId: 'root', turnId: 'first', ...data } })
    const send = async (msg) => {
      stdin.emit('line', JSON.stringify(msg))
      await new Promise(setImmediate)
    }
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
    await send({ op: 'inspect', id: 'helper' })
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
