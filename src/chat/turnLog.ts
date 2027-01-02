import { unzlibSync } from 'fflate'
import type { Picture } from './Images'

export type ChangedFile = {
  path: string
  diff: string
  counts?: { add: number; remove: number }
  truncated?: boolean
}
export type Entry = {
  // The summary lives once in output. Retained strings are hashes of
  // existing public messages; no native system prompt or credentials.
  checkpoint?: {
    kind: 'codex' | 'dsh' | 'qoder' | 'claude' | 'opencode' | 'antigravity'
    keep?: string[]
    seqs?: number[]
    startMessage?: string
    position?: number
    complete?: boolean
  }
  forkCursor?: string
  nativeSeq?: number
  runtime?: string
  nativeMessage?: string
  chatOutcome?: string
  nativeInput?: string
  nativeMedia?: string[]
  replayed?: boolean
  agent?: string
  origin?: import('./delivery').Letter['origin']
  quote?: string
  source?: string
  refs?: import('./controls').ContextRef[]
  attachments?: { key: string; name: string; type: string }[]
  previewGroup?: string
  control?: import('./controlStream').ActivityGroup
  changes?: ChangedFile[]
  images?: Picture[]
  prompts?: { title: string; options?: string[] }[]
  states?: string[]
  delegated?: boolean
  id: string
  kind: string
  text: string
  turnId?: string
  phase?: string
  title?: string
  sentAt?: number
  editable?: boolean
  completedAt?: number
  durationMs?: number
  status?: string
  exitCode?: number
  cwd?: string
  action?: string
  children?: string[]
  output?: string
  expandOutput?: boolean
  stdin?: string
  toolInput?: string
  truncated?: boolean
}
type Event = Entry & { type?: string }
export type Block = { id: string; items: Entry[]; completed?: string }
type Bucket = { id: string; items: Entry[]; index: number; runningTools: number }
const activeTool = (e: Entry) =>
  Number(
    e.status === 'inProgress' &&
      !['reasoning', 'userMessage', 'agentMessage', 'turnEnd'].includes(e.kind),
  )
type Slot = { bucket: Bucket; index: number }

// Provider response identifiers need only be unique within one turn.
// Keep the native identifier intact for inspection, search and history.
export function messageKey({ id, turn }: { id: string; turn?: string }) {
  return turn ? '\0' + turn + '\0' + id : id
}
const replyEvent = (e: Event) => e.kind === 'agentMessage' || (!e.kind && e.type === 'delta')
function slotKey(e: Event) {
  return e.turnId && replyEvent(e) ? messageKey({ id: e.id, turn: e.turnId }) : e.id
}

// A hydrated completion belongs to exactly one native entry. Replaying a
// lightweight history page must not erase a result or submitted interactions.
export function restoreTool(old: Entry, row: Entry): Entry {
  if (
    !old.turnId ||
    old.turnId !== row.turnId ||
    old.id !== row.id ||
    old.kind !== row.kind ||
    (row.runtime && old.runtime && row.runtime !== old.runtime) ||
    (row.toolInput != null && old.toolInput != null && row.toolInput !== old.toolInput) ||
    old.text !== row.text
  )
    return row
  if (row.kind !== 'commandExecution' && row.kind !== 'mcpToolCall' && row.kind !== 'dynamicToolCall')
    return row
  const keep =
    old.status === row.status &&
    (row.status === 'completed' || row.status === 'failed' || row.status === 'interrupted') &&
    old.output != null &&
    !old.truncated &&
    (row.expandOutput ||
      row.output == null ||
      (old.output.length > row.output.length && row.output.includes('truncated for persistence ...')))
  const inputs = (old.stdin && !row.stdin) || (old.toolInput && !row.toolInput)
  if (!keep && !inputs) return row
  return {
    ...row,
    ...(inputs ? { stdin: row.stdin ?? old.stdin, toolInput: row.toolInput ?? old.toolInput } : {}),
    ...(keep ? { output: old.output, expandOutput: undefined, truncated: false } : {}),
  }
}

