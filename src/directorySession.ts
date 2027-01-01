import { invoke as localInvoke } from '@tauri-apps/api/core'
import { onServer } from './routes'
import type { AgentKind } from './agents'
import type { Target } from './types'

export type Page = {
  exists?: boolean
  files?: string[]
  selected?: string
  home?: string
  drives?: string[]
  path: string
  folders: string[]
  count: number
  writable: boolean
}
export type Request = {
  path: string
  initial?: boolean
  project?: string
  create?: string
  includeFiles?: boolean
  hidden?: boolean
  filter?: string
  offset?: number
}
export type RuntimeLocation = {
  route: string
  launcher?: string
  host?: boolean
  native?: boolean
  runtime?: Target['runtime']
}
// One short-lived reader per dialog. Never reuse entries across logins, hidden
// modes or mutations. Only unfiltered first pages are eligible for caching.
export function directorySession(
  route: string,
  slot = '',
  device?: string,
  program?: string,
  location?: RuntimeLocation,
) {
  const invoke = onServer(slot)
  const picker = crypto.randomUUID()
  const pages = new Map<string, { until: number; result: Promise<Page> }>()
  const read = (request: Request, refresh = false) => {
    if (request.create || request.project) pages.clear()
    const run = () =>
      program
        ? invoke<Page>('browse_program', {
            route,
            kind: program,
            choose: false,
            request,
            launcher: location?.launcher,
            native: location?.native,
          })
        : location
          ? invoke<Page>('installation_folders', { destination: location, request })
          : device
            ? localInvoke<Page>('device_folders', { device, request })
            : invoke<Page>('browse_directory', { route, picker, request })
    if (request.offset || request.filter || request.create || request.project) return run()
    const key = JSON.stringify([
      request.path,
      !!request.initial,
      !!request.hidden,
      !!request.includeFiles,
    ])
    const cached = pages.get(key)
    if (!refresh && cached && cached.until > performance.now()) return cached.result
    const result = run()
    pages.delete(key)
    if (pages.size >= 16) pages.delete(pages.keys().next().value!)
    pages.set(key, { until: performance.now() + 8000, result })
    void result.catch(() => {
      if (pages.get(key)?.result === result) pages.delete(key)
    })
    return result
  }
  return {
    read,
    resolve: (path: string) =>
      invoke<string | string[]>('browse_program', {
        route,
        kind: program,
        launcher: location?.launcher,
        native: location?.native,
        choose: true,
        request: { path },
      }),
    close() {
      pages.clear()
      if (!device && !location && !program) void invoke('close_directory', { picker }).catch(() => {})
    },
  }
}

// The cache belongs to one Add Agent page. Switching execution contexts
// always gets a separate list, even on the same SSH transport.
export function programInventory() {
  const pending = new Map<string, { expires: number; value: Promise<Record<string, string[]>> }>()
  return (slot: string, location: RuntimeLocation, kind: AgentKind) => {
    const { route, launcher, native } = location
    const key = JSON.stringify([slot, route, launcher, !!native])
    let cached = pending.get(key)
    if (!cached || cached.expires <= performance.now()) {
      const value = onServer(slot)<Record<string, string[]>>('browse_program', {
        route,
        kind,
        choose: false,
        request: { path: '~', find: true },
        launcher,
        native,
      })
      cached = { value, expires: performance.now() + 30000 }
      pending.set(key, cached)
      void value.catch(() => {
        if (pending.get(key)?.value === value) pending.delete(key)
      })
    }
    return cached.value.then((results) => results[kind] || [])
  }
}
