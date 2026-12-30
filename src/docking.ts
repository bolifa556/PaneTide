import {
  clamp,
  arrange,
  branch,
  dock,
  ids,
  leaf,
  prune,
  zone,
  type Axis,
  type Edge,
  type Rect,
  type Sash,
  type Tree,
} from './layout'

export type Proposal = {
  tree: Tree
  box: Rect
  key: string
  label: string
  scroll: { left: number; top: number }
}
type Side = Exclude<Edge, 'center'>
const here = (b: Rect, x: number, y: number) => x >= b.x && y >= b.y && x < b.x + b.w && y < b.y + b.h
const axisOf = (edge: Side): Axis => (edge === 'left' || edge === 'right' ? 'x' : 'y')
const towards = (e: Side) => e === 'left' || e === 'top'
const perpendicular = (a: Axis) => (a === 'x' ? 'y' : 'x')
const length = (a: Axis) => (a === 'x' ? 'w' : 'h')

// A perpendicular group occupies one place in a strip of columns/rows.
export function tracks(n: Tree, axis: Axis): number {
  return n.kind === 'split' && n.axis === axis ? tracks(n.a, axis) + tracks(n.b, axis) : 1
}
function outside(base: Tree, source: string, edge: Side) {
  const axis = axisOf(edge)
  const share = 1 / (tracks(base, axis) + 1)
  return towards(edge)
    ? branch(leaf(source), base, axis, share)
    : branch(base, leaf(source), axis, 1 - share)
}
function relocate(t: Tree, source: string, target: string, place: (group: Tree) => Tree): Tree {
  // Remove the source from the original tree, including the case where the
  // target was its own parent and would disappear if we pruned the tree first.
  function walk(n: Tree): Tree | null {
    if (n.id === target) return place(n)
    if (n.kind === 'leaf') return n.id === source ? null : n
    const a = walk(n.a),
      b = walk(n.b)
    if (!a || !b) return a || b
    return a === n.a && b === n.b ? n : { ...n, a, b }
  }
  return walk(t) ?? t
}

// A row can cross several separately split columns. Join only real,
// pixel-aligned separators. Never split a conversation to manufacture a row.
function across(n: Tree, axis: Axis, at: number, lines: Map<string, Sash>): [Tree, Tree] | null {
  if (n.kind === 'leaf') return null
  if (n.axis === axis) return Math.abs(lines.get(n.id)!.box[axis] - at) <= 1 ? [n.a, n.b] : null
  const a = across(n.a, axis, at, lines),
    b = across(n.b, axis, at, lines)
  if (!a || !b) return null
  return [{ ...n, a: a[0], b: b[0] }, branch(a[1], b[1], n.axis, n.ratio)]
}

function inserted(pair: [Tree, Tree], id: string, axis: Axis, ratio: number) {
  const a = prune(pair[0], id),
    b = prune(pair[1], id)
  if (!a || !b) return a ? branch(a, leaf(id), axis, ratio) : branch(leaf(id), b!, axis, ratio)
  const share = 1 / (tracks(a, axis) + tracks(b, axis) + 1)
  const first = (1 - share) * ratio
  return branch(a, branch(leaf(id), b, axis, share / (1 - first)), axis, first)
}

const hints = {
  left: '左侧分屏',
  right: '右侧分屏',
  top: '上方分屏',
  bottom: '下方分屏',
  center: '替换当前面板',
}
type Hit = { key: string; label: string; build: () => Tree }