function merged(prev: Entry | undefined, p: Event): Entry | undefined {
  if (
    p.type === 'patch' &&
    prev &&
    (prev.kind !== 'fileChange' || prev.status !== 'inProgress' || prev.turnId !== p.turnId)
  )
    return
  if (p.type === 'interaction') {
    if (
      prev?.kind !== 'commandExecution' ||
      prev.turnId !== p.turnId ||
      prev.status !== 'inProgress' ||
      !p.text
    )
      return
    return { ...prev, stdin: (prev.stdin ?? '') + p.text }
  }
  if (p.type === 'output') {
    if (!prev) return
    // This is only the in-progress window. The completion replaces it.
    const output = (prev.output || '') + p.text
    let start = Math.max(0, output.length - 20000)
    if (start && output.charCodeAt(start) >= 0xdc00 && output.charCodeAt(start) <= 0xdfff) start++
    return { ...prev, output: output.slice(start), truncated: prev.truncated || start > 0 }
  }
  if (p.type !== 'delta') {
    if (
      prev?.checkpoint?.kind === 'codex' &&
      p.kind === 'contextCompaction' &&
      !p.checkpoint &&
      p.output === undefined &&
      p.status === 'completed'
    )
      return { ...p, checkpoint: prev.checkpoint, output: prev.output }
    if (prev) {
      p = restoreTool(prev, p)
      if (
        prev.kind === 'commandExecution' &&
        prev.status === 'inProgress' &&
        p.text === prev.text &&
        p.kind === prev.kind &&
        p.turnId === prev.turnId &&
        p.output == null &&
        !p.expandOutput &&
        prev.output
      )
        p = { ...p, output: prev.output, truncated: prev.truncated }
    }
    if (prev?.action?.startsWith('chat') && prev.kind === p.kind)
      return { ...p, action: prev.action, chatOutcome: p.chatOutcome ?? prev.chatOutcome }
    if (
      prev?.kind === 'userMessage' &&
      p.kind === 'userMessage' &&
      (prev.origin || prev.quote || prev.refs?.length || prev.attachments?.length)
    )
      return {
        ...p,
        text: prev.text,
        nativeInput: p.nativeInput ?? prev.nativeInput,
        nativeMedia: p.nativeMedia ?? prev.nativeMedia,
        origin: prev.origin,
        quote: prev.quote,
        source: prev.source,
        refs: prev.refs,
        attachments: prev.attachments,
        images: prev.images || p.images,
      }
    return p
  }
  return {
    ...prev,
    runtime: p.runtime ?? prev?.runtime,
    agent: p.agent ?? prev?.agent,
    nativeMessage: p.nativeMessage ?? prev?.nativeMessage,
    replayed: p.replayed ?? prev?.replayed,
    id: p.id,
    turnId: p.turnId ?? prev?.turnId,
    kind: p.kind || prev?.kind || 'agentMessage',
    text: (prev?.text || '') + p.text,
    ...(p.images?.length ? { images: [...(prev?.images ?? []), ...p.images] } : {}),
  }
}

