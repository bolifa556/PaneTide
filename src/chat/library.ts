// Persistence uses the same typed entries as the timeline. Each write only sends
// changed turns; live controls and transport packets are never serialized.
import { displayFields, displaySelection } from './recent'
import { invoke } from '@tauri-apps/api/core'
import { onServer, raw, slotOf } from '../routes'
import { TurnLog, type Block, type Entry } from './turnLog'
import type { Room, Packet } from './room'
import type { Chat } from '../types'
import type { Picture } from './pictureStream'

type StoredBlock = Pick<Block, 'id' | 'items'>
type Page = {
  turns: StoredBlock[]
  before?: number | null
  complete: boolean
  meta?: Record<string, unknown>
  revision: number
}
export type Match = {
  turn?: string
  room?: string
  count?: number
  id: string
  snippet: string
  before: boolean
  after: boolean
  user: boolean
}
const writing = new Map<string, Promise<unknown>>()
const flushers = new Set<() => void>()
export function historyKey(id: string) {
  return raw(id)
}
export const queryLibrary = <T>(query: object) => invoke<T>('library_query', { query })
export function saveHistory<T = unknown>(chat: string, op: Record<string, unknown>) {
  const next = (writing.get(chat) ?? Promise.resolve())
    .catch(() => {})
    .then(() => queryLibrary<T>({ chat, ...op }))
  writing.set(chat, next)
  const finish = () => {
    if (writing.get(chat) === next) writing.delete(chat)
  }
  next.then(finish, finish)
  return next
}
// Serialize the transport per chat, without holding a database lock or
// delaying the editor. Never retry a rejected remote revision automatically.
const synchronizing = new Map<string, Promise<boolean>>()
const scheduled = new Map<string, number>()
const destinations = new Map<string, string>()
const pulls = new Map<string, Promise<boolean>>()
const unsynced = new Set<string>()
export function syncHistory(id: string, push = false, removeRoom?: string) {
  const chat = historyKey(id)
  const previous = synchronizing.get(chat)
  if (!push && previous && pulls.get(chat) === previous) return previous
  if (push && !removeRoom) {
    clearTimeout(scheduled.get(chat))
    scheduled.delete(chat)
    destinations.delete(chat)
  }
  const next = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      await writing.get(chat)
      const request = onServer(slotOf(id))
      if (removeRoom) return request<boolean>('sync_history', { chat, push: true, removeRoom })
      if (!push && unsynced.has(id)) {
        // The remote CAS check rejects a divergent history before writing.
        await request<boolean>('sync_history', { chat, push: true })
        unsynced.delete(id)
      }
      try {
        const changed = await request<boolean>('sync_history', { chat, push })
        if (push) unsynced.delete(id)
        return changed
      } catch (error) {
        if (push && !String(error).includes('另一台设备已更新')) unsynced.add(id)
        else if (String(error).includes('另一台设备已更新')) unsynced.delete(id)
        throw error
      }
    })
  synchronizing.set(chat, next)
  if (!push) pulls.set(chat, next)
  function finish() {
    if (synchronizing.get(chat) === next) synchronizing.delete(chat)
    if (pulls.get(chat) === next) pulls.delete(chat)
  }
  next.then(finish, finish)
  return next
}
export function publishHistory(id: string, notify?: (s: string) => void, delay = 450) {
  const chat = historyKey(id)
  destinations.set(chat, id)
  clearTimeout(scheduled.get(chat))
  scheduled.set(
    chat,
    window.setTimeout(() => {
      void syncHistory(id, true).catch((e) => {
        if (String(e).includes('另一台设备已更新')) notify?.(String(e))
      })
    }, delay),
  )
}
export function cancelHistory(id: string) {
  const chat = historyKey(id)
  unsynced.delete(id)
  clearTimeout(scheduled.get(chat))
  scheduled.delete(chat)
  destinations.delete(chat)
}
export async function removeHistory(id: string) {
  const chat = historyKey(id)
  cancelHistory(id)
  await synchronizing.get(chat)?.catch(() => {})
  await saveHistory(chat, { op: 'delete' })
}
export async function drainHistory() {
  for (const f of flushers) f()
  await Promise.all(writing.values())
  // The durable copy is committed first. Kick outstanding mirrors without
  // making blur/quit dependent on the availability of a network link.
  for (const id of destinations.values()) void syncHistory(id, true).catch(() => {})
}
export async function historyPage(
  id: string,
  room = '',
  before?: number,
  limit?: number,
  beforeTurn?: string,
) {
  const chat = historyKey(id)
  await writing.get(chat)
  return queryLibrary<Page>({ op: 'page', chat, room, before, limit, beforeTurn })
}
// One point-in-time read. Never combine a newer branch/revision with
// earlier pages. Callers can stop after the native replay window is covered.
export async function historyBlocks(id: string, room = '', stop?: (turns: StoredBlock[]) => boolean) {
  const first = await historyPage(id, room, undefined, 100)
  let page = first
  const batches = [page.turns]
  while (page.before != null && !stop?.(page.turns)) {
    const next = await historyPage(id, room, page.before, 100)
    if (next.revision !== first.revision || next.before === page.before)
      throw Error('对话记录已变化，请重新读取')
    batches.push(next.turns)
    page = next
  }
  return { page: first, blocks: batches.reverse().flat(), partial: page.before != null }
}
export async function historyLog(id: string, room = '') {
  const { blocks } = await historyBlocks(id, room)
  return new TurnLog(blocks.flatMap((b) => b.items))
}
// Count literal matches without allocating one substring per match.
export function countMatches(lower: string, query: string) {
  if (!query) return 0
  let count = 0
  for (let i = lower.indexOf(query); i >= 0; i = lower.indexOf(query, i + query.length)) count++
  return count
}
export function historySearch(chats: Chat[], query: string, includeComplete = false) {
  return queryLibrary<Record<string, Match[]>>({
    op: 'search',
    includeComplete,
    chats: chats.map((c) => historyKey(c.id)),
    query,
  })
}

