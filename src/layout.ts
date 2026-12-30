// VS Code Grid/SplitView separates a branching layout model from view instances.
// Keep every xterm at the same DOM depth even when its parent split changes.
export type Axis = 'x' | 'y'
export type Edge = 'left' | 'right' | 'top' | 'bottom' | 'center'
export type Leaf = { kind: 'leaf'; id: string }
export type Branch = { kind: 'split'; id: string; axis: Axis; ratio: number; a: Tree; b: Tree }
export type Tree = Leaf | Branch
export type Rect = { x: number; y: number; w: number; h: number }
export type Sash = {
  id: string
  axis: Axis
  box: Rect
  parent: Rect
  min: number
  max: number
  offset: number
}
export const leaf = (id: string): Leaf => ({ kind: 'leaf', id })
export const branch = (a: Tree, b: Tree, axis: Axis, ratio = 0.5): Branch => ({
  kind: 'split',
  id: crypto.randomUUID(),
  a,
  b,
  axis,
  ratio,
})
export function ids(t: Tree | null): string[] {
  return !t ? [] : t.kind === 'leaf' ? [t.id] : [...ids(t.a), ...ids(t.b)]
}
export function prune(t: Tree | null, id: string): Tree | null {
  if (!t || t.kind === 'leaf') return t?.id === id ? null : t
  const a = prune(t.a, id),
    b = prune(t.b, id)
  if (!a || !b) return a || b
  return a === t.a && b === t.b ? t : { ...t, a, b }
}
export const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x))
function transform(t: Tree, fn: (node: Tree) => Tree): Tree {
  const n = fn(t)
  if (n !== t || t.kind === 'leaf') return n
  const a = transform(t.a, fn),
    b = transform(t.b, fn)
  return a === t.a && b === t.b ? t : { ...t, a, b }
}
export function setRatio(t: Tree, id: string, ratio: number) {
  return transform(t, (n) =>
    n.kind === 'split' && n.id === id && n.ratio !== ratio
      ? { ...n, ratio: clamp(ratio, 0.01, 0.99) }
      : n,
  )
}
export function dock(tree: Tree | null, source: string, target: string, edge: Edge): Tree {
  if (!tree) return leaf(source)
  if (source === target || !ids(tree).includes(target)) return tree
  if (edge === 'center') {
    return transform(tree, (n) =>
      n.kind === 'split' ? n : n.id === target ? leaf(source) : n.id === source ? leaf(target) : n,
    )
  }
  const before = edge === 'left' || edge === 'top',
    axis = edge === 'left' || edge === 'right' ? 'x' : 'y'
  const base = prune(tree, source)
  if (!base) return leaf(source)
  return transform(base, (n) =>
    n.kind === 'leaf' && n.id === target
      ? branch(before ? leaf(source) : n, before ? n : leaf(source), axis)
      : n,
  )
}
export function restore(raw: unknown, valid: Set<string>): Tree | null {
  const seen = new Set<string>()
  function read(input: unknown, d: number): Tree | null {
    if (!input || typeof input !== 'object' || d > 80) return null
    const n = input as Partial<Branch> | Partial<Leaf>
    if (!n.id || typeof n.id !== 'string' || seen.has(n.id)) return null
    seen.add(n.id)
    if (n.kind === 'leaf') return valid.has(n.id) ? leaf(n.id) : null
    if (n.kind !== 'split') return null
    const a = read(n.a, d + 1),
      b = read(n.b, d + 1)
    return a && b
      ? {
          kind: 'split',
          id: n.id,
          axis: n.axis === 'y' ? 'y' : 'x',
          ratio: clamp(Number(n.ratio) || 0.5, 0.01, 0.99),
          a,
          b,
        }
      : a || b
  }
  return read(raw, 0)
}
export function zone(u: number, v: number): Edge {
  const d = Math.min(u, v, 1 - u, 1 - v)
  if (d > 0.27) return 'center'
  if (d === u) return 'left'
  if (d === v) return 'top'
  return d === 1 - u ? 'right' : 'bottom'
}
export function arrange(t: Tree | null, width: number, height: number, windowControls = false) {
  const panes = new Map<string, Rect>(),
    sashes: Sash[] = []
  const sizes = new Map<Tree, { w: number; h: number }>()
  // When the rail is hidden, only the first cell shares its title row with
  // the native window controls and both layout buttons.
  function measure(node: Tree, leading = false): { w: number; h: number } {
    if (node.kind === 'leaf') return { w: leading ? 324 : 215, h: 146 }
    const a = measure(node.a, leading),
      b = measure(node.b)
    sizes.set(node.a, a)
    sizes.set(node.b, b)
    return node.axis === 'x'
      ? { w: a.w + b.w + 1, h: Math.max(a.h, b.h) }
      : { w: Math.max(a.w, b.w), h: a.h + b.h + 1 }
  }
  function walk(n: Tree, box: Rect) {
    if (n.kind === 'leaf') {
      panes.set(n.id, box)
      return
    }
    const hor = n.axis === 'x',
      len = hor ? 'w' : 'h',
      pos = hor ? 'x' : 'y'
    const total = box[len] - 1,
      min = sizes.get(n.a)![len],
      max = total - sizes.get(n.b)![len]
    const offset = clamp(Math.round(n.ratio * total), min, max)
    walk(n.a, { ...box, [len]: offset })
    walk(n.b, { ...box, [pos]: box[pos] + offset + 1, [len]: total - offset })
    sashes.push({
      id: n.id,
      axis: n.axis,
      box: { ...box, [pos]: box[pos] + offset, [len]: 1 },
      parent: box,
      min,
      max,
      offset,
    })
  }
  const min = t ? measure(t, windowControls) : { w: 0, h: 0 }
  const bounds = {
    x: 0,
    y: 0,
    w: Math.max(min.w, Math.floor(width)),
    h: Math.max(min.h, Math.floor(height)),
  }
  if (t) walk(t, bounds)
  return { panes, sashes, bounds }
}
