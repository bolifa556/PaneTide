import { drainHistory, storedAttachment, savedImage } from './chat/library'
import { type Annotation, marksOf } from './chat/annotations'
import { nativeStore, drainStore, put, text as getText, get, pack, unpack } from './desktopStore'
import type { Letter } from './chat/delivery'
import type { Connection } from './types'
import { slotOf } from './routes'

// Routes rotate on reconnect. Use the durable login and conversation instead.
const prefix = (slot: string) => 'draft.' + JSON.stringify(slot) + '.'
// Keep the exact same identity for offline panels, including legacy station names
// and hosts reached by an alias. Never reconstruct it from a display label.
export function draftOrigin(c: Connection) {
  if (c.station && !c.draftOrigin) return [c.station.device, c.station.program] as const
  const [host, user] = c.draftOrigin ?? [c.target.host, c.workspace]
  return [host, c.target.port, user, c.profile.account] as const
}
export function draftKey(c: Connection | ReturnType<typeof draftOrigin>, id: string) {
  return prefix(slotOf(id)) + JSON.stringify([...('target' in c ? draftOrigin(c) : c), id])
}
export function matchesOrigin(scope: string, origin: ReturnType<typeof draftOrigin>) {
  if (origin.length === 2) return JSON.stringify(origin) === scope
  try {
    const label = JSON.parse(scope)
    if (!Array.isArray(label) || label.length !== 5 || origin.length !== 4) return false
    const [account, , host, port, user] = label
    return origin[3] === account && origin[0] === host && origin[1] === port && origin[2] === user
  } catch {
    return false
  }
}
export const pageKey = (id: string) => prefix('compose') + JSON.stringify([id])
export type SavedDraft = { text: string; key: string; dirty?: boolean }
export type PendingFile = {
  marks?: Annotation[]
  side?: string
  file: File
  image: boolean
  missing?: boolean
}
type StoredFile = {
  marks?: Annotation[]
  side?: string
  bytes: ArrayBuffer
  name: string
  type: string
  image: boolean
  modified: number
}
export function restoreDraft(key: string): SavedDraft {
  return { key, text: '' }
}
let db: Promise<IDBDatabase> | undefined
function open() {
  if (!db)
    db = new Promise<IDBDatabase>((ok, no) => {
      const req = indexedDB.open('panetide-drafts', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('pending')
      req.onsuccess = () => ok(req.result)
      req.onerror = () => {
        db = undefined
        no(req.error)
      }
    })
  return db
}
function done(tx: IDBTransaction) {
  return new Promise<void>((ok, no) => {
    tx.oncomplete = () => ok()
    tx.onabort = () => no(tx.error)
  })
}
async function write(fn: (store: IDBObjectStore) => void) {
  const tx = (await open()).transaction('pending', 'readwrite', { durability: 'strict' })
  fn(tx.objectStore('pending'))
  await done(tx)
}
// Keep typed text independent of attachment encoding. No text is stored from
// navigation through command history, and only pending drafts have records.
export function writeText(draft: SavedDraft, text: string) {
  draft.text = text
  draft.dirty = true
  if (nativeStore()) return put('d:' + draft.key, text)
  return write((store) => (text ? store.put(text, draft.key) : store.delete(draft.key)))
}
const pending = new Map<string, Promise<void>>()
// Detaching a channel can pause queued messages after the user deleted the
// chat. Only the current mount can enqueue another write for this draft.
const activeQueues = new Map<string, DraftQueue>()
export async function flushDrafts() {
  window.dispatchEvent(new Event('panetide:commit-views'))
  await Promise.all([...activeQueues.values()].map((q) => q.commit()))
  await Promise.all(pending.values())
  await Promise.all([drainStore(), drainHistory()])
}
if (typeof window !== 'undefined') {
  const flush = async () => {
    try {
      await flushDrafts()
      return true
    } catch {
      window.dispatchEvent(new Event('panetide:save-failed'))
      return false
    }
  }
  Object.assign(window, { panetideFlush: flush })
  window.addEventListener('pagehide', flush)
  window.addEventListener('blur', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flush()
  })
}
export async function loadFiles(key: string) {
  await pending.get(key)?.catch(() => {})
  if (nativeStore()) {
    const [text, buf] = await Promise.all([getText('d:' + key), get('d:' + key + '.files')])
    const files = (unpack(buf) as StoredFile[]).map((item) => ({
      file: new File([item.bytes], item.name, { type: item.type, lastModified: item.modified }),
      image: item.image,
      marks: marksOf(item.marks),
      side: item.side,
    }))
    return { text, files }
  }
  const tx = (await open()).transaction('pending')
  const store = tx.objectStore('pending')
  const data = store.get(key + '.files'),
    text = store.get(key)
  await done(tx)
  const files: PendingFile[] = (data.result ?? []).map((item: StoredFile) => ({
    file: new File([item.bytes], item.name, { type: item.type, lastModified: item.modified }),
    image: item.image,
    marks: marksOf(item.marks),
    side: item.side,
  }))
  return { text: String(text.result ?? ''), files }
}
export function writeFiles(key: string, files: PendingFile[]) {
  // WebKit can drop file-backed Blob references when its process exits.
  let task: Promise<void>
  task = Promise.resolve().then(async () => {
    const values = await Promise.all(
      files.map(async ({ file, image, side, marks }) => ({
        marks,
        bytes: await file.arrayBuffer(),
        name: file.name,
        type: file.type,
        modified: file.lastModified,
        side,
        image,
      })),
    )
    const bytes = nativeStore() && values.length ? await pack(values) : undefined
    if (pending.get(key) !== task) return
    if (nativeStore()) return put('d:' + key + '.files', bytes)
    await write((s) => (files.length ? s.put(values, key + '.files') : s.delete(key + '.files')))
  })
  pending.set(key, task)
  return task.finally(() => {
    if (pending.get(key) === task) pending.delete(key)
  })
}
function clearConversation(store: IDBObjectStore, key: string) {
  store.delete(key)
  store.delete(IDBKeyRange.bound(key + '.', key + '/', false, true))
}
// A separate namespace in the same store keeps disposable previews out of
// the editor transaction. Sending a draft must not delete the last reply.
export async function loadPreview(key: string): Promise<string> {
  if (nativeStore()) return getText('r:' + key)
  const tx = (await open()).transaction('pending')
  const request = tx.objectStore('pending').get('recent.' + key)
  await done(tx)
  return typeof request.result === 'string' ? request.result : ''
}
export function savePreview(key: string, value: string) {
  if (nativeStore()) return put('r:' + key, value || undefined)
  return write((s) => (value ? s.put(value, 'recent.' + key) : s.delete('recent.' + key)))
}
export async function discardDraft(key: string) {
  activeQueues.delete(key)
  for (const id of pending.keys()) if (id === key || id.startsWith(key + '.')) pending.delete(id)
  if (nativeStore()) {
    await Promise.all([put('d:' + key + '.outbox'), put('r:' + key)])
    return
  }
  return write((s) => {
    clearConversation(s, key)
    s.delete('recent.' + key)
  })
}
export function clearServerDrafts(slot: string) {
  const p = prefix(slot)
  for (const key of activeQueues.keys()) if (key.startsWith(p)) activeQueues.delete(key)
  for (const key of pending.keys()) if (key.startsWith(p)) pending.delete(key)
  if (nativeStore()) return Promise.all([put('d:' + p), put('r:' + p)])
  return write((s) => {
    s.delete(IDBKeyRange.bound(p, p + '\uffff'))
    s.delete(IDBKeyRange.bound('recent.' + p, 'recent.' + p + '\uffff'))
  })
}

