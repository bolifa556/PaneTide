// Isolated native pages, including a rollover with a discarded suffix.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { checkpointReader, search } = require('../src-tauri/src/codex-history.cjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-rollout-'))
const root = path.join(dir, 'sessions')
fs.mkdirSync(root)
const id = randomUUID()
const file = path.join(root, 'rollout-2026-01-01-' + id + '.jsonl')
const tail = path.join(root, 'rollout-2026-01-01-' + id + '_' + randomUUID() + '.jsonl')
const row = (type, payload) => JSON.stringify({ type, payload }) + '\n'
const start = (turn) => row('event_msg', { type: 'task_started', turn_id: turn })
const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] })
const marker = (text) =>
  row('compacted', {
    message: text,
    retained_context: { user_messages: ['host evidence'] },
    replacement_history: [
      message('developer', 'private policy'),
      message('user', 'past request'),
      message('user', text),
    ],
  })
const turn = (id) => ({ id, items: [{ type: 'contextCompaction' }] })
async function checkSearch() {
  const controller = new AbortController()
  const query = '原生搜索'
  const ids = [
    ['public', 'main'],
    ['b', 'sibling'],
  ]
  const lookup = [],
    delivered = []
  const hit = (itemId, turnId = 'a') => ({ itemId, turnId, snippet: query + ' ' + itemId })
  const stream = async (method, p, signal, partial) => {
    assert.equal(signal, controller.signal)
    if (method === 'thread/search/stream') {
      assert.equal(p.currentAccountOnly, true)
      assert.equal(p.archived, true)
      const page = {
        data: ['private', 'main', 'sibling'].map((id) => ({
          thread: { id },
          snippet: 'never returned',
        })),
      }
      partial(page)
      partial(page)
      return page
    }
    lookup.push(p.threadId)
    assert.equal(p.threadId, 'main')
    if (method === 'thread/searchOccurrences') {
      if (!p.cursor)
        return {
          data: [hit('visible'), hit('visible'), hit('private'), hit('tool'), hit('elsewhere')],
          nextCursor: '1',
        }
      return {
        data: Array.from({ length: 100 }, (_, i) => hit(p.cursor + '-' + i, p.cursor)),
        nextCursor: String(+p.cursor + 1),
      }
    }
    assert.equal(method, 'thread/items/read')
    assert(p.itemIds.length <= 100 && p.deferImages)
    return {
      data: p.itemIds.map((id) => ({
        turnId: id === 'elsewhere' ? 'other' : p.turnId,
        item: {
          id,
          type: id === 'tool' ? 'commandExecution' : id === 'visible' ? 'userMessage' : 'agentMessage',
          moderation: id === 'private' ? { display: { mode: 'hide' } } : undefined,
        },
      })),
    }
  }
  const request = { ids, query, archived: true }
  const result = await search(stream, request, controller.signal, (rows) => delivered.push(rows))
  assert.equal(result.more, 128)
  assert.equal(result.public.length, 128)
  assert.equal(result.public[0].count, 2)
  assert.equal(result.public[0].user, true)
  assert.equal(result.public[1].user, false)
  assert.equal(delivered.length, 1)
  assert.doesNotMatch(JSON.stringify([delivered, result]), /private|never returned|tool|elsewhere/)
  assert.equal(lookup.length, 6)
  const next = await search(stream, { ...request, offset: 128 }, controller.signal, () => assert.fail())
  assert.equal(next.public[0].id, '2-27')
  const cancelled = async (method, ...params) => {
    const value = await stream(method, ...params)
    if (method === 'thread/items/read') controller.abort()
    return value
  }
  await assert.rejects(
    search(cancelled, request, controller.signal, () => assert.fail()),
    { name: 'AbortError' },
  )
  console.log(
    'PASS only permitted visible messages, bounded reads, cursor continuation and cancellation',
  )
}

// Exercise the actual websocket client without an account, model, or user socket.
async function cancelWire() {
  if (process.platform === 'win32') return
  const { once } = require('node:events')
  const { WebSocketServer } = require('ws')
  const { spawn } = require('node:child_process')
  const folder = fs.mkdtempSync('/tmp/pt-search-')
  const socket = path.join(folder, 's')
  const server = require('node:http').createServer()
  const wss = new WebSocketServer({ server })
  const requests = []
  let child
  try {
    server.listen(socket)
    await once(server, 'listening')
    wss.on('connection', (ws) =>
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw)
        if (msg.method === 'initialize') ws.send(JSON.stringify({ id: msg.id, result: {} }))
        if (msg.method?.startsWith('thread/search/stream')) {
          requests.push(msg)
          if (msg.method === 'thread/search/stream') child.stdin.write('cancel\n')
        }
      }),
    )
    child = spawn(process.execPath, [path.join(__dirname, '../src-tauri/src/session.cjs')], {
      timeout: 8000,
    })
    const done = once(child, 'close')
    child.stdin.write(JSON.stringify({ socket, search: { ids: [['a', 't']], query: 'test' } }) + '\n')
    await done
    assert.deepEqual(
      requests.map((r) => r.method),
      ['thread/search/stream', 'thread/search/stream/cancel'],
    )
    assert.deepEqual(requests[1].params, { requestId: requests[0].id })
  } finally {
    child?.kill()
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    server.close()
    fs.rmSync(folder, { recursive: true, force: true })
  }
  console.log('PASS search cancellation carries the exact native request ID')
}
async function test() {
  await checkSearch()
  await cancelWire()
  const head = row('session_meta', { id }) + start('A') + marker('summary A')
  fs.writeFileSync(file, head + start('archived') + marker('future'))
  fs.writeFileSync(
    tail,
    row('session_meta', {
      id,
      history_base: {
        thread_id: id,
        end_byte_offset: Buffer.byteLength(head),
        end_ordinal_exclusive: 3,
      },
    }) +
      start('B') +
      marker('summary B') +
      marker('second'),
  )
  const read = checkpointReader(id, () => ({ id, path: tail }), dir)
  const list = [turn('A'), turn('B'), turn('archived')]
  list[1].items.push({ type: 'contextCompaction' })
  await read(list)
  assert.equal(list[0].items[0].portable.output, 'summary A')
  assert.equal(list[0].items[0].portable.checkpoint.keep.length, 1)
  assert.equal(list[1].items[1].portable.output, 'second')
  assert.equal(list[2].items[0].portable, undefined)
  assert.doesNotMatch(JSON.stringify(list), /private policy|host evidence|past request|future/)
  const mismatch = turn('B')
  await read([mismatch])
  assert.equal(mismatch.items[0].portable, undefined)
  const different = turn('A')
  await checkpointReader(randomUUID(), () => ({ id, path: file }), dir)([different])
  assert.equal(different.items[0].portable, undefined)
  console.log('PASS Codex rollover, branch cutoff, multiple compactions, private item exclusion')
}
test().finally(() => fs.rmSync(dir, { recursive: true, force: true }))
