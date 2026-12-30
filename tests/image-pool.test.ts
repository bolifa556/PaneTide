import { test, expect } from 'vitest'
import { PicturePool } from '../src/chat/imagePool'

test('encoded byte budget across streams, LRU is scoped to each transport', () => {
  const cache = new PicturePool(6, 3)
  const main = { visible: true },
    side = { visible: true }
  const f = new File(['12'], 'x'),
    g = new File(['new'], 'y')
  cache.put(main, 'conflict', f)
  cache.put(side, 'conflict', g)
  expect(cache.get(main, 'conflict')).toBe(f)
  cache.put(main, 'last', f)
  expect(cache.get(side, 'conflict')).toBeUndefined()
  expect(cache.get(main, 'conflict')).toBe(f)
  cache.trim(side)
  expect(cache.get(main, 'last')).toBe(f)
  cache.trim()
  expect(cache.get(main, 'last')).toBeUndefined()
  side.visible = false
  cache.put(side, 'hidden', f)
  expect(cache.get(side, 'hidden')).toBeUndefined()
})
test('slow devices do not block each other, preview overtakes preload, expired work is removed', async () => {
  const pool = new PicturePool(100, 6)
  const owners = ['a', 'b', 'c', 'd'].map((device) => ({ device, visible: true }))
  const started: number[] = [],
    release: (() => void)[] = []
  function schedule(n: number, device: number, priority: 0 | 1 | 2) {
    const task = {
      owner: owners[device],
      priority,
      start: (done: () => void) => {
        started.push(n)
        release[n] = done
      },
      cancel: () => {},
    }
    pool.schedule(task)
    return task
  }
  schedule(1, 0, 1)
  schedule(2, 0, 0)
  const expired = schedule(3, 0, 1)
  schedule(4, 1, 1)
  schedule(5, 2, 1)
  schedule(6, 3, 1)
  schedule(7, 0, 2)
  expect(started).toEqual([1, 4, 5, 6, 7])
  pool.withdraw(expired)
  for (const n of started) release[n]()
  await Promise.resolve()
  expect(started).toEqual([1, 4, 5, 6, 7, 2])
})
test('shared thumbnail and preview, independent abort and lazy reload', async () => {
  const { imageStream } = await import('../src/chat/pictureStream')
  const reader = imageStream('device')
  const log: { id: string; request: string; cancel?: boolean }[] = []
  reader.connect(async (request, id, _priority, cancel) => {
    log.push({ id, request, cancel })
  })
  const thumb = new AbortController(),
    pic = { id: 'test', name: 'original.png' }
  const first = reader.read(pic, thumb.signal, 0)
  const preview = reader.read(pic)
  thumb.abort()
  expect(log).toHaveLength(1)
  reader.receive({ request: log[0].request, data: 'YWJj', mime: 'image/png', done: true })
  expect(await first).toBe(await preview)
  expect(await (await preview).text()).toBe('abc')
  reader.visible(false)
  reader.visible(true)
  const abort = new AbortController()
  const gone = reader.read(pic, abort.signal, 1)
  abort.abort()
  await expect(gone).rejects.toThrow()
  expect(log).toHaveLength(3)
  expect(log.at(-1)?.cancel).toBe(true)
  reader.close()
})
