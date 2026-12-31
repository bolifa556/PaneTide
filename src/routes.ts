import { invoke } from '@tauri-apps/api/core'
import type { Account } from './types'

// UUIDs in a remote profile never include a separator. Preserve the original
// primary IDs so existing saved layouts still restore without migration.
export const slotOf = (id: string) => (id.includes('_') ? id.slice(0, id.indexOf('_')) : '')
export const raw = (id: string) => id.slice(id.indexOf('_') + 1)
export const local = (slot: string, id: string) => (slot ? slot + '_' + id : id)
export const wireSlot = (slot: string) => (slot === '' ? '00000000-0000-0000-0000-000000000000' : slot)
export const onServer =
  (slot: string): typeof invoke =>
  (cmd, args, options) =>
    invoke(cmd, args, {
      ...options,
      headers: { ...options?.headers, 'x-panetide-server': wireSlot(slot) },
    })
export function scopedProfile(slot: string, p: Account): Account {
  if (!slot) return p
  return {
    ...p,
    projects: p.projects.map((x) => ({ ...x, id: x.device ? x.id : local(slot, x.id) })),
    chats: p.chats.map((x) => ({
      ...x,
      id: local(slot, x.id),
      projectId: x.projectId && local(slot, x.projectId),
    })),
  }
}

// Keep all slots addressable for an already-open pane, but list a server
// conversation once when both a shared and a direct route are present.
export function redundantRoutes(
  sources: {
    slot: string
    scope?: string
    online: boolean
    ids: string[]
    instances?: Map<string, string>
  }[],
) {
  const best = new Map<string, { id: string; rank: number }>()
  const hidden = new Set<string>()
  for (const { slot, scope, online, ids, instances } of sources) {
    if (!scope) continue
    let value
    try {
      value = JSON.parse(scope)
    } catch {
      continue
    }
    if (!Array.isArray(value) || typeof value[1] !== 'string') continue
    const shared = value.length === 2 && value[1].startsWith('ssh:')
    if (!shared && value.length !== 5) continue
    const instance = shared ? value[1].slice(4) : value[1]
    const valid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
    if (!valid.test(instance) && (shared || instance !== 'ssh')) continue
    const rank = (online ? 2 : 0) + (shared ? 0 : 1)
    for (const id of ids) {
      if (slotOf(id) !== slot) continue
      const owner = shared ? instance : instances?.get(id) || instance
      if (!valid.test(owner)) continue
      const key = owner + ':' + raw(id)
      const prev = best.get(key)
      if (prev && prev.rank >= rank) {
        if (id !== prev.id) hidden.add(id)
        continue
      }
      if (prev && prev.id !== id) hidden.add(prev.id)
      best.set(key, { id, rank })
    }
  }
  return hidden
}
