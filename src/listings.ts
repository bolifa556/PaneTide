// Offline navigation only. Retain the logical chat-to-instance mapping, never
// the messages, terminal bytes, provider credentials or live process handles.
import { nativeStore, put, text } from './desktopStore'
import type { Account, Chat, Project } from './types'
import type { draftOrigin } from './drafts'
export type Listing = {
  scope: string
  pending?: string[]
  projects: Project[]
  chats: Chat[]
  origin?: ReturnType<typeof draftOrigin>
}
let handle: Promise<IDBDatabase> | undefined
async function store(write = false) {
  handle ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('panetide-index', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('sources')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => {
      handle = undefined
      reject(req.error)
    }
  })
  return (await handle).transaction('sources', write ? 'readwrite' : 'readonly').objectStore('sources')
}
export async function listing(id: string, scope: string) {
  if (nativeStore()) {
    const v = JSON.parse((await text('i:' + id)) || 'null')
    return v?.scope === scope ? (v as Listing) : undefined
  }
  const req = (await store()).get(id)
  return new Promise<Listing | undefined>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result?.scope === scope ? req.result : undefined)
    req.onerror = () => reject(req.error)
  })
}
export async function persist(
  id: string,
  scope?: string,
  p?: Account,
  origin?: Listing['origin'],
  pending?: string[],
) {
  const db = nativeStore() ? null : await store(true)
  if (p && scope) {
    const chats = p.chats.map(
      ({
        agent,
        thread,
        instance,
        structured,
        id,
        projectId,
        nativeProject,
        imported,
        cwd,
        name,
        created,
        updated,
        pinned,
        archived,
        direct,
        customName,
        linkedWorkspace,
        branch,
        transfer,
      }) => ({
        agent,
        thread,
        instance,
        structured,
        id,
        projectId,
        nativeProject,
        imported,
        cwd,
        name,
        created,
        updated,
        pinned,
        archived,
        direct,
        customName,
        linkedWorkspace,
        branch,
        transfer,
      }),
    )
    const data = { scope, projects: p.projects, chats, origin, pending }
    if (!db) return put('i:' + id, JSON.stringify(data))
    db.put(data, id)
  } else {
    if (!db) return put('i:' + id)
    db.delete(id)
  }
  return new Promise<void>((resolve, reject) => {
    db.transaction.oncomplete = () => resolve()
    db.transaction.onabort = () => reject(db.transaction.error)
  })
}
