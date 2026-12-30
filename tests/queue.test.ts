import { expect, test } from 'vitest'
import { ConnectionQueue } from '../src/connectionQueue'
test('connection gate favors active terminal, removes stale entries and releases just once', async () => {
  const q = new ConnectionQueue(2),
    order: number[] = []
  const release = [0, 1, 2, 3, 4].map((i) => q.schedule(i === 3, () => order.push(i)))
  release[1]()
  await Promise.resolve()
  expect(order).toEqual([3, 0])
  release[0]()
  release[0]()
  await Promise.resolve()
  expect(order).toEqual([3, 0, 2])
  release[3]()
  await Promise.resolve()
  expect(order).toEqual([3, 0, 2, 4])
  release.forEach((f) => f())
})
