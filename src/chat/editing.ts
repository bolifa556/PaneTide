import type { ContextRef } from './controls'
import type { PendingFile } from '../drafts'

export type Paste = { at: number; text: string }
type Text = { text: string; pastes?: Paste[] }
type Contents = Required<Text> & {
  files: PendingFile[]
  refs: ContextRef[]
  quote: string
  source: string
}
export type Selection = [number, number]
type Snapshot = Contents & { selection: Selection }
export const longText = (text: string) => text.length >= 1500 || (text.match(/\n/g)?.length ?? 0) >= 19

// Offsets are in the visible textarea. Adjacent cards retain insertion order.
export function expand({ text, pastes }: Text) {
  if (!pastes?.length) return text
  let start = 0,
    out = ''
  for (const p of pastes) {
    out += text.slice(start, p.at) + p.text
    start = p.at
  }
  return out + text.slice(start)
}
export function adjust(current: Required<Text>, next: string, cursor?: number) {
  const { text, pastes } = current
  if (!pastes.length || text === next) return pastes
  let a = 0,
    b = text.length,
    n = next.length
  while (a < Math.min(cursor ?? Infinity, b, n) && text[a] === next[a]) a++
  while (b > a && n > a && text[b - 1] === next[n - 1]) {
    b--
    n--
  }
  return pastes.map((p) => (p.at <= a ? p : { ...p, at: p.at < b ? a : p.at + n - b }))
}
export function fold(current: Required<Text>, selection: Selection, content: string) {
  const [a, b] = selection,
    text = current.text.slice(0, a) + current.text.slice(b)
  const pastes = adjust(current, text, a).slice()
  const after = pastes.findIndex((p) => p.at > a)
  pastes.splice(after < 0 ? pastes.length : after, 0, { at: a, text: content })
  return { text, pastes }
}
export function unfold({ text, pastes }: Required<Text>, index: number) {
  const p = pastes[index]
  return {
    text: text.slice(0, p.at) + p.text + text.slice(p.at),
    pastes: pastes
      .map((other, i) => (i > index ? { ...other, at: other.at + p.text.length } : other))
      .filter((_, i) => i !== index),
  }
}

// All transitions replace arrays. A checkpoint retains references to File
// objects, never a second byte buffer. No undo journal goes to disk.
export class Edits {
  private past: Snapshot[] = []
  private future: Snapshot[] = []
  private last = ''
  private time = 0
  private end = -1
  selection: Selection = [0, 0]
  restore?: Selection
  snapshot({ text, pastes, files, refs, quote, source }: Contents): Snapshot {
    return { text, pastes, files, refs, quote, source, selection: this.selection }
  }
  checkpoint(c: Contents, kind = '', end = -1) {
    const now = Date.now()
    if (
      !kind ||
      kind !== this.last ||
      (kind !== 'ime' &&
        (now - this.time > 700 ||
          this.selection[0] !== this.end ||
          this.selection[0] !== this.selection[1]))
    ) {
      this.past.push(this.snapshot(c))
      if (this.past.length > 100) this.past.shift()
    }
    this.future = []
    this.time = now
    this.last = kind
    this.end = end
  }
  separate() {
    this.last = ''
  }
  clear() {
    this.past = []
    this.future = []
    this.selection = [0, 0]
    this.restore = undefined
    this.separate()
  }
  move(c: Contents, redo: boolean) {
    const next = (redo ? this.future : this.past).pop()
    if (!next) return
    ;(redo ? this.past : this.future).push(this.snapshot(c))
    this.separate()
    return next
  }
}
