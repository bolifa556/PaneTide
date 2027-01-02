import { expect, test, vi } from 'vitest'
import { Retention, historyDelay, sessionDelay, mustKeep } from '../src/chat/retention'
import { TurnLog } from '../src/chat/turnLog'
import { Room } from '../src/chat/room'
function row(stage: 'idle' | 'busy' | 'restorable' | 'visible' = 'restorable') {
  const r = {
    state: stage,
    stage: () => r.state,
    park: vi.fn(),
    compact: vi.fn(),
    retire: vi.fn(() => true),
  }
  return r
}
test('one workspace deadline, ten decoded idle logs, no active lease is evicted', async () => {
  vi.useFakeTimers()
  try {
    const schedule = new Retention()
    const rows = Array.from({ length: 11 }, () => row())
    const visible = row('visible'),
      running = row('busy'),
      unknown = row('idle')
    for (const r of [visible, running, ...rows]) schedule.track(r, r)
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(1)
    expect(rows[0].compact).toHaveBeenCalledOnce()
    expect(rows[1].compact).not.toHaveBeenCalled()
    expect(rows[0].retire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(historyDelay - 1)
    expect(running.park).not.toHaveBeenCalled()
    expect(rows[1].park).not.toHaveBeenCalled()
    expect(visible.park).not.toHaveBeenCalled()
    rows[1].state = 'visible'
    schedule.track(rows[1], rows[1])
    vi.advanceTimersByTime(1)
    expect(running.park).toHaveBeenCalledOnce()
    expect(rows[2].compact).toHaveBeenCalledOnce()
    expect(rows[1].compact).not.toHaveBeenCalled()
    expect(running.compact).not.toHaveBeenCalled()
    schedule.track(unknown, unknown)
    schedule.check(true)
    vi.advanceTimersByTime(sessionDelay - historyDelay - 1)
    expect(rows[2].retire).not.toHaveBeenCalled()
    rows[3].state = 'busy'
    vi.advanceTimersByTime(1)
    expect(rows[2].retire).toHaveBeenCalledOnce()
    expect(rows[3].retire).not.toHaveBeenCalled()
    expect(unknown.retire).not.toHaveBeenCalled()
    running.state = 'restorable'
    schedule.track(running, running)
    await Promise.resolve()
    vi.advanceTimersByTime(sessionDelay - 1)
    expect(running.retire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(running.retire).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
test('never expire a side approval, queued turn, outstanding request or subagent', () => {
  const r = new Room('', () => {})
  r.phase = 'ready'
  expect(mustKeep(r)).toBe(false)
  r.manualCompact = 'pending'
  expect(mustKeep(r)).toBe(true)
  r.manualCompact = undefined
  r.queueRequest = 'request'
  expect(mustKeep(r)).toBe(true)
  r.queueRequest = undefined
  expect(mustKeep(r)).toBe(false)
  r.approvals.set(23, { blocking: false } as any)
  expect(mustKeep(r)).toBe(true)
  r.approvals.clear()
  r.agents.set('agent', { id: 'x', name: 'test', busy: true })
  expect(mustKeep(r)).toBe(true)
  r.agents.clear()
  r.transport = 3
  expect(mustKeep(r)).toBe(true)
  r.transport = 0
  r.delivery.restore([{ id: 'letter', text: 'draft', state: 'queued', files: [] }] as any)
  expect(mustKeep(r)).toBe(true)
})
test('a cold transcript restores Unicode, attachments, pagination and never overwrites live updates', async () => {
  const text = '示例 🪐\n'.repeat(7000)
  const question = { kind: 'userMessage', id: 'u', text: '你好', turnId: 'turn-1' }
  const answer = {
    kind: 'agentMessage',
    id: 'a',
    text,
    images: [{ id: 'img', name: 'a.png' }],
    turnId: 'turn-1',
  }
  const log = new TurnLog([question, answer])
  const old = log.compact()
  log.apply({ type: 'delta', kind: 'agentMessage', id: 'a', text: 'late' })
  await old
  expect(log.compacted).toBe(false)
  await log.compact()
  expect(log.compacted).toBe(true)
  expect(log.size).toBe(2)
  expect(log.preview('u')?.reply).toEqual(text + 'late')
  expect(log.compacted).toBe(false)
  await log.compact()
  log.prepend(new TurnLog([{ ...question, id: 'before', text: '前文', turnId: 'turn-0' }]))
  expect(log.blocks).toHaveLength(2)
  expect(log.blocks[1].items[1]).toMatchObject({ ...answer, text: text + 'late' })
  expect(log.prompts()).toEqual(['你好', '前文'])
})
