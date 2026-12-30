import { expect, test } from 'vitest'
import { textPage } from '../src/chat/textPage'

test('text previews count BOM bytes and restart at an exact UTF-8 boundary', () => {
  const message = '第一行🍎\uFEFF\n第二行是中文'
  const bytes = new TextEncoder().encode('\uFEFF' + message)
  for (let i = 4; i < bytes.length; i++) {
    const a = textPage(bytes.subarray(0, i), 0, bytes.length)!
    const b = textPage(bytes.subarray(a.offset), a.offset, bytes.length)!
    expect(a.text + b.text).toBe(message)
    expect(a.partial).toBe(true)
    expect(b.offset).toBe(bytes.length)
    expect(b.partial).toBe(false)
  }
})
test('binary, malformed, interrupted and empty previews', () => {
  expect(textPage(Uint8Array.of(1, 0), 0, 2)).toBeUndefined()
  expect(textPage(Uint8Array.of(0xff), 0, 1)).toBeUndefined()
  expect(textPage(new Uint8Array(0), 0, 0)).toMatchObject({ text: '', partial: false })
  expect(() => textPage(new Uint8Array(0), 0, 1)).toThrow('中断')
  expect(() => textPage(Uint8Array.of(1), 0, 0)).toThrow('大小')
})
