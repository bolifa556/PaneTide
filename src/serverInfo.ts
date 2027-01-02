import { useEffect, useMemo, useState } from 'react'
import { inspectOnce } from './RuntimeChecks'
import { invoke } from '@tauri-apps/api/core'
import { serverKey } from './agents'
import { preferences } from './desktopStore'
import type { Model } from './useWorkspace'
import type { Agent, ServerRegistration } from './types'

export type HostSystem = { name: string; arch: string }
export type ServerProxy = { device: string; program: string }
type Snapshot = {
  directory?: string
  system?: HostSystem
  programs: Record<string, { kind: Agent; path: string; version?: string; signedOut?: boolean }>
  checked?: boolean
  location?: string
}

export function sharedHost(m: Model, id: string, program?: string) {
  const r = m.servers.records.get(id)
  if (!r) return
  return m.stations.list.find(
    (d) =>
      d.online &&
      d.agents.some(
        (p) =>
          !p.problem &&
          p.server &&
          serverKey(p.server) === serverKey(r) &&
          (!program || p.key === 'ssh:' + program),
      ),
  )
}

export function serverProxy(m: Model, id: string): ServerProxy | undefined {
  if (m.servers.get(id)) return
  const r = m.servers.records.get(id)
  const peer = sharedHost(m, id)
  if (!peer || !r) return
  const key = peer.agents.find(
    (a) => !a.problem && a.server && serverKey(a.server) === serverKey(r),
  )?.key
  if (key) return { device: peer.id, program: key }
}
export function readServer<T>(
  proxy: ServerProxy,
  op: 'serverInfo' | 'serverPing' | 'serverRuntime' | 'serverUsage',
) {
  return invoke<T>('station_index', { device: proxy.device, input: { op, program: proxy.program } })
}

// Only cache display metadata. The connection, account and instance all have
// to match a current registration before a cached path can be used for display.
function display(raw: Snapshot, r: ServerRegistration): Snapshot {
  const text = (s: unknown, limit = 4096) =>
    typeof s === 'string' && s.length <= limit && !/[\x00-\x1f\x7f]/.test(s) ? s : ''
  const programs: Snapshot['programs'] = {}
  for (const [id, kind] of Object.entries(r.programs)) {
    const row = raw?.programs?.[id]
    if (!row || row.kind !== kind) continue
    programs[id] = {
      kind,
      path: text(row.path),
      version: text(row.version, 160),
      signedOut: row.signedOut === true,
    }
  }
  return {
    programs,
    directory: text(raw?.directory),
    location: text(raw?.location),
    checked: typeof raw?.checked === 'boolean' ? raw.checked : undefined,
    system: raw?.system?.name
      ? { name: text(raw.system.name, 128), arch: text(raw.system.arch, 64) }
      : undefined,
  }
}
export function useServerInfo(m: Model, id: string, detail = false) {
  const r = m.servers.records.get(id)
  const active = m.servers.get(id)?.c
  const proxy = serverProxy(m, id)
  const saved = m.servers.saved.find((x) => x.id === id)
  const key = r ? 'panetide/host/' + serverKey(r) : ''
  const owner = r && !active ? m.servers.inspectionOwner(id, r) : undefined
  const signature = JSON.stringify([key, r?.programs, r?.directory])
  const fromDisk = useMemo(
    () => () => {
      if (!r) return { programs: {} }
      try {
        return display(JSON.parse(preferences.getItem(key) || '{}'), r)
      } catch {
        return { programs: {} }
      }
    },
    [signature],
  )
  const initial = useMemo(fromDisk, [fromDisk])
  const [stored, store] = useState<{ signature: string; info: Snapshot }>()
  useEffect(() => {
    if (!r || !owner || !proxy) return
    let live = true
    const route = JSON.stringify([proxy.device, proxy.program])
    const load = (op: 'serverInfo' | 'serverRuntime') => {
      void inspectOnce(owner, op, signature + route, route, () => readServer<Snapshot>(proxy, op), 60000)
        .then((value) => {
          if (
            !live ||
            !value ||
            (op === 'serverInfo' ? !value.programs : typeof value.checked !== 'boolean')
          )
            return
          // These independent requests may finish in either order. A
          // runtime reply cannot replace the last known program listing.
          const current = fromDisk()
          const info = display(
            op === 'serverRuntime'
              ? { ...current, checked: value.checked, location: value.location }
              : {
                  ...current,
                  programs: value.programs,
                  directory: value.directory ?? current.directory,
                  system: value.system ?? current.system,
                },
            r,
          )
          const json = JSON.stringify(info)
          if (preferences.getItem(key) !== json) preferences.setItem(key, json)
          store({ signature, info })
        })
        .catch(() => {}) // Older peers may supply only their registration.
    }
    load('serverInfo')
    if (detail) load('serverRuntime')
    return () => {
      live = false
    }
  }, [owner, signature, proxy?.device, proxy?.program, detail])
  const snapshot = signature === stored?.signature ? stored.info : initial
  const system = active?.hostSystem ?? snapshot?.system ?? saved?.details?.system
  return { saved, registration: r, system, proxy, snapshot }
}
