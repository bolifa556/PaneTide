import { expect, test } from 'vitest'
import { balance, dividerDrag } from '../src/dividers'
import { arrange, branch, leaf } from '../src/layout'
const a = leaf('a'),
  b = leaf('b'),
  c = leaf('c'),
  d = leaf('d')

test('ratio magnets release smoothly and Option keeps exact whole pixels within min bounds', () => {
  const t = branch(a, b, 'x')
  const { sashes } = arrange(t, 1201, 820)
  const drag = dividerDrag(sashes[0], sashes)
  for (const n of [300, 400, 600, 800, 900]) {
    expect(drag(t, n - 5).offset).toBe(n)
    expect(drag(t, n + 9).offset).toBe(n)
    expect(drag(t, n + 11).offset).toBe(n + 11)
    expect(drag(t, n + 2, true)).toMatchObject({ offset: n + 2, guide: undefined })
  }
  expect(drag(t, 0, true).offset).toBe(215)
  expect(drag(t, 2000).offset).toBe(985)
})
test('a nonstandard divider attracts the adjacent row and its guide spans both', () => {
  const top = branch(a, b, 'x', 0.4)
  const bottom = branch(c, d, 'x', 0.5)
  const t = branch(top, bottom, 'y')
  const { sashes } = arrange(t, 1201, 801)
  const drag = dividerDrag(
    sashes.find((s) => s.id === bottom.id)!,
    sashes,
  )
  expect(drag(t, 485)).toMatchObject({ offset: 480, guide: { x: 480, y: 0, w: 1, h: 801 } })
  expect(drag(t, 485, true)).toMatchObject({ offset: 485, guide: undefined })
})
test('balancing nested strips weights equal cells and preserves the parent when scoped', () => {
  const cols = branch(a, branch(b, c, 'x', 0.65), 'x', 0.45)
  const t = branch(cols, d, 'y', 0.35)
  const local = arrange(balance(t, cols.id), 1202, 1001)
  for (const id of ['a', 'b', 'c']) expect(local.panes.get(id)).toMatchObject({ w: 400, h: 350 })
  expect(local.panes.get('d')).toMatchObject({ w: 1202, h: 650 })
  const whole = arrange(balance(t), 1202, 1001)
  expect(whole.panes.get('d')).toMatchObject({ w: 1202, h: 500 })
  for (const id of ['a', 'b', 'c']) expect(whole.panes.get(id)).toMatchObject({ w: 400, h: 500 })
})
