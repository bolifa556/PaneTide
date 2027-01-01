import { beforeEach, test, expect, vi } from 'vitest'
import { Continuation } from '../src/chat/continuation'
import { digest } from '../src/chat/nativeContext'
import { TurnLog } from '../src/chat/turnLog'
import type { Transfer } from '../src/types'

const { history, write, reference } = vi.hoisted(() => ({
  history: vi.fn(),
  write: vi.fn(),
  reference: vi.fn(),
}))
vi.mock('../src/chat/library', () => ({
  historyBlocks: history,
  saveHistory: write,
  queryLibrary: reference,
  historyKey: (s: string) => s,
}))
const transfer: Transfer = {
  root: 'root',
  revision: 3,
  active: 'target',
  sessions: [{ id: 'target', key: 'b', agent: 'qoder' }],
}
const base = { id: 'base', items: [{ id: 'b', turnId: 'base', kind: 'userMessage', text: 'question' }] }
const arrived = {
  id: 'r',
  items: [
    { id: 'q', turnId: 'r', kind: 'userMessage', text: 'new', runtime: 'target' },
    { id: 'a', turnId: 'r', kind: 'agentMessage', text: 'confirmed', runtime: 'target' },
  ],
}
beforeEach(() => {
  vi.clearAllMocks()
  write.mockResolvedValue(undefined)
  reference.mockResolvedValue(true)
})
test('a lost receipt requires both stored and native proof before clearing the pending write', async () => {
  history.mockResolvedValue({
    page: {
      complete: true,
      meta: { dispatching: 'root:3', promptDigest: await digest('new'), cutoff: 'base' },
    },
    blocks: [base, arrived],
  })
  const c = new Continuation('root', transfer)
  c.replay = new TurnLog(arrived.items)
  expect(await c.begin({ text: 'later' })).toBeUndefined()
  expect(write).toHaveBeenCalledWith(
    'root',
    expect.objectContaining({
      meta: expect.objectContaining({ consumed: 'root:3', dispatching: null }),
    }),
  )
  const bad = new Continuation('root', transfer)
  bad.replay = new TurnLog([{ ...arrived.items[0], text: 'different' }, arrived.items[1]])
  await expect(bad.verify()).rejects.toThrow('原生会话已变化')
})
test('a partial transfer grants the cutoff only, and retries after injection never repeat it', async () => {
  history.mockResolvedValue({
    page: { complete: true },
    blocks: [{ ...base, items: [{ ...base.items[0], text: 'q'.repeat(120001) }] }],
  })
  const c = new Continuation('root', transfer)
  const data = await c.begin({ text: 'new' }, 'peer')
  expect(data?.reference).toBe('root')
  expect(reference).toHaveBeenCalledWith({
    chat: 'target',
    chats: ['root'],
    through: 'base',
    peer: 'peer',
    op: 'reference',
  })
  await expect(c.begin({ text: 'second' })).rejects.toThrow('未确认')
  await c.injected(data!.token)
  expect(await c.begin({ text: 'second' })).toBeUndefined()
  await c.receipt(data!.token, true)
  expect(write.mock.calls.at(-1)?.[1].meta.consumed).toBe('root:3')
})
