import { invoke } from '@tauri-apps/api/core'
const encoder = new TextEncoder()
const decoder = new TextDecoder()
let prefs: Record<string, string> | undefined
let chain = Promise.resolve()
export function nativeStore() {
  return !!prefs
}
export const preferences = {
  getItem(key: string) {
    return prefs ? (prefs[key] ?? null) : localStorage.getItem(key)
  },
  keys() {
    return Object.keys(prefs ?? localStorage)
  },
  removeItem(key: string) {
    if (!prefs) return localStorage.removeItem(key)
    if (!Object.hasOwn(prefs, key)) return
    delete prefs[key]
    void put(keyFor(key)).catch(() => window.dispatchEvent(new Event('panetide:save-failed')))
  },
  // Durable operations must reach the store before remote work is dispatched.
  async commit(key: string, value: string) {
    if (!prefs) return localStorage.setItem(key, value)
    await put(keyFor(key), value)
    prefs[key] = value
  },
  setItem(key: string, value: string) {
    if (!prefs) return localStorage.setItem(key, value)
    if (prefs[key] === value) return
    prefs[key] = value
    void put(keyFor(key), value).catch(() => window.dispatchEvent(new Event('panetide:save-failed')))
  },
}
const keyFor = (key: string) => 'p:' + key
async function read(key: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>('store_read', { key })
}
export function put(key: string, value?: string | ArrayBuffer | Blob) {
  const next = chain.then(async () => {
    const head = encoder.encode(key + '\0')
    if (value instanceof Blob) {
      // Pack the IPC envelope directly from immutable files in one pass.
      const raw = await new Blob([head, value]).arrayBuffer()
      await invoke('store_write', new Uint8Array(raw))
      return
    }
    const bytes =
      typeof value === 'string'
        ? encoder.encode(value)
        : value
          ? new Uint8Array(value)
          : new Uint8Array(0)
    const data = new Uint8Array(head.length + bytes.length)
    data.set(head)
    data.set(bytes, head.length)
    await invoke('store_write', data)
  })
  chain = next.catch(() => {})
  return next
}
export const drainStore = () => chain
export async function get(key: string) {
  await chain
  return read(key)
}
export async function text(key: string) {
  return decoder.decode(await get(key))
}

type Part = { bytes: ArrayBuffer; [key: string]: unknown }
export function pack(items: Part[]) {
  const meta = items.map(({ bytes, ...fields }) => ({ ...fields, length: bytes.byteLength }))
  return new Blob([JSON.stringify(meta) + '\n', ...items.map((i) => i.bytes)]).arrayBuffer()
}
export function unpack(buffer: ArrayBuffer): Part[] {
  if (!buffer.byteLength) return []
  const header = new Uint8Array(buffer).indexOf(10)
  if (header < 0) throw Error('附件数据不完整')
  const meta = JSON.parse(decoder.decode(buffer.slice(0, header)))
  let pos = header + 1
  return meta.map(({ length, ...fields }: { length: number }) => {
    const start = pos
    pos += length
    if (!Number.isSafeInteger(length) || length < 0 || pos > buffer.byteLength)
      throw Error('附件数据不完整')
    return { ...fields, bytes: buffer.slice(start, pos) }
  })
}
async function migrate(dbName: string, table: string, prefix: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    if (!db.objectStoreNames.contains(table)) return
    const fetch = <T>(f: (s: IDBObjectStore) => IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(table, 'readwrite')
        const request = f(tx.objectStore(table))
        tx.oncomplete = () => resolve(request.result)
        tx.onabort = () => reject(tx.error)
      })
    for (const k of await fetch((s) => s.getAllKeys())) {
      if (typeof k !== 'string') continue
      const v = await fetch((s) => s.get(k))
      if (v === undefined) continue
      const encoded =
        prefix === 'w:'
          ? await pack([v])
          : prefix === 'i:'
            ? JSON.stringify(v)
            : typeof v === 'string'
              ? v
              : await pack(v)
      const bytes = typeof encoded === 'string' ? encoder.encode(encoded) : new Uint8Array(encoded)
      const key = prefix + k
      await put(key, encoded)
      const check = new Uint8Array(await read(key))
      if (check.length !== bytes.length || !check.every((b, i) => bytes[i] === b))
        throw Error('旧数据校验失败')
      await fetch((s) => s.delete(k))
    }
  } finally {
    db.close()
  }
}
export async function prepareStore(primary?: boolean) {
  if (!(window as any).__TAURI_INTERNALS__?.metadata) return
  const data: Record<string, string> = JSON.parse(decoder.decode(await read('')))
  if (
    !data['panetide.migrated'] &&
    (primary ?? (await invoke<{ primary?: boolean }>('local_status')).primary) !== false
  ) {
    for (const k of Object.keys(localStorage).filter((k) => /^panetide[./]/.test(k))) {
      const value = localStorage.getItem(k)!
      await put(keyFor(k), value)
      if ((await text(keyFor(k))) !== value) throw Error('旧配置校验失败')
      data[k] = value
      localStorage.removeItem(k)
    }
    for (const [name, table, prefix] of [
      ['drafts', 'pending', 'd:'],
      ['images', 'walls', 'w:'],
      ['index', 'sources', 'i:'],
    ]) {
      await migrate('panetide-' + name, table, prefix)
    }
    await put('p:panetide.migrated', '1')
  }
  prefs = data
}