// The arrival index is also the source for keyboard history. Never rescan
// completed messages or recreate every turn's array for a streamed token.
export class TurnLog {
  private slots = new Map<string, Slot>()
  private groups = new Map<string, Bucket>()
  private fallback = ''
  private snapshot: Block[] = []
  private changed = new Set<Bucket>()
  private points?: string[]
  private revision = 0
  private packing = false
  private cold?: {
    data: Uint8Array
    compressed: boolean
    count: number
    cards: Map<string, Entry['control']>
  }
  previewFields?: import('./controls').Controls
  get compacted() {
    return !!this.cold
  }
  // Keep the exact history of adapters which cannot replay it. No disk
  // cache or new subscription is needed. Controls retain their identity
  // (the renderer authenticates them by reference) but never image data.
  async compact() {
    if (this.packing || this.cold || !this.slots.size) return
    const version = this.revision
    this.packing = true
    try {
      const cards = new Map<string, Entry['control']>()
      const entries = Array.from(this.values(), (item) => {
        if (!item.control) return item
        cards.set(item.id, item.control)
        return { ...item, control: undefined }
      })
      const bytes = new TextEncoder().encode(JSON.stringify(entries))
      let data: Uint8Array = bytes
      if (bytes.length > 1024 && typeof CompressionStream === 'function') {
        const zip = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))
        const packed = new Uint8Array(await new Response(zip).arrayBuffer())
        if (packed.length < bytes.length) data = packed
      }
      if (this.revision !== version) return
      for (const card of cards.values()) if (card) card.thumb = undefined
      this.cold = { data, compressed: data !== bytes, count: entries.length, cards }
      this.slots.clear()
      this.groups.clear()
      this.changed.clear()
      this.snapshot = []
      this.points = undefined
    } catch {
      /* If a WebView cannot encode the log, retain the original. */
    } finally {
      this.packing = false
    }
  }
  restore() {
    if (this.packing) this.revision++
    const pack = this.cold
    if (!pack) return
    const data = pack.compressed ? unzlibSync(pack.data) : pack.data
    const items: Entry[] = JSON.parse(new TextDecoder().decode(data))
    for (const item of items) if (pack.cards.has(item.id)) item.control = pack.cards.get(item.id)
    this.cold = undefined
    this.rebuild(items)
  }
  get questions() {
    this.restore()
    if (!this.points) {
      this.points = []
      for (const e of this.values()) if (e.kind === 'userMessage') this.points.push(e.id)
    }
    return this.points
  }
  item(id: string) {
    this.restore()
    const slot = this.slots.get(id)
    return slot?.bucket.items[slot.index]
  }
  preview(id: string) {
    this.restore()
    const slot = this.slots.get(id)
    if (!slot) return
    const { bucket, index } = slot
    const q = bucket.items[index]
    let reply = '',
      attachment = ''
    for (let i = index + 1; i < bucket.items.length; i++) {
      const item = bucket.items[i]
      if (item.kind === 'userMessage') break
      if (item.kind === 'agentMessage' && item.text) {
        reply = item.text
        if (item.phase !== 'commentary') break
      }
      if (item.images?.length) attachment = '图片'
      else if (item.kind === 'fileChange') attachment = '文件更改'
    }
    return { prompt: q.text || (q.images?.length ? '图片' : '附件'), reply: reply || attachment }
  }
  constructor(entries: Iterable<Entry> = []) {
    for (const e of entries) this.add(e)
  }
  get size() {
    return this.cold?.count ?? this.slots.size
  }
  // Tools can finish out of order, and progress notes can follow a live command.
  // Keep the check local to this turn, including adapters without turn IDs.
  hasRunningTool(turn?: string) {
    this.restore()
    const group = turn && this.groups.get(turn)
    if (group) return group.runningTools > 0
    const last = this.blocks.at(-1)
    return !!last && (!turn || !last.items.at(-1)?.turnId) && !!this.groups.get(last.id)?.runningTools
  }
  latest(turn?: string) {
    this.restore()
    const last = this.blocks.at(-1)?.items.at(-1)
    return !turn || !last?.turnId || last.turnId === turn ? last : this.groups.get(turn)?.items.at(-1)
  }
  get blocks(): Block[] {
    this.restore()
    if (this.changed.size) {
      // Copy only the array of references. A streamed delta replaces its
      // own turn, including late results from an earlier tool or subagent.
      const next = this.snapshot.slice()
      for (const g of this.changed)
        next[g.index] = {
          id: g.id,
          items: g.items,
          completed: g.items.find((e) => e.kind === 'turnEnd' && e.status === 'completed')?.turnId,
        }
      this.changed.clear()
      this.snapshot = next
    }
    return this.snapshot
  }
  *values() {
    if (this.cold) this.restore()
    for (const { bucket, index } of this.slots.values()) yield bucket.items[index]
  }
  prompts() {
    const history: string[] = []
    for (const entry of this.values()) if (entry.kind === 'userMessage') history.push(entry.text)
    return history.reverse()
  }
  // Reconcile recent snapshots only when they overlap. Keep previously
  // paged turns. A replay without stable ids (some ACPs) replaces the page.
  refresh(page: TurnLog) {
    if (!page.size) return
    const ids = new Set(page.blocks.map((b) => b.id))
    const first = this.blocks.findIndex((b) => ids.has(b.id))
    if (first < 0) return this.rebuild(page.values())
    // Preserve object identity for untouched turns. A common reconnect
    // replays the tail verbatim, including all collapsed tooling.
    const before = this.blocks
    const same = page.blocks.map((b, i) => {
      const old = before[first + i]
      return (
        old?.id === b.id &&
        old.items.length === b.items.length &&
        old.items.every(
          (a, j) =>
            a === b.items[j] ||
            (!a.control && !b.items[j].control && JSON.stringify(a) === JSON.stringify(b.items[j])),
        )
      )
    })
    if (first + same.length === before.length && same.every(Boolean)) return
    this.rebuild([...before.slice(0, first).flatMap((b) => b.items), ...page.values()])
    const next = this.blocks
    for (let i = 0; i < next.length; i++) {
      if (i >= first && !same[i - first]) continue
      const old = before[i]
      if (old?.id !== next[i].id) continue
      this.groups.get(old.id)!.items = old.items
      next[i] = old
    }
  }
  prepend(older: TurnLog) {
    // The first replay page can overlap the active turn. Keep the live
    // entry at the earlier position, including any text received meanwhile.
    const entries = new Map<string, Entry>()
    for (const item of older.values()) entries.set(slotKey(item), item)
    for (const item of this.values()) entries.set(slotKey(item), item)
    this.rebuild(entries.values())
  }
  revert(before: string) {
    this.restore()
    const bucket = this.groups.get(before)
    if (!bucket) return
    // Remove only the tail. Earlier React blocks and expanded tool views
    // keep their identity even in a conversation with many loaded pages.
    const removed = this.blocks.slice(bucket.index)
    this.snapshot = this.snapshot.slice(0, bucket.index)
    const invalid = new Set<string>()
    for (const block of removed) {
      this.groups.delete(block.id)
      for (const item of block.items) {
        this.slots.delete(slotKey(item))
        invalid.add(item.id)
      }
    }
    this.points = this.points?.filter((id) => !invalid.has(id))
    this.fallback = this.slots.get(this.questions.at(-1) ?? '')?.bucket.id ?? ''
    return invalid
  }
  private rebuild(entries: Iterable<Entry>) {
    this.revision++
    this.cold = undefined
    this.points = undefined
    this.groups.clear()
    this.slots.clear()
    this.snapshot = []
    this.changed.clear()
    this.fallback = ''
    for (const item of entries) this.add(item)
  }
  private invalidate(g: Bucket) {
    if (this.changed.has(g)) return
    if (g.index < this.snapshot.length) g.items = g.items.slice()
    this.changed.add(g)
  }
  private add(item: Entry) {
    if (item.kind === 'userMessage') {
      this.points = undefined
      // Some adapters send the native turn id only on the question. Later
      // unlabelled tool events and replies belong to that same bucket.
      this.fallback = item.turnId || item.id
    }
    const id = item.turnId || item.previewGroup || this.fallback || (this.fallback = item.id)
    let bucket = this.groups.get(id)
    if (!bucket) {
      bucket = { id, index: this.groups.size, items: [], runningTools: 0 }
      this.groups.set(id, bucket)
    }
    this.invalidate(bucket)
    this.slots.set(slotKey(item), { bucket, index: bucket.items.length })
    bucket.runningTools += activeTool(item)
    bucket.items.push(item)
  }
  // A bridge receipt can arrive ahead of its native tool. Replace the
  // transient id in place so the actual command owns all later output.
  replacePlaceholder(before: string, after: string, turn: string) {
    const slot = this.slots.get(before)
    if (!before.startsWith('lookup:') || !slot || slot.bucket.id !== turn || this.slots.has(after))
      return false
    this.slots.delete(before)
    this.slots.set(after, slot)
    return true
  }
  apply(p: Event) {
    this.restore()
    let slot = this.slots.get(slotKey(p))
    if (!slot && replyEvent(p)) {
      // Some streams add the turn ID only to the final message, or omit
      // it on a later text delta. Only reuse the fallback inside its turn.
      const other = this.slots.get(p.turnId ? p.id : messageKey({ id: p.id, turn: this.fallback }))
      if (
        other &&
        other.bucket.items[other.index].kind === 'agentMessage' &&
        (!p.turnId || other.bucket.id === p.turnId || other.bucket.id === p.id)
      )
        slot = other
    }
    const old = slot?.bucket.items[slot.index]
    const item = merged(old, p)
    if (!item) return
    if (!slot || !old) return this.add(item)
    this.invalidate(slot.bucket)
    slot.bucket.runningTools += activeTool(item) - activeTool(old)
    slot.bucket.items[slot.index] = item
    if (old.turnId !== item.turnId || (old.kind === 'userMessage') !== (item.kind === 'userMessage'))
      this.rebuild([...this.values()])
  }
}
