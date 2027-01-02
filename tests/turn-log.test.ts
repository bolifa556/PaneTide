import { expect, test } from 'vitest'
import { TurnLog } from '../src/chat/turnLog'

test('immutable history is reused while only one streamed turn changes', () => {
  const log = new TurnLog()
  for (let i = 0; i < 500; i++) {
    const turnId = String(i)
    log.apply({ id: 'u' + i, turnId, kind: 'userMessage', text: 'Question ' + i })
    log.apply({ id: 'a' + i, turnId, kind: 'agentMessage', text: 'Answer' })
    log.apply({ id: 'e' + i, turnId, kind: 'turnEnd', text: '', status: 'completed' })
  }
  log.apply({ id: 'now', turnId: 'live', kind: 'agentMessage', text: 'first' })
  const before = log.blocks
  expect(before).toBe(log.blocks)
  for (let i = 0; i < 128; i++)
    log.apply({ type: 'delta', id: 'now', turnId: 'live', kind: 'agentMessage', text: 'x' })
  expect(log.blocks).not.toBe(before)
  expect(log.blocks.slice(0, 500).every((b, i) => b === before[i])).toBe(true)
  expect(before[500].items[0].text).toBe('first')
  expect(log.blocks[500].items[0].text).toBe('first' + 'x'.repeat(128))
  log.apply({ id: 'e2', turnId: '2', kind: 'turnEnd', text: '', status: 'failed' })
  expect(before[2].completed).toBe('2')
  expect(log.blocks[2].completed).toBeUndefined()
  expect(log.blocks[3]).toBe(before[3])
  expect(log.prompts()[0]).toBe('Question 499')
})
test('late native turn IDs, fallback grouping and overlapping history keep live order', () => {
  const older = new TurnLog([
    { id: 'q1', kind: 'userMessage', text: '1' },
    { id: 'q2', kind: 'userMessage', text: 'stale' },
  ])
  const log = new TurnLog([{ id: 'q2', kind: 'userMessage', text: '2' }])
  log.apply({ type: 'delta', id: 'a', kind: 'agentMessage', text: 'live' })
  log.prepend(older)
  expect(log.blocks.map((b) => b.items.map((e) => e.text))).toEqual([['1'], ['2', 'live']])
  log.apply({ id: 'q2', kind: 'userMessage', text: '2', turnId: 'second' })
  expect(log.blocks.map((b) => b.items.map((e) => e.text))).toEqual([['1'], ['2', 'live']])
  log.apply({ id: 'a', kind: 'agentMessage', text: 'last', turnId: 'second' })
  expect(log.blocks.map((b) => b.id)).toEqual(['q1', 'second'])
  log.apply({ id: 'tool', kind: 'command', text: 'cmd', turnId: 'second' })
  log.apply({ id: 'tool', type: 'output', kind: 'command', text: 'x'.repeat(100000) })
  expect(log.blocks[1].items[2].output).toHaveLength(20000)
  expect(log.blocks[1].items[2].truncated).toBe(true)
  expect(log.prompts()).toEqual(['2', '1'])
})

test('confirmed edits drop only affected entries and keep unchanged block identities', () => {
  const log = new TurnLog()
  for (let i = 0; i < 500; i++) {
    log.apply({ id: 'q' + i, kind: 'userMessage', turnId: String(i), text: 'Original ' + i })
    log.apply({ id: 'a' + i, kind: 'agentMessage', turnId: String(i), text: 'Reply ' + i })
  }
  log.apply({ id: 'steer', kind: 'userMessage', turnId: '499', text: 'guide' })
  const initial = log.blocks
  expect(log.questions).toHaveLength(501)
  expect(log.revert('unknown')).toBeUndefined()
  expect(log.blocks).toBe(initial)
  const removed = log.revert('498')
  expect(removed).toEqual(new Set(['q498', 'a498', 'q499', 'a499', 'steer']))
  expect(log.blocks.every((b, i) => b === initial[i])).toBe(true)
  expect(log.preview('q499')).toBeUndefined()
  expect(log.questions.at(-1)).toBe('q497')
  log.apply({ id: 'tail', kind: 'agentMessage', text: 'tail without turn id' })
  expect(log.blocks.at(-1)?.id).toBe('497')
  log.apply({ id: 'new', kind: 'userMessage', turnId: 'fresh', text: 'replacement' })
  expect(log.questions.at(-1)).toBe('new')
  expect(log.blocks.at(-1)?.id).toBe('fresh')
  expect(log.blocks).toHaveLength(499)
})

test('running commands stay scoped when tool output and reasoning arrive out of order', () => {
  const log = new TurnLog()
  const command = { id: 'cmd', kind: 'commandExecution', text: 'pt list', status: 'inProgress' }
  log.apply({ id: 'question', turnId: 'one', kind: 'userMessage', text: '设备' })
  log.apply(command)
  log.apply({ ...command, type: 'output', text: 'result' })
  log.apply({ id: 'note', kind: 'reasoning', text: '' })
  expect(log.hasRunningTool('one')).toBe(true)
  log.apply({ id: 'question2', turnId: 'two', kind: 'userMessage', text: '状态' })
  expect(log.hasRunningTool('two')).toBe(false)
  expect(log.hasRunningTool()).toBe(false)
  log.apply({ ...command, status: 'failed' })
  expect(log.hasRunningTool('one')).toBe(false)
})

test('replay keeps matching turn identity and parallel searches block fallback', () => {
  const first = { id: 'a', turnId: 't', kind: 'userMessage', text: '冻结' }
  const tool = { id: 'b', turnId: 'u', kind: 'webSearch', text: 'docs', status: 'inProgress' }
  const log = new TurnLog([first, tool])
  const before = log.blocks[0]
  log.refresh(new TurnLog([{ ...first }, tool, { ...tool, id: 'c', status: 'completed' }]))
  expect(log.blocks[0]).toBe(before)
  expect(log.hasRunningTool('u')).toBe(true)
  log.apply({ ...tool, status: 'completed' })
  expect(log.hasRunningTool('u')).toBe(false)
})

test('responses that reuse an item id are scoped to their original turns, including late deltas and paging', () => {
  const reply = (turnId: string, text: string) => ({ turnId, id: 'm', kind: 'agentMessage', text })
  const log = new TurnLog()
  log.apply(reply('t2', 'second'))
  log.apply(reply('t3', 'third'))
  log.apply({ ...reply('t2', '!'), type: 'delta' })
  expect(log.blocks.map((b) => b.items[0].text)).toEqual(['second!', 'third'])
  log.prepend(new TurnLog([reply('t1', 'first'), reply('t2', 'old')]))
  expect([...log.values()].map((r) => r.text)).toEqual(['first', 'second!', 'third'])
  log.revert('t2')
  log.apply({ ...reply('t1', '!'), type: 'delta' })
  expect(log.latest()?.text).toBe('first!')
  expect(log.size).toBe(1)
})

test('a replay cannot borrow an output from a different tool call or native session', () => {
  const call = {
    kind: 'mcpToolCall',
    id: 'tool',
    text: 'server · read',
    toolInput: 'a',
    turnId: 'one',
    status: 'completed',
    runtime: 'chat-a',
  }
  for (const change of [{}, { toolInput: 'b' }, { runtime: 'chat-b' }, { turnId: 'two' }]) {
    const log = new TurnLog([{ ...call, output: 'first output' }])
    log.apply({ ...call, ...change, expandOutput: true })
    expect(log.item(call.id)?.output).toBe(Object.keys(change).length ? undefined : 'first output')
  }
})
