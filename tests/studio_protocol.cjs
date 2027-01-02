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
  const handled = []
  const rpc = async (method, params, signal) => {
    if (method === 'experimentalFeature/list')
      return { data: [{ name: 'step_model_switching', enabled: true }] }
    if (method === 'turn/settings/update') {
      handled.push([method, params])
      return { status: params.model === 'new' ? 'applied' : 'targetUnavailable' }
    }
    if (method.startsWith('thread/queue/') && method !== 'thread/queue/list') {
      assert.equal(params.threadId, 'root')
      handled.push([method, params])
      if (method === 'thread/queue/update') {
        const row = queue.find((x) => x.id === params.queuedSubmissionId)
        row.input = params.input
        return { queuedSubmission: row }
      }
      if (method === 'thread/queue/reorder')
        queue = params.queuedSubmissionIds.map((id) => queue.find((x) => x.id === id))
      if (method === 'thread/queue/delete' || method === 'thread/queue/start') {
        queue = queue.filter((x) => x.id !== params.queuedSubmissionId)
        return { deleted: true }
      }
      if (method === 'thread/queue/add') {
        const row = { id: 'added', ...params }
        queue.push(row)
        return { queuedSubmission: row }
      }
      return {}
    }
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
    if (method === 'turn/steer') {
      if (params.clientUserMessageId === 'no-steer')
        throw Object.assign(Error('no method'), { code: -32601 })
      if (params.clientUserMessageId === 'timeout') throw Error('timeout')
      writes.push(params)
    }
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
    assert.deepEqual(out.at(-1).queue, [
      { id: 'external', requestId: 'receipt', text: 'check', editable: true },
    ])
    const modify = async (action, extra = {}) =>
      send({
        op: 'queue',
        action,
        id: 'external',
        requestId: action,
        version: out.findLast((m) => m.type === 'nativeQueue').version,
        ...extra,
      })
    await modify('update', { text: 'changed' })
    assert.equal(queue[0].input[0].text, 'changed')
    const longText = '输入'.repeat(23000) + '保留末行'
    await modify('update', { text: longText })
    assert.equal(queue[0].input[0].text, longText)
    const latest = out.findLast((m) => m.type === 'nativeQueue').queue[0]
    assert.equal(latest.text, longText)
    assert.equal(latest.editable, true)
    const oldVersion = out.findLast((m) => m.type === 'nativeQueue').version
    queue.push({
      id: 'media',
      clientUserMessageId: 'm',
      input: [{ type: 'localImage', path: 'NEVER_LOG' }],
    })
    event('thread/queue/changed')
    await new Promise(setImmediate)
    await modify('update', { id: 'media', text: 'no' })
    assert.equal(queue[1].input[0].type, 'localImage')
    await modify('delete', { version: oldVersion })
    assert.equal(queue.length, 2)
    await modify('move', { to: 1 })
    assert.deepEqual(
      queue.map((q) => q.id),
      ['media', 'external'],
    )
    await modify('delete', { id: 'media' })
    assert.equal(queue.length, 1)
    assert(!handled.some(([name]) => name === 'thread/queue/start'))
    await modify('start')
    assert.equal(queue.length, 0)
    event('thread/status/changed', { status: { type: 'active' } })
    assert.equal(out.at(-1).state, 'active')
    event('thread/name/updated', { threadName: '新标题' })
    assert(out.at(-1).external && out.at(-1).name === '新标题')
    event('turn/started', { turn: { id: 'net' } })
    await send({ op: 'stepSettings', requestId: 'stale', expectedTurnId: 'old', model: 'new' })
    assert(!handled.some(([name]) => name === 'turn/settings/update'))
    await send({
      op: 'stepSettings',
      requestId: 'model',
      expectedTurnId: 'net',
      model: 'new',
      effort: 'high',
    })
    assert.equal(out.at(-1).applied, true)
    await send({ op: 'stepSettings', requestId: 'model2', expectedTurnId: 'net', model: 'rejected' })
    assert.equal(out.at(-1).applied, false)
    event('item/commandExecution/terminalInteraction', {
      turnId: 'net',
      itemId: 'long',
      stdin: 'typo\u0003yesx\b\nkey=sam',
    })
    assert.equal(out.at(-1).type, 'interaction')
    assert.equal(out.at(-1).text, 'yes\n')
    event('item/commandExecution/terminalInteraction', {
      turnId: 'net',
      itemId: 'long',
      stdin: 'ple\r\n',
    })
    assert.equal(out.at(-1).text, 'key=sample\n')
    assert(!JSON.stringify(out).includes('NEVER_LOG'))
    event('item/fileChange/patchUpdated', {
      turnId: 'net',
      itemId: 'patch',
      changes: [{ path: 'sample.txt', diff: '+second' }],
    })
    assert.equal(out.at(-1).type, 'patch')
    assert.equal(out.at(-1).changes[0].diff, '+second')
    event('item/autoApprovalReview/completed', {
      turnId: 'net',
      reviewId: 'guardian',
      review: { status: 'denied', rationale: '需要明确授权' },
    })
    assert.equal(out.at(-1).output, '需要明确授权')
    for (const delta of ['first', ' second', ' third'])
      event('item/commandExecution/outputDelta', { turnId: 'net', itemId: 'long', delta })
    event('item/completed', {
      turnId: 'net',
      item: {
        id: 'long',
        type: 'commandExecution',
        status: 'completed',
        command: 'printf',
        aggregatedOutput: 'z'.repeat(120000),
      },
    })
    assert.equal(out.at(-2).text, 'first second third')
    assert.equal(out.at(-2).type, 'output')
    assert.equal(out.at(-1).output, 'z'.repeat(120000))
    assert(!out.at(-1).expandOutput)
    await send({ op: 'itemOutput', turnId: 'net', itemId: 'long', requestId: 'wrong' })
    assert.equal(out.at(-1).status, 'unavailable')
    assert(!handled.some(([name]) => name === 'thread/items/read'))
    const steer = { op: 'send', text: 'run once', steer: true, expectedTurnId: 'net' }
    await send({ ...steer, requestId: 'wrong', expectedTurnId: 'wrong' })
    await send({ ...steer, requestId: 'timeout' })
    assert(out.some((v) => v.type === 'notice' && v.requestId === 'timeout' && v.uncertain))
    assert(!handled.some(([method]) => method === 'thread/queue/add'))
    await send({ ...steer, requestId: 'no-steer' })
    assert.equal(handled.filter(([method]) => method === 'thread/queue/add').length, 1)
    assert(out.some((v) => v.type === 'accepted' && v.requestId === 'no-steer'))
    assert.equal(queue[0].clientUserMessageId, 'no-steer')
    await modify('delete', { id: 'added' })
    assert(!queue.length)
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
      turn: {
        id: 'first',
        status: 'failed',
        error: { message: 'stream disconnected token=example', additionalDetails: 'request details' },
      },
    })
    assert.match(out.at(-1).message, /连接已中断/)
    assert.match(out.at(-1).message, /token=example\nrequest details/)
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
    const historyIn = new EventEmitter()
    const tool = {
      id: 'saved',
      type: 'commandExecution',
      command: 'echo test',
      cwd: '/one',
      status: 'completed',
    }
    const mcp = {
      id: 'mcp',
      type: 'mcpToolCall',
      server: 'local',
      tool: 'run',
      status: 'completed',
      arguments: { path: 'one', count: 2 },
    }
    const savedOutput = 'a'.repeat(65535) + '📁' + '运行日志'.repeat(15000)
    let otherInput = false
    let detailReads = 0
    const read = async (method, params) => {
      if (method === 'thread/turns/list') {
        assert.equal(params.itemsView, 'notLoaded')
        return { data: [{ id: 'turn', status: 'completed', items: [] }] }
      }
      if (method === 'thread/items/list') {
        assert.deepEqual(params.deferOutput, { commandExecution: true, mcpToolCall: true })
        return params.cursor
          ? {
              data: [
                { turnId: 'turn', item: { ...mcp, result: { content: [] } }, outputDeferred: true },
              ],
            }
          : {
              data: [
                { turnId: 'turn', item: { ...tool, aggregatedOutput: null }, outputDeferred: true },
              ],
              nextCursor: '2',
            }
      }
      if (method === 'thread/items/read') {
        detailReads++
        const item =
          params.itemIds[0] === 'saved'
            ? { ...tool, cwd: otherInput ? '/two' : '/one', aggregatedOutput: savedOutput }
            : {
                ...mcp,
                arguments: { count: 2, path: otherInput ? 'two' : 'one' },
                result: { content: [{ type: 'text', text: 'MCP result' }] },
              }
        return { data: [{ turnId: 'turn', item }] }
      }
      return rpc(method, params)
    }
    await conversation({}, read, historyIn, 'root', {}).open({ thread: { historyMode: 'paginated' } })
    await new Promise(setImmediate)
    assert.equal(out.filter((e) => e.type === 'item' && e.expandOutput).length, 2)
    assert.equal(detailReads, 0)
    for (const [turnId, itemId] of [
      ['other', 'saved'],
      ['turn', 'unknown'],
      ['turn', 'saved'],
      ['turn', 'mcp'],
    ]) {
      historyIn.emit(
        'line',
        JSON.stringify({ op: 'itemOutput', turnId, itemId, requestId: turnId + itemId }),
      )
      await new Promise(setImmediate)
    }
    assert.equal(detailReads, 2)
    const value = (id) =>
      out
        .filter((i) => i.type === 'itemOutput' && i.requestId === id)
        .map((i) => i.text || '')
        .join('')
    assert.equal(value('turnsaved'), savedOutput)
    // Each independent packet must be valid UTF-8 even at a surrogate pair.
    const parts = out.filter((i) => i.requestId === 'turnsaved' && i.status === 'part')
    assert(parts.length > 1)
    assert(
      parts.every((p) => p.text.length <= 65536 && Buffer.from(p.text).toString('utf8') === p.text),
      'split code point in an output part',
    )
    assert.equal(value('turnmcp'), 'MCP result')
    otherInput = true
    for (const itemId of ['mcp', 'saved']) {
      const requestId = 'changed-' + itemId
      historyIn.emit('line', JSON.stringify({ op: 'itemOutput', turnId: 'turn', itemId, requestId }))
      await new Promise(setImmediate)
      assert.equal(value(requestId), '')
      assert.equal(out.find((i) => i.requestId === requestId)?.status, 'failed')
    }
  } finally {
    process.stdout.write = print
  }
  console.log(
    'PASS retry, public summary, scoped guidance, client receipts, error details, prediction cancellation, stale results, unsupported RPC',
  )
}
exercise().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