type Part = Omit<StoredFile, 'bytes' | 'side'> & { id: string; size: number; missing?: boolean }
type LetterRecord<F> = Omit<Letter, 'files'> & { files: F[] }
type DraftRecord<F> = {
  key: string
  text: string
  draftGoal?: string
  pastes?: import('./chat/editing').Paste[]
  refs?: Letter['refs']
  quote: string
  source: string
  files: F[]
  rows: LetterRecord<F>[]
}
type DraftState = Omit<DraftRecord<PendingFile>, 'rows'> & { delivery: { rows: Letter[] } }

async function readPart(key: string) {
  if (nativeStore()) return get('d:' + key)
  const tx = (await open()).transaction('pending')
  const req = tx.objectStore('pending').get(key)
  await done(tx)
  return req.result as ArrayBuffer | undefined
}

// Keep all rooms of one conversation in one small manifest. A file has one
// stable ID even when the editor hands it to a waiting or retried message.
export class DraftQueue {
  private ids = new WeakMap<File, string>()
  private saved = new Set<string>()
  private writing?: Promise<void>
  // Only retain a live editor that failed its most recent write. A later
  // quit/blur must retry that draft even if no further keystroke arrived.
  private retry?: ReadonlyMap<string, DraftState>
  private moving?: Promise<void>
  private deferred?: {
    timer: ReturnType<typeof setTimeout>
    rooms: ReadonlyMap<string, DraftState>
    done: (p: Promise<void>) => void
    task: Promise<void>
  }
  private changed = false
  private legacy = false
  private group: string
  constructor(
    private key: string,
    private recovered?: () => void,
  ) {
    this.group = key + '.outbox'
  }