export function publicItem(e: Entry): Entry {
  const {
    id,
    kind,
    runtime,
    nativeMessage,
    chatOutcome,
    nativeInput,
    nativeMedia,
    checkpoint,
    nativeSeq,
    forkCursor,
    replayed,
    text,
    turnId,
    previewGroup,
    phase,
    title,
    sentAt,
    completedAt,
    durationMs,
    status,
    exitCode,
    cwd,
    action,
    children,
    stdin,
    toolInput,
    output,
    truncated,
    states,
    delegated,
    images,
    changes,
    prompts,
    agent,
    refs,
    origin,
    quote,
    source,
    attachments,
  } = e
  return {
    id,
    kind,
    runtime,
    nativeMessage,
    chatOutcome,
    nativeInput,
    nativeMedia,
    checkpoint,
    nativeSeq,
    forkCursor,
    replayed,
    text: text || '',
    turnId,
    previewGroup,
    phase,
    title,
    sentAt,
    completedAt,
    durationMs,
    status,
    exitCode,
    cwd,
    action,
    children,
    stdin,
    toolInput,
    output,
    truncated,
    states,
    delegated,
    images,
    changes,
    prompts,
    agent,
    refs,
    origin,
    quote,
    source,
    attachments,
  }
}
export function storedBlocks(blocks: Block[], agent?: string): StoredBlock[] {
  return blocks.map((b) => ({
    id: b.id,
    items: b.items.map((item) => ({ ...publicItem(item), agent: item.agent || agent })),
  }))
}

