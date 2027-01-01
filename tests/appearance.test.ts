import { expect, test } from 'vitest'
import { defaults, selectTheme, restoreLook, lookProperties } from '../src/appearance'

test('old theme IDs and explicit backgrounds survive migration, other backgrounds follow themes', () => {
  const old = restoreLook({ theme: 2, scene: 2, compact: true, font: 'Menlo' })
  expect(old).toMatchObject({ theme: 2, scene: 2, density: 'compact', chatSize: 15, font: 'Menlo' })
  expect(selectTheme(old, 4)).toMatchObject({ scene: 3, theme: 4 })
  const wall = restoreLook({ theme: 1, scene: 4 })
  expect(selectTheme(wall, 0)).toMatchObject({ scene: 4, lastWall: 4 })
  expect(selectTheme({ ...old, customScene: true }, 4)).toMatchObject({ scene: 2 })
})
test('local palette layer survives added tokens and cannot inject CSS or resources', () => {
  const overrides = {
    'gpt-light': {
      week: '#0f6295',
      'pt-menu-radius': '11px',
      'pt-fold-time': '120ms',
      'chat-font': '苹方',
      bg: '#12345678',
      'row-h': '8000px',
      'chat-width': 'url(https://invalid.test)',
      wallpaper: 'url(file:///etc)',
      color: 'red',
      'pt-menu-shadow': 'none',
    },
  }
  const before = JSON.stringify(overrides)
  const values = lookProperties(defaults, overrides)
  expect(values).toMatchObject({
    '--week': '#0f6295',
    '--pt-menu-radius': '11px',
    '--pt-menu-shadow': 'none',
    '--pt-fold-time': '120ms',
    '--chat-font': '"苹方",var(--ui)',
    '--bg': '#12345678',
    '--row-h': '31px',
    '--chat-width': '736px',
    '--wallpaper': 'none',
    '--inline-code-radius': '6px',
  })
  expect(values).not.toHaveProperty('--color')
  expect(lookProperties(selectTheme(defaults, 1), overrides)['--week']).toBe('')
  expect(JSON.stringify(overrides)).toBe(before)
})