  get active() {
    return activeQueues.get(this.key) === this
  }

  release() {
    if (this.active) {
      void this.commit().catch(() => window.dispatchEvent(new Event('panetide:save-failed')))
      activeQueues.delete(this.key)
    }
  }
  // Keep this queue and its File identities alive across the first connection.
  // Edits made during the move flush against the new key, never the old one.
  moveTo(next: string) {
    if (this.moving) return this.moving
    const move = this.transfer(next).finally(() => {
      this.moving = undefined
    })
    this.moving = move
    return move
  }
  private async transfer(next: string) {
    if (!this.active || !this.key.startsWith(prefix('compose')) || !next.endsWith(']'))
      throw Error('草稿已关闭')
    await this.commit()
    const to = next + '.outbox'
    if (nativeStore()) {
      await put('d:' + this.group + '.move', 'd:' + to)
    } else {
      const tx = (await open()).transaction('pending', 'readwrite', { durability: 'strict' })
      const store = tx.objectStore('pending')
      const cursor = store.openCursor(IDBKeyRange.bound(this.group, this.group + '/', false, true))
      let moved = false
      cursor.onsuccess = () => {
        const row = cursor.result
        if (!row) {
          if (!moved) tx.abort()
          return
        }
        if (row.key === this.group) moved = true
        store.add(row.value, to + String(row.key).slice(this.group.length))
        row.delete()
        row.continue()
      }
      await done(tx)
    }
    if (!this.active) return
    activeQueues.delete(this.key)
    this.key = next
    this.group = to
    activeQueues.set(next, this)
  }
  commit(): Promise<void> {
    if (this.moving) return this.moving.then(() => this.commit())
    const wait = this.deferred
    if (!wait) return this.writing ?? (this.retry ? this.save(this.retry) : Promise.resolve())
    clearTimeout(wait.timer)
    this.deferred = undefined
    wait.done(this.save(wait.rooms))
    return wait.task
  }