// All coordinates are local to the visible board. A proposal is computed
// once per destination. Preview and release use the very same tree.
export function planDock(
  tree: Tree,
  source: string,
  width: number,
  height: number,
  options: { windowControls?: boolean; locked?: string[]; scrollX?: number; scrollY?: number } = {},
) {
  const grid = arrange(tree, width, height, options.windowControls)
  const sashes = new Map(grid.sashes.map((s) => [s.id, s]))
  const nodes = new Map<string, Tree>()
  const parents = new Map<string, Tree>()
  function index(n: Tree) {
    nodes.set(n.id, n)
    if (n.kind === 'split') {
      parents.set(n.a.id, n)
      parents.set(n.b.id, n)
      index(n.a)
      index(n.b)
    }
  }
  index(tree)
  const dx = options.scrollX || 0,
    dy = options.scrollY || 0

  function edgeHit(target: string, edge: Side): Hit {
    return {
      key: target + edge,
      label: hints[edge],
      build: () =>
        relocate(tree, source, target, (n) => {
          const base = prune(n, source)
          return base ? outside(base, source, edge) : n
        }),
    }
  }

  function separator(x: number, y: number): Hit | undefined {
    const point = { x, y }
    let nearest: Sash | undefined
    let distance = 11
    for (const s of grid.sashes) {
      const cross = perpendicular(s.axis)
      const d = Math.abs(point[s.axis] - s.box[s.axis] - 0.5)
      if (
        d < distance &&
        point[cross] >= s.box[cross] - 1 &&
        point[cross] <= s.box[cross] + s.box[length(cross)] + 1
      ) {
        nearest = s
        distance = d
      }
    }
    if (!nearest) return
    const { axis, box, id } = nearest,
      cross = perpendicular(axis)
    const at = box[axis]
    let target = nodes.get(id)!
    // Near a junction, extend across the adjoining, aligned segments.
    // Away from it the same gesture inserts only in this local group.
    const along = point[cross] - box[cross]
    if (Math.min(along, box[length(cross)] - along) < 56) {
      let parent = parents.get(id)
      while (parent && across(parent, axis, at, sashes)) {
        target = parent
        parent = parents.get(parent.id)
      }
    }
    const group = sashes.get(target.id)!.parent
    return {
      key: target.id + '-' + axis + at,
      label: axis === 'x' ? '插入一列' : '插入一行',
      build: () =>
        relocate(tree, source, target.id, (n) =>
          inserted(
            across(n, axis, at, sashes)!,
            source,
            axis,
            (at - group[axis]) / (group[length(axis)] - 1),
          ),
        ),
    }
  }

  function hit(u: number, v: number): Hit | undefined {
    if (u < 0 || v < 0 || u >= width || v >= height || options.locked?.includes(source)) return
    const distances = { top: v, bottom: height - v, left: u, right: width - u }
    const edge = (Object.keys(distances) as Side[]).reduce((a, b) =>
      distances[a] <= distances[b] ? a : b,
    )
    if (tree.kind === 'split' && distances[edge] <= 24) return edgeHit(tree.id, edge)
    const x = u + dx,
      y = v + dy
    const seam = separator(x, y)
    if (seam) return seam
    const pane = [...grid.panes].find(([, b]) => here(b, x, y))
    if (!pane) return
    const [target, b] = pane
    const side = zone((x - b.x) / b.w, (y - b.y) / b.h)
    if (side !== 'center') {
      const axis = axisOf(side),
        len = length(axis),
        across = length(perpendicular(axis))
      // The thin band between the joint and an ordinary leaf drop targets
      // the nearest wider group sharing this edge.
      const inner = towards(side) ? 0 : b[len]
      const distance = Math.abs((axis === 'x' ? x : y) - b[axis] - inner)
      if (distance <= 40) {
        let parent = parents.get(target)
        while (parent && parent !== tree) {
          const area = sashes.get(parent.id)!.parent
          const end = area[axis] + (towards(side) ? 0 : area[len])
          if (end !== b[axis] + inner) break
          if (area[across] > b[across]) return edgeHit(parent.id, side)
          parent = parents.get(parent.id)
        }
      }
    }
    if (source === target || (side === 'center' && options.locked?.includes(target))) return
    return {
      key: target + side,
      label: side === 'center' && grid.panes.has(source) ? '交换面板' : hints[side],
      build: () => dock(tree, source, target, side),
    }
  }
  let last: Proposal | undefined,
    px = 0,
    py = 0
  return (x: number, y: number): Proposal | undefined => {
    const next = hit(x, y)
    if (!next) return (last = undefined)
    if (last && next.key !== last.key) {
      const d = Math.hypot(px - x, py - y)
      const n = Math.min(1, 7 / Math.max(1, d))
      if (hit(x + (px - x) * n, y + (py - y) * n)?.key === last.key) return last
    }
    px = x
    py = y
    if (last?.key === next.key) return last
    const result = next.build()
    const layout = arrange(result, width, height, options.windowControls)
    const rect = layout.panes.get(source)
    if (!rect || layout.panes.size !== ids(result).length) return (last = undefined)
    // Keep the destination visible when minimum cell sizes make the plane
    // larger than the window. Use this same viewport for the drop.
    const scroll = {
      left: clamp(
        dx,
        Math.max(0, rect.x + Math.min(width, rect.w) - width),
        Math.min(rect.x, layout.bounds.w - width),
      ),
      top: clamp(
        dy,
        Math.max(0, rect.y + Math.min(height, rect.h) - height),
        Math.min(rect.y, layout.bounds.h - height),
      ),
    }
    const box = { ...rect, x: rect.x - scroll.left, y: rect.y - scroll.top }
    return (last = { key: next.key, label: next.label, tree: result, box, scroll })
  }
}
