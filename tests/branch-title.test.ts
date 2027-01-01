import { test, expect } from 'vitest'
import { branchTitle } from '../src/branchTitle'
import type { Chat } from '../src/types'
const chat = (id: string, name: string, source?: string) =>
  ({ id: 'slot_' + id, name, branch: source ? { source, turn: null } : undefined }) as Chat
test('number against family, reservations and other visible titles', () => {
  const a = chat('a', '报告（2025）'),
    b = chat('b', '报告（2025）（2）', 'a'),
    c = chat('c', '报告（2025）（4）', 'b')
  expect(branchTitle(a, [a])).toBe(b.name)
  expect(branchTitle(b, [a, b, c])).toBe('报告（2025）（5）')
  expect(branchTitle(a, [a, b, c, chat('d', '报告（2025）（5）')], ['报告（2025）（6）'])).toBe(
    '报告（2025）（7）',
  )
  expect(branchTitle({ ...b, name: '新方向' }, [a, b])).toBe('新方向（2）')
  const long = chat('a', '☀'.repeat(80))
  expect(branchTitle(long, [long])).toHaveLength(60)
})