  async load(): Promise<DraftRecord<PendingFile>[]> {
    activeQueues.set(this.key, this)
    await pending.get(this.group)?.catch(() => {})
    const raw = await readPart(this.group)
    if (!raw?.byteLength) {
      // The branch editor and a pre-existing text draft use the ordinary
      // composer records. Transfer those rows on the first successful edit.
      const [main, side] = await Promise.all([loadFiles(this.key), loadFiles(this.key + '.side')])
      this.legacy = !!(main.text || side.text || main.files.length || side.files.length)
      const all = new Map<string, DraftRecord<PendingFile>>()
      const room = (key: string) => {
        if (!all.has(key)) all.set(key, { key, text: '', files: [], source: '', quote: '', rows: [] })
        return all.get(key)!
      }
      Object.assign(room(''), main)
      for (const [k, text] of side.text ? JSON.parse(side.text) : []) room(k || 'draft:1').text = text
      for (const f of side.files) room(f.side || 'draft:1').files.push(f)
      return [...all.values()]
    }
    const records: DraftRecord<Part>[] = JSON.parse(new TextDecoder().decode(raw))
    const restored = new Map<string, File>()
    const decode = async (list: Part[]) => {
      const files: PendingFile[] = []
      for (const p of list) {
        const valid = !p?.missing && /^[0-9a-f-]{36}$/.test(p?.id)
        let file = valid ? restored.get(p.id) : undefined
        if (!file && valid) {
          const bytes = await readPart(this.group + '.' + p.id).catch(() => undefined)
          this.saved.add(p.id)
          if (bytes && bytes.byteLength === p.size) {
            file = new File([bytes], p.name, { type: p.type, lastModified: p.modified })
            restored.set(p.id, file)
            this.ids.set(file, p.id)
          }
        }
        files.push(
          file
            ? { image: p.image, file, marks: marksOf(p.marks) }
            : {
                image: false,
                missing: true,
                file: new File([], p?.name || '缺失附件'),
              },
        )
      }
      return files
    }
    const rooms: DraftRecord<PendingFile>[] = []
    for (const r of records) {
      const rows: Letter[] = []
      for (const row of r.rows) rows.push({ ...row, files: await decode(row.files) })
      rooms.push({ ...r, rows, files: await decode(r.files) })
    }
    return rooms
  }

  save(rooms: ReadonlyMap<string, DraftState>, typing = false): Promise<void> {
    if (!this.active) return Promise.resolve()
    if (this.moving)
      return this.moving.then(
        () => this.save(rooms, typing),
        () => this.save(rooms, typing),
      )
    if (this.deferred) return typing ? this.deferred.task : this.commit()
    if (typing && !this.writing) {
      let done!: (p: Promise<void>) => void
      const task = new Promise<void>((ok) => {
        done = ok
      })
      this.deferred = { timer: setTimeout(() => this.commit(), 120), rooms, done, task }
      return task
    }
    this.changed = true
    if (this.writing) return this.writing
    // At most one transaction and one newer snapshot. Same-tick mutations
    // (queue + clear editor, bind a tab) are a single crash-safe operation.
    const task: Promise<void> = Promise.resolve().then(async () => {
      try {
        while (this.changed && pending.get(this.group) === task) {
          this.changed = false
          await this.flush(rooms, task)
        }
        if (this.retry && this.active && pending.get(this.group) === task) this.recovered?.()
        this.retry = undefined
      } catch (error) {
        if (this.active && pending.get(this.group) === task) this.retry = rooms
        throw error
      } finally {
        if (pending.get(this.group) === task) pending.delete(this.group)
        this.writing = undefined
      }
    })
    pending.set(this.group, task)
    this.writing = task
    return task
  }

