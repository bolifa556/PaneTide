import { partsOf, windowsPath } from './devicePath'
import registry from '../src-tauri/src/agent-registry.json'
export { registry }
import type { Connection, ServerRegistration } from './types'
// Display, launch and install metadata share one versioned source with the
// embedded providers. A custom executable is only offered for direct SSH.
type Managed = keyof typeof registry
type Protocol = 'codex' | 'terminal' | 'acp'
export const catalog = Object.keys(registry) as Managed[]
export const addableAgents = {
  ...(Object.fromEntries(catalog.map((key) => [key, registry[key].name])) as Record<Managed, string>),
  custom: '其他 CLI',
}
export const agentNames = addableAgents
export type AgentKind = keyof typeof agentNames
export function supports(kind: AgentKind, feature: 'account' | 'quota' | 'history') {
  const entry = kind !== 'custom' && registry[kind]
  return !!entry && 'capabilities' in entry && entry.capabilities.includes(feature)
}
export function protocol(kind: AgentKind): Protocol {
  return kind === 'custom' ? 'terminal' : (registry[kind].protocol as Protocol)
}
export function agentTitle(kind: AgentKind) {
  return agentNames[kind] ?? 'Agent'
}
export const serverKey = (r: ServerRegistration) =>
  JSON.stringify([r.account, 'ssh', r.host.toLowerCase(), r.port, r.user])
export const serverAddress = (r: ServerRegistration) =>
  (r.host.includes(':') ? '[' + r.host + ']' : r.host) + (r.port === 22 ? '' : ':' + r.port)
export const serverLabel = (r: ServerRegistration) => r.alias || serverAddress(r)

export function programLocation(
  device: string,
  program: { key: string; name: string; server?: ServerRegistration },
) {
  if (!program.key.startsWith('ssh:')) return device
  const r = program.server
  if (r) return serverLabel(r)
  return program.name.split(' · ').slice(1).join(' · ') || '服务器'
}

export const environmentName = (runtime: string | undefined, native?: boolean) =>
  runtime === 'managed' || runtime === 'custom' ? (native ? '服务器' : '启动环境') : ''
export function serverRuntime(c: Connection) {
  if (c.runtimeLauncher) {
    const base = (c.hostHome ?? '') + '/'
    return c.runtimeLauncher.startsWith(base) &&
      /^[^/]+\/bin\/enter$/.test(c.runtimeLauncher.slice(base.length))
      ? 'managed'
      : 'custom'
  }
  return c.target.runtime
}
export function onHost(c: Connection, instance = c.instance) {
  return (
    !!c.runtimeLauncher &&
    !!instance &&
    Object.entries(c.profile.instances ?? {}).some(([k, v]) => v === instance && k.startsWith('host/'))
  )
}
export type Registered = {
  signedOut?: boolean
  published?: import('./types').Publication
  native?: boolean
  environment?: string
  kind: AgentKind
  instance?: string
  path: string
  name: string
}
// Connections are immutable snapshots. Reuse the inventory across the
// sidebar, menus, quota rail and active chats without retaining old profiles.
const registrations = new WeakMap<Connection, Registered[]>()
export function serverPrograms(c: Connection): Registered[] {
  const known = registrations.get(c)
  if (known) return known
  const entries = registeredPrograms(c)
  registrations.set(c, entries)
  return entries
}

function registeredPrograms(c: Connection): Registered[] {
  if (c.station) return []
  const disabled = new Set(c.profile.disabled)
  const entries: Registered[] = []
  if (c.target.codex && (!c.instance || !disabled.has(c.instance))) {
    entries.push({
      kind: c.agent,
      instance: c.instance,
      native: onHost(c),
      path: c.target.codex,
      name: agentTitle(c.agent),
    })
  }
  if (!c.direct)
    for (const [key, instance] of Object.entries(c.profile.instances ?? {})) {
      if (disabled.has(instance) || entries.some((v) => v.instance === instance)) continue
      const i = key.indexOf(':')
      const native = !!c.runtimeLauncher && key.startsWith('host/')
      const kind = key.slice(key.lastIndexOf('/', i) + 1, i).toLowerCase() as AgentKind
      const path = key.slice(i + 1)
      if (!path.startsWith('/') || kind === 'custom' || !Object.hasOwn(agentNames, kind)) continue
      entries.push({ kind, instance, path, native, name: agentTitle(kind) })
    }
  const runtime = serverRuntime(c)
  return entries.map((a) => {
    const published = c.publicAgents?.find(
      (p) => p.path === a.path && p.kind === a.kind && !!p.native === !!a.native,
    )
    const signedOut = !!(
      (a.instance === c.instance && c.signedOut) ||
      c.detectedAgents?.some(
        (p) => p.signedOut && p.kind === a.kind && p.path === a.path && !!p.native === !!a.native,
      )
    )
    return {
      ...a,
      signedOut,
      published,
      environment: environmentName(runtime, a.native),
    }
  })
}
export const serverChoice = (slot: string, program: string) => 'server:' + slot + ':' + program
export const deviceChoice = (id: string, program: string) => 'device:' + id + ':' + program
// Use a location that stays meaningful after an in-place update.
// The menu's tooltip always carries the exact path.
export function shortLocation(path = '') {
  if (windowsPath(path)) path = path.replaceAll('\\', '/').replace(/\.(?:exe|cmd)$/i, '')
  const bundle = path.match(/\/([^/]+\.app)\/Contents\//)?.[1]
  if (bundle) return bundle
  const leaf = path.split('/').at(-1)
  let parent = path.slice(0, path.lastIndexOf('/'))
  const folder = parent.split('/').at(-1)
  if (leaf && (folder === leaf || (folder?.startsWith(leaf + '-') && /-\d+\.\d+\./.test(folder)))) {
    parent = parent.slice(0, parent.lastIndexOf('/'))
    if (/\/\.?panetide\/(?:desktop\/)?agents$/i.test(parent)) return 'PaneTide'
  }
  if (parent.startsWith('/usr/') || parent === '/opt/homebrew/bin') return parent
  return (
    parent
      .replace(/\/(?:\.?bin|MacOS)$/, '')
      .split('/')
      .at(-1) || parent
  )
}
export function distinctPrograms<T extends { name: string; path: string; environment?: string }>(
  items: T[],
): T[] {
  return items.map((item, i) => {
    const peers = items.filter((p) => p !== item && p.name === item.name)
    if (!peers.length) return item
    if (
      item.environment &&
      peers.some((p) => p.path === item.path) &&
      peers.every((p) => p.environment !== item.environment)
    )
      return { ...item, name: item.name + ' · ' + item.environment }
    const label = shortLocation(item.path)
    if (label && peers.every((p) => shortLocation(p.path) !== label))
      return { ...item, name: item.name + ' · ' + label }
    const parts = partsOf(item.path || '')
    for (let j = 2; j <= parts.length; j++) {
      const suffix = parts.slice(-j).join('/')
      if (
        !peers.some(
          (p) =>
            partsOf(p.path || '')
              .slice(-j)
              .join('/') === suffix,
        )
      )
        return { ...item, name: item.name + ' · ' + suffix }
    }
    return { ...item, name: item.name + ' · ' + (i + 1) }
  })
}
