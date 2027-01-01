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

test('confirmed choices survive a journal reload without carrying permissions or stale agent state', async () => {
  const book = writer()
  const r = new Room('', () => {})
  r.phase = 'ready'
  r.controls = {
    saving: false,
    fields: [
      {
        field: 'permission',
        value: 'limited',
        choices: [
          { value: 'limited', label: '默认权限' },
          { value: 'full', label: '完全访问权限' },
        ],
      },
      { field: 'model', value: 'a', choices: [{ value: 'a', label: 'Model A' }] },
    ],
  }
  book.selection(r)
  book.selection(r)
  await vi.advanceTimersByTimeAsync(0)
  const calls = invokeMock.mock.calls.filter(([name]) => name === 'library_query')
  expect(calls).toHaveLength(1)
  const meta = (calls[0][1] as any).query.meta
  expect(JSON.stringify(meta)).not.toContain('full')
  const restored = new Room('', () => {})
  const page = { turns: [], complete: true, revision: 1, meta }
  writer().restore(restored, page)
  expect(restored.previousControls?.fields.map((f) => f.value)).toEqual(['limited', 'a'])
  expect(restored.settings).toBeUndefined()
  expect(restored.controls).toBeUndefined()
  restored.receive({ type: 'loaded' } as Packet)
  restored.receive({ type: 'controls', id: '', kind: '', text: '', fields: [] } as Packet)
  expect(restored.previousControls?.fields).toHaveLength(2)
  restored.receive({
    type: 'controls',
    id: '',
    kind: '',
    text: '',
    fields: [],
    authoritative: true,
  } as Packet)
  expect(restored.previousControls).toBeUndefined()
  new HistoryWriter('root', 'Other', () => {}).restore(restored, page)
  expect(restored.previousControls).toBeUndefined()
})
