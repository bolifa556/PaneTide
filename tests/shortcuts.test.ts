import { test, expect } from 'vitest'
import { shortcutsFor } from '../src/shortcuts'

const base = {
  key: 'd',
  code: 'KeyD',
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
}

test('macOS uses Command and preserves Ctrl and composing input for the terminal', () => {
  const keys = shortcutsFor('macos')
  expect(keys.hint('K')).toBe('⌘K')
  expect(keys.label('N')).toBe('⌘N')
  for (const key of ['n', 'k', 'b', 'w', ',', '2'])
    expect(keys.match({ ...base, metaKey: true, key })).toBe(key)
  expect(keys.match({ ...base, metaKey: true, key: 'Enter' })).toBe('enter')
  for (const key of ['d', 'z', 'ArrowRight']) {
    expect(keys.match({ ...base, metaKey: true, key })).toBe('')
    expect(keys.match({ ...base, metaKey: true, altKey: true, key })).toBe('')
  }
  expect(keys.match({ ...base, metaKey: true, shiftKey: true })).toBe('')
  expect(keys.match({ ...base, metaKey: true, isComposing: true })).toBe('')
  expect(keys.match({ ...base, ctrlKey: true })).toBe('')
})

test.each(['linux', 'windows'])('%s reserves Ctrl+Shift and handles shifted digit keys', (os) => {
  const keys = shortcutsFor(os)
  const mod = { ...base, ctrlKey: true, shiftKey: true }
  expect(keys.label('N')).toBe('Ctrl+Shift+N')
  expect(keys.match({ ...mod, key: 'N' })).toBe('n')
  expect(keys.match(mod)).toBe('')
  expect(keys.match({ ...mod, altKey: true })).toBe('')
  expect(keys.match({ ...mod, key: '!', code: 'Digit1' })).toBe('1')
  expect(keys.match({ ...mod, key: '<', code: 'Comma' })).toBe(',')
  expect(keys.match({ ...mod, shiftKey: false, key: 'c', code: 'KeyC' })).toBe('')
})
