// One daemon connection, deterministic suggestions, no model or credential access.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const conversation = require('../src-tauri/src/conversation.cjs')

async function exercise() {
  const lines = new EventEmitter(),
    calls = [],
    replies = [],
    events = []
  const rpc = async (method, params) => {
    calls.push([method, params])
    if (method === 'thread/turns/list') return { data: [] }
    if (method === 'thread/read')
      return {
        thread: { id: params.threadId, parentThreadId: params.threadId === 'child' ? 'main' : 'other' },
      }
    return {}
  }
  const write = process.stdout.write
  process.stdout.write = (line) => {
    events.push(JSON.parse(line))
    return true
  }
  try {
    const workers = []
    const endpoint = conversation({ send: (v) => replies.push(JSON.parse(v)) }, rpc, lines, 'main', {
      worker: (...args) => workers.push(args),
    })
    await endpoint.open()
    const inbound = (method, id, threadId = 'main') =>
      endpoint.event({
        id,
        method,
        params: { threadId, turnId: 't', turn: { id: 't' }, command: 'pwd' },
      })
    const usage = (threadId, used, size) =>
      endpoint.event({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          tokenUsage: {
            last: { totalTokens: used },
            total: { totalTokens: 8000000 },
            modelContextWindow: size,
          },
        },
      })
    const updated = (rateLimits) =>
      endpoint.event({ method: 'account/rateLimits/updated', params: { rateLimits } })
    updated({ credits: { balance: '5' } })
    assert(!events.some((e) => e.type === 'quota'))
    updated({
      limitId: 'codex',
      primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: 9000 },
      secondary: { usedPercent: 50, windowDurationMins: 10080 },
    })
    assert.deepEqual(events.at(-1), {
      type: 'quota',
      meters: [
        { period: '5h', remaining: 87, resetsAt: 9000 },
        { period: 'week', remaining: 50 },
      ],
    })
    usage('other', 1, 2)
    assert.equal(events.filter((e) => e.type === 'usage').length, 0)
    usage('main', 362000, 475000)
    assert.deepEqual(events.at(-1), { type: 'usage', used: 362000, size: 475000 })
    endpoint.event({ method: 'thread/compacted', params: { threadId: 'main' } })
    assert.deepEqual(events.at(-1), { type: 'usage' })
    usage('main', 0, 475000)
    assert.equal(events.at(-1).used, 0)
    const send = (data) => lines.emit('line', JSON.stringify(data))
    assert.equal(inbound('item/commandExecution/requestApproval', 10, 'other'), false)
    send({ op: 'decide', id: 10, allow: true })
    assert.equal(replies.length, 0)
    assert.equal(inbound('item/commandExecution/requestApproval', 11), true)
    send({ op: 'decide', id: 11, allow: false })
    send({ op: 'decide', id: 11, allow: true })
    assert.deepEqual(replies, [{ id: 11, result: { decision: 'decline' } }])
    inbound('turn/started')
    endpoint.event({
      method: 'item/started',
      params: {
        threadId: 'main',
        turnId: 't',
        item: {
          id: 'patch',
          type: 'fileChange',
          status: 'inProgress',
          changes: [{ path: 'main.ts', diff: '-one\n+two' }],
        },
      },
    })
    endpoint.event({
      id: 12,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'main', turnId: 't', itemId: 'patch' },
    })
    assert.deepEqual(events.at(-1).changes, [{ path: 'main.ts', diff: '-one\n+two' }])
    const changes = [
      { path: 'a', diff: '@@ -0,0 +1 @@\n+' + 'abc测'.repeat(70000) + '终点' },
      { path: 'b', diff: '@@ -1 +1 @@\n-old\n+new' },
    ]
    endpoint.event({
      method: 'item/fileChange/patchUpdated',
      params: { threadId: 'main', turnId: 't', itemId: 'patch', changes },
    })
    assert.deepEqual(events.at(-1).changes, changes)
    endpoint.event({
      id: 13,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'main', turnId: 't', itemId: 'patch' },
    })
    assert.deepEqual(events.at(-1).changes, changes)
    endpoint.event({
      method: 'item/completed',
      params: {
        threadId: 'main',
        turnId: 't',
        item: { type: 'fileChange', id: 'patch', status: 'completed', changes },
      },
    })
    assert.deepEqual(events.at(-1).changes, changes)
    const diff = changes
      .map((c) => 'diff --git a/' + c.path + ' b/' + c.path + '\n' + c.diff + '\n')
      .join('')
    endpoint.event({ method: 'turn/diff/updated', params: { threadId: 'main', turnId: 't', diff } })
    inbound('turn/completed')
    assert.equal(
      events
        .find((e) => e.kind === 'turnDiff')
        .changes.map((c) => c.diff)
        .join(''),
      diff,
    )
    send({ op: 'decide', id: 12, allow: true })
    assert.equal(replies.length, 1)
    endpoint.event({
      id: 15,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'main', turnId: 't', availableDecisions: ['cancel', 'acceptForSession'] },
    })
    send({ op: 'decide', id: 15, allow: true })
    assert.equal(replies.length, 1)
    send({ op: 'decide', id: 15, index: 1 })
    assert.equal(replies[1].result.decision, 'acceptForSession')
    endpoint.event({
      id: 16,
      method: 'item/tool/requestUserInput',
      params: { threadId: 'main', questions: [{ id: 'target', options: [{ label: 'local' }] }] },
    })
    send({ op: 'decide', id: 16, index: 1, answers: { target: 'other' } })
    assert.equal(replies.length, 2)
    send({ op: 'decide', id: 16, index: 1, answers: { target: 'local' } })
    assert.deepEqual(replies[2].result.answers.target.answers, ['local'])
    endpoint.event({
      method: 'item/completed',
      params: {
        threadId: 'main',
        turnId: 't',
        item: {
          type: 'agentMessage',
          id: 'hidden',
          text: 'DO_NOT_EMIT',
          moderation: { display: { mode: 'hide' } },
        },
      },
    })
    assert(!JSON.stringify(events).includes('DO_NOT_EMIT'))
    assert.equal(inbound('unknown/request', 13), false)
    send({ op: 'inspect', id: 'unrelated' })
    assert.equal(
      calls.some(([m]) => m === 'thread/read'),
      false,
    )
    send({
      op: 'send',
      text: 'hello',
      threadId: 'other',
      model: 'fixture',
      tier: 'fast',
      effort: 'high',
      files: [{ image: true, path: '/tmp/fixture.png' }],
    })
    send({ op: 'send', text: 'duplicate' })
    await new Promise(setImmediate)
    for (const agentThreadId of ['child', 'unrelated'])
      endpoint.event({
        method: 'item/started',
        params: {
          threadId: 'main',
          turnId: 't',
          item: {
            id: 'start' + agentThreadId,
            type: 'subAgentActivity',
            kind: 'started',
            agentThreadId,
          },
        },
      })
    await new Promise(setImmediate)
    assert.deepEqual(workers, [['main', 'child', true]])
    endpoint.event({
      method: 'item/completed',
      params: {
        threadId: 'main',
        turnId: 't',
        item: { id: 'end', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child' },
      },
    })
    assert.deepEqual(workers.at(-1), ['main', 'child', false])
    for (const id of [7, '7']) {
      endpoint.event({
        id,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'main',
          kind: id === 7 ? 'humanCommand' : 'writeStdin',
          availableDecisions: ['decline'],
          networkApprovalContext: { host: 'localhost:' + (id === 7 ? 111 : 222), protocol: 'https' },
        },
      })
      assert.equal(events.at(-1).networkHost, id === 7 ? 'localhost:111' : 'localhost:222')
      assert.equal(events.at(-1).choices.length, 1)
      assert.equal(events.at(-1).choices[0].allow, false)
      assert.match(events.at(-1).text, id === 7 ? /111/ : /222/)
    }
    send({ op: 'decide', id: 7, index: 0 })
    send({ op: 'decide', id: '7', index: 0 })
    assert.deepEqual(
      replies.slice(-2).map((r) => r.id),
      [7, '7'],
    )
    const amendment = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ['pt', 'cp', 'file name.txt', '@workspace:dest'],
      },
    }
    endpoint.event({
      id: 26,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'main', availableDecisions: ['accept', amendment, 'cancel'] },
    })
    assert.deepEqual(events.at(-1).choices[1], {
      allow: true,
      index: 1,
      primary: false,
      persistent: true,
      label: '始终允许…',
      prefix: 'pt cp "file name.txt" @workspace:dest',
    })
    send({ op: 'decide', id: 26, index: 1 })
    assert.deepEqual(replies.at(-1), { id: 26, result: { decision: amendment } })
    const mcp = {
      id: 'm',
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'main',
        mode: 'form',
        requestedSchema: {
          type: 'object',
          properties: {
            n: { type: 'integer', minimum: 2, maximum: 5 },
            cities: { type: 'array', items: { enum: ['a', 'b'] }, minItems: 1 },
          },
          required: ['n', 'cities'],
        },
      },
    }
    assert(endpoint.event(mcp))
    const count = replies.length
    for (const answers of [{ n: '1', cities: ['a'] }, { n: '2', cities: ['x'] }, { n: '4' }])
      send({ op: 'decide', id: 'm', index: 1, answers })
    assert.equal(replies.length, count)
    send({ op: 'decide', id: 'm', index: 1, answers: { n: '2', cities: ['a', 'b'] } })
    assert.deepEqual(replies.at(-1).result.content, { n: 2, cities: ['a', 'b'] })
    assert.equal(
      endpoint.event({
        ...mcp,
        id: 'challenge',
        params: { threadId: 'main', mode: 'openai/userVerification' },
      }),
      false,
    )
    endpoint.event({ id: 25, method: 'item/fileChange/requestApproval', params: { threadId: 'main' } })
    endpoint.event({ method: 'serverRequest/resolved', params: { threadId: 'main', requestId: 25 } })
    send({ op: 'decide', id: 25, index: 1 })
    assert.equal(replies.length, count + 1)
    const turns = calls.filter(([m]) => m === 'turn/start')
    assert.equal(turns.length, 1)
    assert.equal(turns[0][1].threadId, 'main')
    assert.equal(turns[0][1].input[0].type, 'localImage')
    assert.equal(turns[0][1].effort, 'high')
    assert.equal(events.filter((e) => e.type === 'accepted').length, 1)
    inbound('turn/started')
    send({ op: 'send', requestId: 'late', steer: true, expectedTurnId: 'old', text: 'wrong turn' })
    assert.equal(events.at(-1).uncertain, false)
    assert.equal(events.at(-1).requestId, 'late')
    send({
      op: 'send',
      requestId: 'more',
      steer: true,
      expectedTurnId: 't',
      text: 'add image',
      files: [{ image: true, path: '/tmp/fixture.png' }],
    })
    await new Promise(setImmediate)
    const steer = calls.filter(([method]) => method === 'turn/steer')
    assert.equal(steer.length, 1)
    assert.equal(steer[0][1].expectedTurnId, 't')
    assert.equal(steer[0][1].input[0].type, 'localImage')
    assert.equal(events.at(-1).requestId, 'more')
    assert.equal(events.at(-1).type, 'accepted')
  } finally {
    process.stdout.write = write
  }
}
exercise().then(() =>
  console.log('Approval routing, stale choices, duplicate send, model and attachment payload passed'),
)