export class HistoryWriter {
  private marks = new WeakMap<Room, WeakSet<Block>>()
  private pending = new Map<Room, number>()
  private goal?: string
  private meta = new Map<string, Record<string, unknown>>()
  private warned = false
  constructor(
    private id: string,
    private agent: string,
    private notify: (s: string) => void,
  ) {}
  mount() {
    const flush = () => {
      for (const room of this.pending.keys()) this.commit(room)
    }
    flushers.add(flush)
    return () => {
      flush()
      flushers.delete(flush)
    }
  }
  metadata(room: string, fields: Record<string, unknown>) {
    const next = { ...this.meta.get(room), ...fields }
    this.meta.set(room, next)
    void saveHistory(historyKey(this.id), { op: 'write', room, meta: next })
      .then(() => publishHistory(this.id, this.notify))
      .catch(this.fail)
  }
  restore(room: Room, page: Page) {
    const view = page.meta?.selection as
      { agent?: string; fields?: NonNullable<Room['controls']>['fields'] } | undefined
    if (
      !view ||
      view.agent !== this.agent ||
      room.controls ||
      room.settings ||
      room.launch ||
      room.standby
    )
      return
    const display = displayFields(view.fields)
    if (!display) return
    room.previousControls = display
    this.meta.set(room.key, {
      ...this.meta.get(room.key),
      selection: { agent: this.agent, fields: display.fields },
    })
  }
  selection(room: Room) {
    if (
      !room.loaded ||
      room.locked ||
      room.launch ||
      room.settings?.applying ||
      room.controls?.saving ||
      room.key.startsWith('draft:')
    )
      return
    const fields = displaySelection(room)?.fields
    if (!fields && !room.controls) return
    const selection = fields ? { agent: this.agent, fields } : null
    if (JSON.stringify(this.meta.get(room.key)?.selection) === JSON.stringify(selection)) return
    this.metadata(room.key, { selection })
  }
  private fail = (e: unknown) => {
    if (!this.warned) this.notify('聊天记录未保存 · ' + String(e))
    this.warned = true
  }
  track(room: Room, p: Packet) {
    if (room.key.startsWith('draft:')) return
    if (p.type === 'controls' || p.type === 'loaded' || (p.type === 'permission' && p.confirmed))
      this.selection(room)
    if (p.type === 'goal') {
      this.goal = p.objective
      this.metadata('', { goal: p.objective || null })
      return
    }
    if (p.type === 'reverted') {
      // A rejected replacement can still follow a successful native rollback.
      // Publish that boundary independently, and ignore stale edit receipts.
      if (
        !p.requestId ||
        p.requestId !== room.delivery.pending?.id ||
        !p.turnId ||
        room.transcript.blocks.some((b) => b.id === p.turnId)
      )
        return
      void saveHistory(historyKey(this.id), { op: 'write', room: room.key, until: p.turnId })
        .then(() => publishHistory(this.id, this.notify))
        .catch(this.fail)
      return
    }
    if (p.type === 'historyEnd' || p.type === 'loaded' || p.type === 'done') {
      this.commit(room, p.type)
    } else if (
      room.loaded &&
      !this.pending.has(room) &&
      ['item', 'delta', 'output', 'interaction', 'patch', 'accepted'].includes(p.type)
    ) {
      this.pending.set(
        room,
        window.setTimeout(() => this.commit(room), 800),
      )
    }
  }
  removeRoom(key: string) {
    for (const [room, timer] of this.pending) {
      if (room.key === key) {
        clearTimeout(timer)
        this.pending.delete(room)
      }
    }
    this.meta.delete(key)
  }
  flush(room: Room) {
    this.commit(room, room.loaded && !room.more ? 'snapshot' : '')
  }
  private commit(room: Room, event = '') {
    clearTimeout(this.pending.get(room))
    this.pending.delete(room)
    if (room.previewOnly || !room.transcript.size || room.transcript.compacted) return
    const list = room.transcript.blocks
    const marks = this.marks.get(room) ?? new WeakSet<Block>()
    this.marks.set(room, marks)
    const diff = list.filter((b) => !marks.has(b))
    // A streaming checkpoint can have saved the last text before 'done'.
    // Commit the completion flag and schedule the mirror even in that case.
    if (!diff.length && event !== 'done') return
    for (const b of diff) marks.add(b)
    const firstPage = event === 'historyEnd' && !room.loaded
    const older = event === 'historyEnd' && room.loaded
    const replay =
      !room.continuing &&
      (firstPage || event === 'loaded') &&
      !room.resumeOnly &&
      !room.busy &&
      !room.more
    const meta = {
      ...this.meta.get(room.key),
      name: room.title || undefined,
      ...(this.goal ? { goal: this.goal } : {}),
    }
    const turns = storedBlocks(diff, this.agent)
    void saveHistory(historyKey(this.id), {
      op: 'write',
      room: room.key,
      turns,
      meta,
      head: firstPage && room.more,
      prepend: older,
      beforeTurn: older ? list[diff.length]?.id : undefined,
      replace: replay && room.diskBefore == null && !room.keepHistory && diff.length === list.length,
      complete:
        ((event === 'loaded' && !room.resumeOnly) ||
          event === 'historyEnd' ||
          event === 'snapshot' ||
          (event === 'done' && room.loaded && !room.resumeOnly)) &&
        !room.more
          ? true
          : undefined,
    }).then(
      () => {
        this.warned = false
        if (
          !room.locked &&
          (event === 'done' || event === 'loaded' || (event === 'historyEnd' && !room.more))
        )
          publishHistory(this.id, this.notify, event === 'done' ? 40 : 450)
      },
      (e) => {
        for (const b of diff) marks.delete(b)
        this.fail(e)
      },
    )
  }
}

const encoder = new TextEncoder()
async function libraryFile(chat: string, key: string, file?: File) {
  const header = encoder.encode(JSON.stringify([historyKey(chat), key, !!file]) + '\0')
  const data = file ? new Uint8Array(await new Blob([header, file]).arrayBuffer()) : header
  return invoke<ArrayBuffer>('library_file', data)
}
export async function storeFile(id: string, key: string, file: File) {
  await libraryFile(id, key, file)
}
export async function savedImage(id: string, pic: Picture) {
  const buf = await libraryFile(id, pic.id.startsWith('upload:') ? pic.id : 'pic:' + pic.id)
  if (!buf?.byteLength) return
  const head = new Uint8Array(buf, 0, Math.min(buf.byteLength, 12))
  const mime =
    head[0] === 137
      ? 'png'
      : head[0] === 255
        ? 'jpeg'
        : head[0] === 71
          ? 'gif'
          : head[0] === 82
            ? 'webp'
            : ''
  if (mime) return new File([buf], pic.name, { type: 'image/' + mime })
}
export async function storedAttachment(id: string, key: string, name: string, type: string) {
  const buf = await libraryFile(id, key)
  return new File([buf], name, { type })
}
