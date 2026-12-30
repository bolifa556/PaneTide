import { expect, test } from 'vitest'
import { presetKind, presets, presetTree, selectPanes } from '../src/paneLayouts'
import {
  arrange,
  branch,
  dock,
  ids,
  leaf,
  prune,
  restore,
  setRatio,
  zone,
  type Tree,
} from '../src/layout'
test('nested splits on either axis have no grid limit or overlap', () => {
  let t: Tree = leaf('1')
  for (let i = 2; i <= 14; i++) t = dock(t, String(i), '1', i % 2 ? 'bottom' : 'left')
  expect(ids(t)).toHaveLength(14)
  const { panes, sashes, bounds } = arrange(t, 900, 720)
  expect(sashes.length).toBe(13)
  let area = 0
  for (const b of panes.values()) {
    expect(b.w).toBeGreaterThanOrEqual(215)
    expect(b.h).toBeGreaterThanOrEqual(146)
    area += b.w * b.h
    for (const v of panes.values()) {
      if (b !== v)
        expect(v.x >= b.x + b.w || b.x >= v.x + v.w || v.y >= b.y + b.h || b.y >= v.y + v.h).toBeTruthy()
    }
  }
  for (const s of sashes) area += s.box.w * s.box.h
  expect(area).toBe(bounds.w * bounds.h)
})
test('swap, replace, move and collapse never duplicate an opened chat', () => {
  let t: Tree = branch(leaf('a'), leaf('b'), 'x')
  t = dock(t, 'b', 'a', 'center')
  expect(ids(t)).toEqual(['b', 'a'])
  t = dock(t, 'c', 'a', 'center')
  expect(ids(t)).toEqual(['b', 'c'])
  t = dock(t, 'c', 'b', 'top')
  expect(ids(t)).toEqual(['c', 'b'])
  expect(prune(t, 'b')).toEqual(leaf('c'))
  expect(dock(t, 'c', 'c', 'left')).toBe(t)
})
test('restore discards missing and duplicate panes, clamps sizes', () => {
  const raw = branch(leaf('x'), branch(leaf('x'), leaf('y'), 'x'), 'y')
  expect(restore(raw, new Set(['x']))).toEqual(leaf('x'))
  const t = setRatio(raw, raw.id, 999)
  expect(arrange(t, 1000, 500).panes.get('y')!.h).toBe(146)
  expect(zone(0.5, 0.87)).toBe('bottom')
  expect(zone(0.01, 0.45)).toBe('left')
  expect(zone(0.5, 0.4)).toBe('center')
})
test('every preset preserves its pane order and the original tree', () => {
  const keys = ['a', 'b', 'c', 'd']
  const base = branch(branch(leaf('a'), leaf('b'), 'x', 0.4), branch(leaf('c'), leaf('d'), 'x'), 'y')
  const before = structuredClone(base)
  expect(presetKind(base)).toBe('grid')
  for (const { key, count } of presets) {
    const slots = selectPanes(base, 'a', [], count)!
    const selected = presetTree(key, slots)
    expect(presetKind(selected)).toBe(key)
    expect(ids(selected)).toEqual(keys.slice(0, count))
    expect(base).toEqual(before)
  }
})
test('reducing the layout keeps the focused and locked panes without changing order', () => {
  const base = presetTree('grid', ['a', 'b', 'c', 'd'])
  expect(selectPanes(base, 'd', ['b'], 1)).toBeUndefined()
  expect(selectPanes(base, 'd', ['b', 'b'], 2)).toEqual(['b', 'd'])
  expect(selectPanes(base, 'd', ['b'], 3)).toEqual(['a', 'b', 'd'])
  expect(selectPanes(base, 'd', ['d', 'elsewhere'], 1)).toEqual(['d'])
  expect(selectPanes(leaf('a'), 'a', [], 4)).toEqual(['a'])
})
test('reserve macOS window controls in the top left cell only when the rail is collapsed', () => {
  const base = branch(leaf('a'), branch(leaf('b'), leaf('c'), 'x'), 'x', 0.2)
  const widths = (collapsed: boolean) =>
    Array.from(arrange(base, 0, 0, collapsed).panes.values(), (b) => b.w)
  expect(widths(false)).toEqual([215, 215, 215])
  expect(widths(true)).toEqual([324, 215, 215])
  const vertical = branch(base, leaf('d'), 'y')
  expect(arrange(vertical, 790, 610, true).bounds.w).toBe(790)
  expect(arrange(vertical, 790, 610, true).panes.get('a')!.w).toBe(324)
})
