import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { HistoryWriter, cancelHistory } from '../src/chat/library'
import { Room, type Packet } from '../src/chat/room'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => true) }))
const invokeMock = vi.mocked(invoke)
const writer = () =>
  new HistoryWriter('root', 'Codex', (message) => {
    throw Error(message)
  })
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  invokeMock.mockClear()
})
afterEach(() => {
  cancelHistory('root')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('late completion marks a streamed first turn complete and mirrors it without rewriting the text', async () => {
  const w = writer()
  const r = new Room('', () => {})
  function emit(p: Partial<Packet>) {
    r.receive(p as Packet)
    w.track(r, p as Packet)
  }
  emit({ type: 'loaded' })
  emit({ type: 'working', turnId: 't1' })
  emit({ type: 'item', turnId: 't1', id: 'q', kind: 'userMessage', text: '问题' })
  emit({ type: 'item', turnId: 't1', id: 'a', kind: 'agentMessage', text: '回复' })
  emit({ type: 'item', turnId: 't1', id: 'done', kind: 'turnEnd', text: '', status: 'completed' })
  await vi.advanceTimersByTimeAsync(900)
  expect(invokeMock).toHaveBeenCalledTimes(1)
  expect(invokeMock).toHaveBeenCalledWith('library_query', {
    query: expect.objectContaining({ turns: [expect.objectContaining({ id: 't1' })] }),
  })
  emit({ type: 'done', turnId: 't1', status: 'completed' })
  await vi.advanceTimersByTimeAsync(100)
  expect(invokeMock).toHaveBeenCalledWith('library_query', {
    query: expect.objectContaining({ turns: [], complete: true }),
  })
  expect(invokeMock).toHaveBeenLastCalledWith(
    'sync_history',
    { chat: 'root', push: true },
    expect.any(Object),
  )
})

test('a confirmed rollback propagates even if the replacement question is never accepted', async () => {
  const w = writer()
  const r = new Room('', () => {})
  const row = r.delivery.beginRevision('修改内容', [])!
  w.track(r, { type: 'reverted', turnId: 'removed', requestId: 'expired' } as Packet)
  await vi.advanceTimersByTimeAsync(500)
  expect(invokeMock).not.toHaveBeenCalled()
  w.track(r, { type: 'reverted', turnId: 'removed', requestId: row.id } as Packet)
  await vi.advanceTimersByTimeAsync(500)
  expect(invokeMock).toHaveBeenCalledWith('library_query', {
    query: expect.objectContaining({ until: 'removed' }),
  })
  expect(invokeMock).toHaveBeenLastCalledWith(
    'sync_history',
    { chat: 'root', push: true },
    expect.any(Object),
  )
})