  private async flush(rooms: ReadonlyMap<string, DraftState>, task: Promise<void>) {
    const used = new Set<string>()
    const add = new Map<string, File>()
    const encode = ({ file, image, missing, marks }: PendingFile): Part => {
      let id = this.ids.get(file)
      if (!id) {
        id = crypto.randomUUID()
        this.ids.set(file, id)
      }
      if (!missing) {
        used.add(id)
        if (!this.saved.has(id)) add.set(id, file)
      }
      return {
        marks,
        missing,
        id,
        name: file.name,
        type: file.type,
        modified: file.lastModified,
        size: file.size,
        image,
      }
    }
    const records: DraftRecord<Part>[] = []
    for (const {
      key,
      text,
      draftGoal,
      pastes,
      quote,
      source,
      refs,
      files,
      delivery,
    } of rooms.values()) {
      if (
        !text &&
        !draftGoal &&
        !pastes?.length &&
        !quote &&
        !refs?.length &&
        !files.length &&
        !delivery.rows.length
      )
        continue
      const rows = delivery.rows.map(({ files, ...r }) => ({ ...r, files: files.map(encode) }))
      records.push({
        key,
        text,
        draftGoal,
        pastes: pastes?.length ? pastes : undefined,
        quote,
        source,
        refs: refs?.length ? refs : undefined,
        files: files.map(encode),
        rows,
      })
    }
    const remove = [...this.saved].filter((id) => !used.has(id))
    const data = records.length ? new TextEncoder().encode(JSON.stringify(records)) : undefined
    if (nativeStore()) {
      const changes = [
        ['', data?.byteLength],
        ...[...add].map(([id, f]) => [id, f.size]),
        ...remove.map((id) => [id, null]),
      ]
      await put(
        'd:' + this.group,
        data ? new Blob([JSON.stringify(changes) + '\n', data, ...add.values()]) : undefined,
      )
    } else {
      const parts = await Promise.all(
        [...add].map(async ([id, f]) => [id, await f.arrayBuffer()] as const),
      )
      if (pending.get(this.group) !== task) return
      await write((s) => {
        if (!data) return clearConversation(s, this.key)
        s.put(data.buffer, this.group)
        for (const [id, bytes] of parts) s.put(bytes, this.group + '.' + id)
        for (const id of remove) s.delete(this.group + '.' + id)
        if (this.legacy)
          for (const suffix of ['', '.files', '.side', '.side.files']) s.delete(this.key + suffix)
      })
    }
    this.legacy = false
    this.saved = used
  }
}

// The library owns the bytes. Edits can keep native pictures in place;
// an independent branch must resolve its own copy before it is sent.
export async function originalInput(
  chat: string,
  entry: import('./chat/turnLog').Entry,
  branch = false,
) {
  const files: PendingFile[] = []
  const saved = entry.attachments ?? []
  for (const a of saved) {
    const image = /^image\//.test(a.type)
    if (image && !branch) continue
    try {
      files.push({ file: await storedAttachment(chat, a.key, a.name, a.type), image })
    } catch {
      files.push({ file: new File([], a.name, { type: a.type }), image, missing: true })
    }
  }
  if (branch)
    for (const picture of entry.images ?? []) {
      if (saved.some((a) => a.key === picture.id)) continue
      const file = await savedImage(chat, picture).catch(() => undefined)
      files.push(
        file ? { file, image: true } : { file: new File([], picture.name), missing: true, image: true },
      )
    }
  const prefix = entry.quote && entry.quote.replace(/^/gm, '> ') + '\n\n'
  const quoted = prefix && entry.text.startsWith(prefix)
  return {
    text: quoted ? entry.text.slice(prefix.length) : entry.text,
    refs: entry.refs ?? [],
    quote: quoted ? entry.quote! : '',
    source: quoted ? entry.source || '' : '',
    files,
  }
}

export async function branchDraft(key: string, chat: string, entry: import('./chat/turnLog').Entry) {
  const input = await originalInput(chat, entry, true)
  if (!input.files.length && !input.refs.length && !input.quote)
    return writeText(restoreDraft(key), input.text)
  if (activeQueues.has(key)) throw Error('目标草稿已打开')
  const queue = new DraftQueue(key)
  try {
    const rows = await queue.load()
    if (rows.some((r) => r.text || r.quote || r.files.length || r.rows.length || r.refs?.length))
      throw Error('目标已有草稿')
    await queue.save(new Map([['', { key: '', ...input, delivery: { rows: [] } }]]))
  } finally {
    queue.release()
  }
}
