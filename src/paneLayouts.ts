import { branch, ids, leaf, type Tree } from './layout'

// Presets rearrange pane IDs only. A missing cell is supplied by the caller
// as a local draft, never by opening an Agent connection.
export const presets = [
  { key: 'one', label: '单个面板', count: 1 },
  { key: 'columns', label: '左右分屏', count: 2 },
  { key: 'rows', label: '上下分屏', count: 2 },
  { key: 'stackLeft', label: '左二右一', count: 3 },
  { key: 'stackRight', label: '左一右二', count: 3 },
  { key: 'grid', label: '四宫格', count: 4 },
] as const
export type Preset = (typeof presets)[number]

export function presetTree(key: Preset['key'], panes: string[]): Tree {
  const [a, b, c, d] = panes.map(leaf)
  switch (key) {
    case 'one':
      return a
    case 'columns':
      return branch(a, b, 'x')
    case 'rows':
      return branch(a, b, 'y')
    case 'stackLeft':
      return branch(branch(a, b, 'y'), c, 'x')
    case 'stackRight':
      return branch(a, branch(b, c, 'y'), 'x')
    case 'grid':
      return branch(branch(a, b, 'y'), branch(c, d, 'y'), 'x')
  }
}
export function presetKind(tree: Tree | null): Preset['key'] | undefined {
  if (!tree) return
  if (tree.kind === 'leaf') return 'one'
  const vertical = (node: Tree) =>
    node.kind === 'split' && node.axis === 'y' && node.a.kind === 'leaf' && node.b.kind === 'leaf'
  if (vertical(tree)) return 'rows'
  const { a, b } = tree
  if (tree.axis === 'y')
    return [a, b].every(
      (n) => n.kind === 'split' && n.axis === 'x' && n.a.kind === 'leaf' && n.b.kind === 'leaf',
    )
      ? 'grid'
      : undefined
  if (a.kind === 'leaf' && b.kind === 'leaf') return 'columns'
  if (vertical(a) && vertical(b)) return 'grid'
  if (vertical(a) && b.kind === 'leaf') return 'stackLeft'
  if (vertical(b) && a.kind === 'leaf') return 'stackRight'
}
// Preserve reading order while prioritising the focused pane and locked panes.
export function selectPanes(tree: Tree | null, active: string, locked: string[], count: number) {
  const list = ids(tree)
  const keep = new Set(list.filter((key) => key === active || locked.includes(key)))
  if (keep.size > count) return
  for (const id of list) {
    if (keep.size === count) break
    keep.add(id)
  }
  return list.filter((id) => keep.has(id))
}
