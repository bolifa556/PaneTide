import { clamp, setRatio, type Sash, type Tree, type Rect } from './layout'
import { tracks } from './docking'

export function balance(tree: Tree, group = tree.id): Tree {
  if (tree.kind === 'leaf') return tree
  if (tree.id !== group) {
    const a = balance(tree.a, group)
    const b = balance(tree.b, group)
    return a === tree.a && b === tree.b ? tree : { ...tree, a, b }
  }
  // Three columns encoded as (A, (B, C)) need 1/3 and 1/2, not two
  // half-and-half splits. Count only consecutive cuts on the same axis.
  const even = (n: Tree): Tree => {
    if (n.kind === 'leaf') return n
    const a = even(n.a),
      b = even(n.b)
    const x = tracks(a, n.axis),
      y = tracks(b, n.axis)
    const ratio = x / (x + y)
    return a === n.a && b === n.b && ratio === n.ratio ? n : { ...n, ratio, a, b }
  }
  return even(tree)
}

export function dividerDrag(s: Sash, all: Sash[]) {
  const axis = s.axis
  const cross = axis === 'x' ? 'y' : 'x',
    size = axis === 'x' ? 'w' : 'h',
    extent = axis === 'x' ? 'h' : 'w'
  const span = s.parent[size] - 1
  const targets = new Map<number, Rect>()
  function add(offset: number, other?: Rect) {
    if (offset < s.min || offset > s.max) return
    const guide = targets.get(offset) ?? { ...s.box, [axis]: s.parent[axis] + offset }
    if (other) {
      const low = Math.min(guide[cross], other[cross])
      const high = Math.max(guide[cross] + guide[extent], other[cross] + other[extent])
      guide[cross] = low
      guide[extent] = high - low
    }
    targets.set(offset, guide)
  }
  for (const ratio of [0.25, 1 / 3, 0.5, 2 / 3, 0.75]) add(Math.round(ratio * span))
  for (const other of all) {
    if (other.axis !== axis) continue
    // Descendants move with this split and cannot provide a stable target.
    if (
      other.box[cross] + other.box[extent] <= s.box[cross] ||
      s.box[cross] + s.box[extent] <= other.box[cross]
    )
      add(other.box[axis] - s.parent[axis], other.box)
  }
  let held: number | undefined
  return (tree: Tree, raw: number, free = false) => {
    const pos = clamp(Math.round(raw), s.min, s.max)
    if (free) held = undefined
    else if (held === undefined || Math.abs(held - pos) > 10) {
      held = undefined
      let distance = 7
      for (const offset of targets.keys()) {
        const d = Math.abs(pos - offset)
        if (d < distance) {
          distance = d
          held = offset
        }
      }
    }
    const offset = held ?? pos
    return {
      tree: offset === s.offset ? tree : setRatio(tree, s.id, offset / span),
      guide: held === undefined ? undefined : targets.get(held),
      offset,
    }
  }
}
