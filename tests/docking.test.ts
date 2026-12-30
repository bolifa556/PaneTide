import { test, expect } from 'vitest'
import { branch, leaf, arrange, ids, type Tree } from '../src/layout'
import { planDock } from '../src/docking'

const a = leaf('a'),
  b = leaf('b'),
  c = leaf('c'),
  d = leaf('d')
const pair = branch(a, b, 'x')
const columns = branch(branch(a, c, 'y'), branch(b, d, 'y'), 'x')
const rows = branch(branch(a, b, 'x'), branch(c, d, 'x'), 'y')

test('the board edge spans both columns, a leaf splits only the chosen column, and center swaps in place', () => {
  const plan = () => planDock(pair, 'c', 1201, 801)
  const outer = plan()(930, 790)!
  expect(outer.box).toEqual({ x: 0, y: 401, w: 1201, h: 400 })
  expect(plan()(930, 740)!.box).toEqual({ x: 601, y: 401, w: 600, h: 400 })
  expect(plan()(880, 8)!.box).toEqual({ x: 0, y: 0, w: 1201, h: 400 })
  expect(plan()(9, 188)!.box).toEqual({ x: 0, y: 0, w: 400, h: 801 })
  expect(plan()(1193, 188)!.box).toEqual({ x: 801, y: 0, w: 400, h: 801 })
  expect(ids(plan()(845, 398)!.tree)).toEqual(['a', 'c'])
  const swap = planDock(pair, 'a', 1201, 801)(845, 398)!
  expect(ids(swap.tree)).toEqual(['b', 'a'])
})

test.each([columns, rows])(
  'aligned dividers support both crossing directions regardless of split order',
  (tree) => {
    const joint = () => planDock(tree, 'e', 1201, 801)
    const col = joint()(600, 372)!
    expect(col.box.h).toBe(801)
    expect(col.box.w).toBeCloseTo(400, 0)
    const row = joint()(635, 400)!
    expect(row.box.w).toBe(1201)
    expect(row.box.h).toBeGreaterThanOrEqual(266)
  },
)

test('partial dividers and subgroups stay local, never cut an unaligned neighbor', () => {
  expect(planDock(columns, 'e', 1201, 801)(260, 400)!.box.w).toBe(600)
  expect(planDock(rows, 'e', 1201, 801)(600, 150)!.box.h).toBe(400)
  const offset = branch(branch(a, c, 'y', 0.38), branch(b, d, 'y'), 'x')
  expect(planDock(offset, 'e', 1201, 801)(624, 400)!.box.w).toBe(600)
  const nested = branch(rows, leaf('z'), 'x', 0.7)
  const group = planDock(nested, 'e', 1601, 1101)(306, 523)!
  expect(group.box.w).toBe(1120)
})

test('moving a visible pane removes the original, even inside the target subtree', () => {
  for (const tree of [columns, rows]) {
    for (const source of ['a', 'b', 'c', 'd', 'e']) {
      const plan = planDock(tree, source, 1201, 801)
      for (const [x, y] of [
        [5, 40],
        [1102, 795],
        [1180, 362],
        [600, 373],
        [622, 400],
        [240, 400],
        [309, 199],
        [520, 180],
        [875, 623],
      ]) {
        const drop = plan(x, y)
        if (!drop) continue
        const all = ids(drop.tree)
        if (source === 'e' && ((x === 309 && y === 199) || (x === 875 && y === 623))) {
          expect(all).toHaveLength(4)
          expect(all).toContain(source)
        } else expect(all.sort()).toEqual([...new Set([...ids(tree), source])].sort())
        const actual = arrange(drop.tree, 1201, 801)
        expect(actual.panes.get(source)).toEqual(drop.box)
        expect(new Set(actual.sashes.map((s) => s.id)).size).toBe(all.length - 1)
      }
    }
  }
})

test('magnetic edges resist small reversals, and locked targets cannot be replaced', () => {
  const plan = planDock(pair, 'c', 1201, 801)
  const over = plan(820, 779)!
  expect(plan(820, 775)).toBe(over)
  expect(plan(820, 760)).not.toBe(over)
  expect(plan(-1, 30)).toBeUndefined()
  expect(planDock(pair, 'c', 1201, 801, { locked: ['b'] })(890, 371)).toBeUndefined()
  expect(planDock(pair, 'b', 1201, 801, { locked: ['b'] })(85, 130)).toBeUndefined()
})

test('proposals never duplicate a leaf in deeply nested and narrow boards', () => {
  let t: Tree = leaf('0')
  for (let i = 1; i < 12; i++) t = branch(t, leaf(String(i)), i % 2 ? 'x' : 'y', 0.59)
  for (const source of ['0', '2', '5', '11', '12']) {
    const plan = planDock(t, source, 884, 704)
    for (let y = 5; y < 704; y += 74)
      for (let x = 5; x < 884; x += 61) {
        const move = plan(x, y)
        if (!move) continue
        const members = ids(move.tree)
        expect(members.length).toBe(new Set(members).size)
        expect(members).toContain(source)
      }
  }
})
