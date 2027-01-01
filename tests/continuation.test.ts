import { test, expect } from 'vitest'
import { fitContext, type ImportContext } from '../src/chat/continuation'

test('provider input counts UTF-8 bytes, the request and JSON escaping while full history stays intact', () => {
  const cmd = { op: 'send', text: '请继续'.repeat(26000) }
  const data: ImportContext = {
    token: 'thread:3',
    items: [
      { role: 'user', text: '最早的消息' },
      { role: 'assistant', text: '中🙂\t"\\'.repeat(160000) },
    ],
  }
  const c = fitContext(data, cmd, 'thread', 'codex')
  expect(
    new TextEncoder().encode(JSON.stringify({ ...cmd, continuation: c }) + '\n').length,
  ).toBeLessThanOrEqual(1048576)
  expect(c.reference).toBe('thread')
  expect(c.items.length).toBe(1)
  expect(c.items[0].text.length).toBeGreaterThan(50000)
  expect(c.items[0].text).not.toMatch(/^[\udc00-\udfff]/)
  expect(data.items[1].text.endsWith(c.items[0].text)).toBe(true)
  expect(data.items[1].text.length).toBeGreaterThan(c.items[0].text.length)
  expect(() => fitContext(data, { text: '中'.repeat(380000) }, 'thread', 'codex')).toThrow('拆分')
})
test('short deltas keep roles, oversized ACP history starts with the first complete recent exchange', () => {
  const items: ImportContext['items'] = [
    { role: 'user', text: '旧'.repeat(120000) },
    { role: 'assistant', text: 'old reply' },
    { role: 'user', text: '检查' },
    { role: 'assistant', text: '已完成' },
  ]
  expect(fitContext({ items, token: 't' }, {}, 'thread', 'qoder')).toEqual({
    items: items.slice(2),
    token: 't',
    reference: 'thread',
  })
  expect(fitContext({ items, token: 't' }, {}, 'thread', 'codex')).toEqual({ items, token: 't' })
})
