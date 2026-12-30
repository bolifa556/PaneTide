import { expect, it } from 'vitest'
import { safeRows, stylesBefore, historyBuffer } from '../src/historyBuffer'
it('keeps color and row boundaries but strips terminal controls from review bytes', () => {
  const value = safeRows([
    '\x1b[1;38;5;7mhello\x1b[0m',
    '',
    '\x1b]52;c;not-a-clipboard\x07\x1b[6n\x1b[2J\x1b[?1049h\u009b5n',
    'abc\r\ndef',
  ])
  expect(value.split('\r\n')).toHaveLength(4)
  expect(value).toContain('\x1b[1;38;5;7mhello\x1b[0m\r\n\r\n')
  expect(value.replace(/\x1b\[[0-9;]*m/g, '')).not.toMatch(/[\x1b\x07\u009b]/)
  expect(value).toMatch(/abcdef$/)
})
it('decodes only neighboring blocks, carries color across rows and keeps the original text for copy', async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => 'line ' + i)
  rows[0] = '\x1b[31mfirst\x1b[0m'
  rows[255] = '\x1b[34m蓝色'
  rows[257] = '\x1b[m'
  expect(stylesBefore(rows, 256)).toBe('\x1b[34m')
  expect(stylesBefore(rows, 258)).toBe('')
  const buffer = historyBuffer(rows, 800, 32)
  await buffer.warm()
  expect(buffer.line(4999)?.translateToString(true)).toBe('line 4999')
  expect(buffer.line(4200)).toBeUndefined()
  await buffer.prepare(7, 10)
  expect(buffer.line(4999)).toBeUndefined()
  expect(buffer.line(256)?.getCell(0)?.getFgColor()).toBe(4)
  expect(buffer.text().slice(255, 258)).toEqual(['蓝色', 'line 256', ''])
  const late = buffer.prepare(0, 1)
  buffer.dispose()
  await late
  expect(buffer.line(0)).toBeUndefined()
})

import { plainLinks, webUrl } from '../src/webLinks'
it('keeps link labels and strips complete OSC packets when copying history', async () => {
  const buffer = historyBuffer(
    [
      '\x1b]8;;https://example.org/\x1b\\说明\x1b]8;;\x1b\\',
      '\x1b]52;c;private\x07hello',
      '\x1b]8;;file:///tmp/a\x07bad\x1b]8;;\x07',
    ],
    80,
    20,
  )
  await buffer.warm()
  expect(buffer.text()).toEqual(['说明', 'hello', 'bad'])
  expect(buffer.links(0)).toEqual([{ start: 0, end: 2, url: 'https://example.org/' }])
  expect(buffer.links(2)).toEqual([])
  expect(plainLinks('参考 (https://example.org/a(b))。')[0].url).toBe('https://example.org/a(b)')
  for (const s of [
    'data:text/plain,a',
    'javascript:window.close()',
    'https://name:pw@example.org/',
    'file:///tmp/a',
  ])
    expect(webUrl(s)).toBe('')
  buffer.dispose()
})
