import { useSshHealth } from './connectionHealth'
import { preferences } from './desktopStore'
import { listing, persist, type Listing } from './listings'
import { removeHistory } from './chat/library'
import { forgetChatView, forgetServerViews } from './chat/viewState'
import { discardDraft, clearServerDrafts, draftKey, draftOrigin, matchesOrigin } from './drafts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { loginApi, syncThreads, update } from './api'
import { deviceConnection, stationLabel, type Snapshot, type Machine, type Program } from './useStations'
import { directApi } from './direct'
import { ModelCatalog } from './catalog'
import { redundantRoutes, raw, scopedProfile, slotOf, wireSlot, onServer, local } from './routes'
import type { Connection, Account, Bootstrap, Chat, Agent, ServerRegistration, Project } from './types'

type Saved = {
  id: string
  name: string
  auto: boolean
  nativePicker?: boolean
  direct?: boolean
  paused?: boolean
  station?: boolean
  binding?: Connection['station']
  scope?: string
  address?: string
  user?: string
  directory?: string
  details?: {
    system?: Connection['hostSystem']
    agents: import('./types').Candidate[]
    checked?: boolean
    location?: string
  }
}
type Live = { id: string; c: Connection; catalog: ModelCatalog }
function online(id: string, c: Connection): Live {
  return { id, c: { ...c, profile: scopedProfile(id, c.profile) }, catalog: new ModelCatalog(c.catalog) }
}
import { forgetAgentInfo, quotaId, quotaMeters, quotas } from './agentInfo'
import { agentTitle, protocol, serverPrograms, serverChoice, serverKey, serverLabel } from './agents'
export function agentName(c: Connection) {
  return c.agent === 'custom' ? 'CLI' : agentTitle(c.agent)
}
function read(key: string): Saved[] {
  try {
    const a = JSON.parse(preferences.getItem(key) || '[]')
    if (Array.isArray(a))
      return a.filter(
        (s) => s && typeof s.name === 'string' && (s.id === '' || /^[a-f0-9-]{36}$/.test(s.id)),
      )
  } catch {
    /* No saved secondary servers */
  }
  return []
}

export async function removalConfirmed(slot: Live, id: string, native: boolean) {
  const binding = slot.c.station
  const result = binding
    ? await invoke<unknown>('station_index', {
        device: binding.device,
        input: { op: 'removedChats', program: binding.program, ids: [id], nativeOnly: native },
      })
    : await onServer(slot.id)<unknown>('removed_chats', { ids: [id], nativeOnly: native })
  const values = native ? (result as { purged?: string[] })?.purged : result
  return Array.isArray(values) && values.includes(id)
}
export async function stationChange(
  binding: NonNullable<Connection['station']>,
  chat: Chat,
  remove = false,
  native = false,
  check = false,
) {
  const { device, program } = binding
  await invoke('station_index', {
    device,
    input: {
      program,
      id: raw(chat.id),
      branch: chat.branch,
      ...(program.startsWith('ssh:') && chat.projectId ? { projectId: raw(chat.projectId) } : {}),
      transfer: chat.transfer,
      op: check ? 'checkRemove' : remove ? 'remove' : 'save',
      ...(remove ? { native } : {}),
      name: chat.name,
      customName: !!chat.customName,
      pinned: !!chat.pinned,
      archived: !!chat.archived,
    },
  })
}
async function stationHistory(c: Connection, poll = true) {
  const { device, program } = c.station!
  const rows: Chat[] = []
  const meta =
    c.agent === 'codex' && !program.startsWith('ssh:')
      ? await invoke<Account['projects'] | { enabled: boolean; projects: Account['projects'] }>(
          'station_index',
          {
            device,
            input: { program, op: 'projects', details: true, poll },
          },
        )
      : []
  const nativeSync = !Array.isArray(meta) && !!meta?.enabled
  const projects = Array.isArray(meta) ? meta : meta?.projects
  const nativeProjects: Project[] = Array.isArray(projects)
    ? projects.map((p) => ({ ...p, nativeId: nativeSync ? p.id : undefined, id: 'local-' + p.id }))
    : []
  if (c.registration) {
    for (let offset = 0; offset < 100000; offset += 64) {
      const page = await invoke<Project[]>('station_index', {
        device,
        input: { program, op: 'projects', offset },
      })
      if (!Array.isArray(page) || page.length > 64) throw Error('服务器项目列表无效')
      for (const project of page) {
        if (
          !/^[a-f0-9-]{36}$/.test(project.id) ||
          typeof project.name !== 'string' ||
          typeof project.path !== 'string'
        )
          throw Error('服务器项目无效')
        nativeProjects.push({ ...project, remoteServer: serverKey(c.registration) })
      }
      if (page.length < 64) break
    }
  }
  let after = ''
  for (;;) {
    const page = await invoke<Chat[] | { items: Chat[]; more: boolean }>('station_index', {
      device,
      input: { program, op: 'list', after, pages: true },
    })
    const items = Array.isArray(page) ? page : page?.items
    const more = Array.isArray(page) ? page.length === 200 : page?.more === true
    if (!Array.isArray(items) || items.length > 200 || (more && !items.length))
      throw Error('设备索引异常')
    for (const h of items) {
      if (
        !/^[a-f0-9-]{36}$/.test(h.id) ||
        h.id <= after ||
        typeof h.name !== 'string' ||
        h.name.length > 512 ||
        rows.length >= 100000
      )
        throw Error('设备索引无效')
      after = h.id
      rows.push({
        id: h.id,
        branch: h.branch ?? undefined,
        transfer: h.transfer ?? undefined,
        structured: program.startsWith('ssh:')
          ? h.structured === true
          : protocol(c.agent) !== 'terminal',
        name: h.name,
        customName: h.customName,
        created: h.created,
        updated: h.updated,
        archived: h.archived,
        pinned: h.pinned,
        agent: c.agent,
        projectId: c.registration ? (h.projectId ?? null) : null,
        direct: true,
        nativeProject: h.sourceProject,
        imported: h.imported,
        cwd: h.cwd || c.profile.defaultWorkspace,
      })
    }
    if (!more) return { chats: rows, projects: nativeProjects, nativeSync }
  }
}
export type DesktopInfo = Pick<Bootstrap, 'deviceName' | 'deviceId' | 'last'> & { platform: string }
export function initDesktop(info: DesktopInfo) {
  const key = 'panetide.desktop.v1'
  const target = info.last?.target
  if (!preferences.getItem(key + '.servers') && target && info.last) {
    const old = preferences.keys().find((k) => {
      const a = k.split('/')
      return (
        a.length === 7 &&
        a[0] === 'panetide' &&
        a[2] === String(target.port) &&
        a[1] === encodeURIComponent(target.alias || target.host) &&
        a[4] === encodeURIComponent(info.last!.account) &&
        a[5] === info.deviceId &&
        a[6] === (info.last!.agent || 'codex')
      )
    })
    if (old && !preferences.getItem(key)) preferences.setItem(key, preferences.getItem(old)!)
    preferences.setItem(
      key + '.servers',
      JSON.stringify([
        {
          id: '',
          name: (old && preferences.getItem(old + '.servers.alias')) || target.alias || target.host,
          auto: true,
        },
        ...(old ? read(old + '.servers') : []),
      ]),
    )
  }
  const local: Connection = {
    target: { alias: '', host: '', port: 22, user: '', launcher: '', root: '', codex: '', identity: '' },
    device: {
      id: info.deviceId,
      route: '',
      platform: info.platform,
      name: info.deviceName,
      lastSeen: 0,
      workspace: '',
    },
    agent: 'codex',
    workspace: '',
    hostHome: '',
    runtimeHome: '',
    personalWorkspace: '',
    codexVersion: '',
    profile: {
      account: '',
      projects: [],
      chats: [],
      instructions: '',
      devices: [],
      version: 0,
      defaultWorkspace: '',
    },
  }
  return { key, local }
}
const close = (id: string, forget: boolean, remove = false) =>
  invoke<void>('close_server', { id: wireSlot(id), forget, remove })
function offlineDetails(c: Connection, prior?: Saved) {
  if (c.station) return
  const same = prior?.scope === connectionLabel(c).scope
  const old = same ? prior?.details : undefined
  const agents = serverPrograms(c).map((a) => {
    const match = (o: import('./types').Candidate) =>
      o.path === a.path && o.kind === a.kind && !!o.native === !!a.native
    const cached = old?.agents.find(match)
    const latest = c.detectedAgents?.find(match)
    return {
      path: a.path,
      kind: a.kind,
      name: a.name,
      environment: a.environment,
      native: a.native,
      published: a.published,
      problem: '',
      signedOut: latest?.signedOut ?? (a.instance === c.instance ? c.signedOut : cached?.signedOut),
      accountLabel:
        latest?.signedOut || (a.instance === c.instance && c.signedOut)
          ? undefined
          : cached?.accountLabel,
      version:
        (a.instance === c.instance && c.codexVersion.match(/\d+\.\d+\.\d+[^ ]*/)?.[0]) ||
        latest?.version ||
        cached?.version ||
        '',
    }
  })
  return {
    ...old,
    system: c.hostSystem ?? old?.system,
    agents,
  }
}
function connectionLabel(c: Connection) {
  return {
    scope: c.station
      ? JSON.stringify([c.station.device, c.station.program])
      : c.direct
        ? undefined
        : JSON.stringify([
            c.profile.account,
            'ssh',
            (c.target.host || c.target.alias).toLowerCase(),
            c.target.port,
            c.workspace,
          ]),
  }
}
export function useServers(machine: Connection, layout: string, snapshot?: Snapshot, hidden = false) {
  // Created under the signed-in account's data directory. Unlike the
  // foreground chat's remote profile, this stays stable across selections.
  const quotaOwner = machine.device.id
  // Keep inspection ownership stable through replacement SSH channels.
  // An account, runtime, slot or login change cannot reuse another result.
  const [inspections] = useState(() => new Map<string, { key: string; owner: object }>())
  const inspectionOwner = (slot: string, c: Connection | ServerRegistration) => {
    const key =
      'programs' in c && 'host' in c
        ? serverKey(c)
        : JSON.stringify([
            c.profile.account,
            c.target.host || c.target.alias,
            c.target.port,
            c.workspace,
            c.runtimeLauncher,
            c.runtimeHome,
            c.direct,
          ])
    const cached = inspections.get(slot)
    if (cached?.key === key) return cached.owner
    const owner = {}
    inspections.set(slot, { key, owner })
    return owner
  }
  const paused = useRef(hidden)
  paused.current = hidden
  const key = layout + '.servers'
  const [entries, save] = useState(() => read(key))
  const [offline, cache] = useState<Record<string, Listing>>({})
  const [connections, setList] = useState<Live[]>([])
  const list = useMemo(() => {
    if (!snapshot || !connections.some((x) => x.c.station)) return connections
    const devices = [snapshot.local, ...snapshot.peers]
    const updated = connections.map((x) => {
      const c = x.c
      if (!c.station) return x
      const d = devices.find((d) => d.id === c.station?.device)
      if (!d || c.registration || d.name === c.device.name) return x
      const agent = d.agents.find((a) => a.key === c.station?.program)
      const host = agent ? stationLabel(d, agent) : d.name
      return {
        ...x,
        c: {
          ...c,
          workspace: d.name,
          target: { ...c.target, host },
          device: { ...c.device, name: d.name, workspace: d.name },
        },
      }
    })
    return updated.some((x, i) => x !== connections[i]) ? updated : connections
  }, [connections, snapshot])
  const directory = useMemo(() => {
    const byProgram = new Map<string, ServerRegistration>()
    const byScope = new Map<string, ServerRegistration>()
    for (const r of snapshot?.servers ?? []) {
      byScope.set(serverKey(r), r)
      for (const id of Object.keys(r.programs)) byProgram.set('ssh:' + id, r)
    }
    const owners = new Map<string, string>()
    for (const e of entries)
      if (!e.station && e.scope && (!owners.has(e.scope) || list.some((s) => s.id === e.id)))
        owners.set(e.scope, e.id)
    const records = new Map<string, ServerRegistration>()
    for (const [scope, r] of byScope) records.set(owners.get(scope) ?? 'server:' + scope, r)
    const locations = new Map<string, string>()
    const saved = entries.map((e) => {
      const p = e.binding?.program
      const r = p ? byProgram.get(p) : byScope.get(e.scope || '')
      if (r) {
        const scope = serverKey(r)
        locations.set(e.id, owners.get(scope) ?? 'server:' + scope)
        return { ...e, name: serverLabel(r), user: r.user, directory: r.directory }
      }
      if (!e.station) {
        locations.set(e.id, e.scope ? (owners.get(e.scope) ?? e.id) : e.id)
        return e
      }
      const host = list.find((x) => x.id === e.id)?.c.target.host || e.name
      if (p?.startsWith('ssh:')) {
        // Older peers only advertise a display label. Never infer SSH credentials from it.
        const label = host.split(' · ').at(-1) || '服务器'
        locations.set(e.id, 'legacy:' + label)
        return { ...e, name: label }
      }
      return { ...e, name: host }
    })
    return { records, locations, saved, byProgram }
  }, [entries, list, snapshot?.servers])
  const { records, locations, saved } = directory
  const [detail, inspect] = useState<string | null>(null)
  const [last, remember] = useState(() => preferences.getItem(layout + '.last'))
  const choose = (id: string) => {
    remember(id)
    preferences.setItem(layout + '.last', id)
  }

  const [loading, load] = useState(() => saved.filter((s) => s.auto && !s.paused).map((s) => s.id))
  const [errors, error] = useState<Record<string, string>>({})
  const [editor, edit] = useState<{ id: string; boot: Bootstrap } | null>(null)

  const recorded = useRef(new Map<string, Account>())
  const saving = useRef(new Map<string, Promise<void>>())
  useEffect(() => {
    let cancelled = false
    for (const e of entries) {
      if (!e.scope || connections.some((s) => s.id === e.id) || offline[e.id]?.scope === e.scope)
        continue
      void listing(e.id, e.scope)
        .then((data) => {
          if (data && !cancelled) cache((old) => ({ ...old, [e.id]: data }))
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
    }
  }, [entries, connections])
  useEffect(() => {
    for (const { id, c } of connections) {
      const e = entries.find((s) => s.id === id)
      if (!e?.scope || recorded.current.get(id) === c.profile) continue
      recorded.current.set(id, c.profile)
      const scope = e.scope
      const write = (saving.current.get(id) ?? Promise.resolve())
        .then(async () => {
          const old = await listing(id, scope)
          const current = new Set(c.profile.chats.map((h) => h.id))
          const missing = [
            ...new Set([
              ...(old?.pending ?? []),
              ...(old?.chats ?? []).filter((h) => h.structured).map((h) => h.id),
            ]),
          ].filter((key) => !current.has(key))
          if (!recorded.current.has(id)) return
          // Keep just IDs during a failed check. An empty or filtered index
          // alone must never authorize removal of a local copy.
          const origin = draftOrigin(c)
          await persist(id, scope, c.profile, origin, missing.length ? missing : undefined)
          if (!missing.length) return
          const pending: string[] = []
          for (let i = 0; i < missing.length; i += 128) {
            const batch = missing.slice(i, i + 128)
            const ids = batch.map(raw)
            const result = c.station
              ? await invoke<string[]>('station_index', {
                  device: c.station.device,
                  input: { op: 'removedChats', program: c.station.program, ids },
                })
              : await onServer(id)<string[]>('removed_chats', { ids })
            if (!Array.isArray(result)) throw Error('无法核对删除状态')
            const confirmed = new Set(result)
            for (const key of batch) {
              if (!confirmed.has(raw(key))) {
                pending.push(key)
                continue
              }
              if (!recorded.current.has(id)) return
              await removeHistory(key)
              await discardDraft(draftKey(origin, key))
              forgetChatView(key)
            }
          }
          if (recorded.current.get(id) === c.profile)
            await persist(id, scope, c.profile, origin, pending.length ? pending : undefined)
        })
        .catch(() => {
          if (recorded.current.get(id) === c.profile) recorded.current.delete(id)
        })
      saving.current.set(id, write)
      void write.then(() => {
        if (saving.current.get(id) === write) saving.current.delete(id)
      })
    }
  }, [entries, connections])
  const live = useRef(list)
  live.current = list
  useEffect(() => {
    preferences.setItem(key, JSON.stringify(entries.filter((s) => !s.direct || s.station)))
  }, [entries, key])
  const name = (id: string) =>
    saved.find((s) => s.id === id)?.name || (records.has(id) ? serverLabel(records.get(id)!) : '服务器')
  function rename(id: string, label: string) {
    if (!label) return
    const row = records.get(id)
    if (row)
      void invoke('station_edit', {
        change: { type: 'serverAlias', id: 'server:' + serverKey(row), alias: label },
      }).catch((e) => error((old) => ({ ...old, [id]: String(e) })))
    save((old) => old.map((s) => (s.id === id ? { ...s, name: label } : s)))
  }
  function autoConnect(id: string, auto: boolean) {
    save((old) => old.map((s) => (s.id === id ? { ...s, auto } : s)))
  }
  const renameDevice = async (value: string) => {
    const results = await Promise.allSettled(
      live.current
        .filter((x) => !x.c.direct)
        .map(async (x) => {
          const p = await update({ type: 'renameDevice', id: x.c.device.id, name: value }, x.id)
          receive(p, x.id, x.catalog)
        }),
    )
    return results.every((r) => r.status === 'fulfilled')
  }
  function refreshAgentList(id: string, connection: Connection) {
    const current = live.current.find((s) => s.id === id)?.c
    if (
      !current ||
      current.device.route !== connection.device.route ||
      current.profile.version > connection.profile.version
    )
      return
    save((rows) =>
      rows.map((r) =>
        r.id === id
          ? { ...r, ...connectionLabel(connection), details: offlineDetails(connection, r) }
          : r,
      ),
    )
    setList((items) =>
      items.map((s) =>
        s.id === id && s.c.device.route === connection.device.route
          ? {
              ...s,
              c: { ...connection, profile: scopedProfile(id, connection.profile) },
              catalog:
                s.c.instance === connection.instance ? s.catalog : new ModelCatalog(connection.catalog),
            }
          : s,
      ),
    )
  }
  function connected(id: string, { quotaSnapshot, ...c }: Connection) {
    if (quotaSnapshot && !c.station && !c.direct) {
      for (const p of serverPrograms(c)) {
        if (!p.instance || p.signedOut || c.unavailable?.includes(p.instance)) continue
        const value = quotaSnapshot[p.instance]
        if (!value || !quotaMeters(value).length) continue
        const choice = serverChoice(id, p.instance)
        quotas.prime(quotaId(quotaOwner, choice, p.path), choice, value)
      }
    }
    cache((old) => {
      if (!old[id]) return old
      const next = { ...old }
      delete next[id]
      return next
    })
    const next = online(id, c)
    // Older personal connections used their display name in draft keys.
    // Hold that original pair across renames without copying any files.
    const prior = entries.find((s) => s.id === id)
    if (c.station && prior?.station && prior.address?.endsWith(':0') && prior.user)
      next.c.draftOrigin = [prior.address.slice(0, -2), prior.user]
    setList((items) => [...items.filter((s) => s.id !== id), next])
    syncError((old) => (old[id] ? { ...old, [id]: '' } : old))
    save((items) => {
      const entry = {
        id,
        name: items.find((s) => s.id === id)?.name || c.target.alias || c.target.host,
        auto: !c.direct && (items.find((x) => x.id === id)?.auto ?? true),
        paused: false,
        nativePicker: prior?.nativePicker,
        direct: c.direct,
        station: !!c.station,
        binding: c.station,
        ...connectionLabel(c),
        details: offlineDetails(c, prior),
        address: c.station
          ? prior?.address
          : (c.target.host || c.target.alias) + (c.target.port === 22 ? '' : ':' + c.target.port),
        user: c.station ? prior?.user : c.workspace,
        directory: c.profile.defaultWorkspace,
      }
      return items.some((x) => x.id === id)
        ? items.map((x) => (x.id === id ? entry : x))
        : [...items, entry]
    })
    error((e) => ({ ...e, [id]: c.loginWarning || '' }))
    return next
  }
  const currentEditor = useRef(editor)
  currentEditor.current = editor
  const inFlight = useRef(new Set<string>())
  const retries = useRef(new Map<string, { timer: number; delay: number }>())
  function stopRetry(id: string) {
    clearTimeout(retries.current.get(id)?.timer)
    retries.current.delete(id)
  }
  const currentConnect = useRef(connect)
  currentConnect.current = connect
  useEffect(
    () => () => {
      for (const id of retries.current.keys()) stopRetry(id)
    },
    [],
  )
  useSshHealth({
    connections,
    hidden,
    last,
    busy: inFlight.current,
    lost: (id, route) => {
      const current = live.current.find((x) => x.id === id && x.c.device.route === route)
      if (current) void connect(id, true, undefined, current.catalog)
    },
    resume: () => {
      const queue = Array.from(retries.current.entries()).sort(
        ([a], [b]) => Number(b === last) - Number(a === last),
      )
      queue.forEach(([id, r], i) => {
        clearTimeout(r.timer)
        r.timer = window.setTimeout(
          () => {
            if (!paused.current && !document.hidden && retries.current.get(id) === r)
              void currentConnect.current(id, true)
          },
          Math.floor(i / 3) * 350,
        )
      })
    },
  })
  const wasHidden = useRef(hidden)
  useEffect(() => {
    if (wasHidden.current && !hidden) window.dispatchEvent(new Event('panetide:resume-connections'))
    wasHidden.current = hidden
  }, [hidden])
  async function connect(
    id: string = saved.length || preferences.getItem(key + '.used') ? crypto.randomUUID() : '',
    auto = false,
    verified?: Connection['target'],
    restoring?: ModelCatalog,
    seed?: ServerRegistration,
  ) {
    if (inFlight.current.has(id) || live.current.some((x) => x.id === id && x.catalog !== restoring))
      return
    inFlight.current.add(id)
    if (!auto) stopRetry(id)
    load((items) => [...new Set([...items, id])])
    try {
      const source = saved.find((s) => s.id === id)
      if (source?.binding && source.scope) {
        const binding = source.binding
        const d =
          snapshot &&
          [snapshot.local, ...snapshot.peers.filter((p) => p.online)].find(
            (d) => d.id === binding.device,
          )
        const a = d?.agents.find((p) => p.key === binding.program && !p.problem)
        if (!d || !a) throw Error('设备离线或 Agent 不可用')
        await openStation(d, a, source.directory || d.name, id)
        return
      }
      if (restoring) await close(id, false)
      await invoke('reserve_server', { id: wireSlot(id) })
      const boot = await loginApi(id).bootstrap(auto)
      // Display-only metadata cannot select a local key, alias, launcher or password.
      if (seed && !boot.last && !boot.connection)
        boot.last = {
          account: seed.account,
          target: {
            host: seed.host,
            port: seed.port,
            user: seed.user,
            alias: '',
            identity: '',
            root: '',
            launcher: '',
            codex: '',
          },
        }
      // Older installations saved the selected program before inventory caching existed.
      const last = boot.last
      if (
        !boot.connection &&
        source &&
        !source.details?.agents.length &&
        last?.account === machine.profile.account &&
        last.agent &&
        last.target.codex.startsWith('/') &&
        source.address ===
          (last.target.host || last.target.alias) +
            (last.target.port === 22 ? '' : ':' + last.target.port) &&
        (!last.target.user || source.user === last.target.user)
      ) {
        const agent = {
          kind: last.agent,
          name: agentTitle(last.agent),
          path: last.target.codex,
          native: last.native,
          version: '',
          problem: '',
        }
        save((rows) =>
          rows.map((row) =>
            row.id === id && !row.details?.agents.length
              ? { ...row, details: { ...row.details, agents: [agent] } }
              : row,
          ),
        )
      }
      if (boot.connection) {
        stopRetry(id)
        connected(id, boot.connection)
      } else if (auto || boot.restoreError === '验证已取消或超时')
        throw Error(boot.restoreError || '需要重新登录')
      else {
        if (!boot.last) {
          const available = boot.hosts.filter(
            (h) => !live.current.some((s) => h.alias === s.c.target.alias),
          )
          boot.hosts = [...available, ...boot.hosts.filter((x) => !available.includes(x))]
        }
        edit({ id, boot: verified ? { ...boot, verified } : boot })
      }
    } catch (e) {
      if (restoring) {
        const held = live.current.find((s) => s.catalog === restoring)
        const scope = read(key).find((s) => s.id === id)?.scope
        if (scope && held)
          cache((old) => ({
            ...old,
            [id]: {
              scope,
              projects: held.c.profile.projects,
              chats: held.c.profile.chats,
              origin: draftOrigin(held.c),
            },
          }))
        setList((items) => items.filter((item) => item.catalog !== restoring))
      }
      error((old) => ({ ...old, [id]: String(e).replace(/^Error: /, '') }))
      if (!saved.some((e) => e.id === id && e.station)) await close(id, false).catch(() => {})
      if (!auto) throw e
      // Only retry transport failures. Credentials and host verification need user action.
      if (
        /timed out|timeout|connection refused|unreachable|resolve hostname|no route|重置连接|连接超时|SSH 超时|网络不可用|无法解析服务器地址/i.test(
          String(e),
        )
      ) {
        const delay = Math.min(300000, (retries.current.get(id)?.delay ?? 1500) * 2)
        stopRetry(id)
        const timer = window.setTimeout(
          () => {
            if (!paused.current && !document.hidden && retries.current.get(id)?.timer === timer)
              void currentConnect.current(id, true)
          },
          delay * (1 + Math.random() * 0.12),
        )
        retries.current.set(id, { delay, timer })
      } else stopRetry(id)
    } finally {
      inFlight.current.delete(id)
      load((items) => items.filter((x) => x !== id))
    }
  }
  useEffect(() => {
    const queue = saved
      .filter((x) => x.auto && !x.paused)
      .sort((a, b) => Number(b.id === last) - Number(a.id === last))
    let disposed = false
    const restore = async () => {
      while (!disposed && queue.length && !paused.current && !document.hidden) {
        const entry = queue.shift()
        if (entry) await currentConnect.current(entry.id, true)
      }
    }
    let workers = 0
    const start = () => {
      if (paused.current || document.hidden) return
      while (workers < 3 && queue.length) {
        workers++
        void restore().finally(() => workers--)
      }
    }
    start()
    document.addEventListener('visibilitychange', start)
    window.addEventListener('panetide:resume-connections', start)
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', start)
      window.removeEventListener('panetide:resume-connections', start)
    }
  }, [])
  const restoredDevices = useRef(new Set<string>())
  useEffect(() => {
    if (!snapshot || hidden) return
    for (const entry of saved) {
      const b = entry.binding
      if (!b || entry.paused || restoredDevices.current.has(entry.id) || !offline[entry.id]) continue
      const d = [snapshot.local, ...snapshot.peers.filter((p) => p.online)].find(
        (d) => d.id === b.device,
      )
      if (!d?.agents.some((a) => a.key === b.program && !a.problem)) continue
      restoredDevices.current.add(entry.id)
      void connect(entry.id, true)
    }
  }, [snapshot, offline, hidden])
  async function disconnect(id: string, remove = false, logout = false) {
    if (inFlight.current.has(id)) return
    stopRetry(id)
    remove = remove || !!live.current.find((x) => x.id === id)?.c.direct
    await close(id, remove || logout, remove)
    const current = live.current.find((s) => s.id === id)?.c
    const lastProfile = current?.profile
    const forgotten = remove && !current?.station && !current?.direct ? records.get(id) : undefined
    if ((remove || logout) && current)
      for (const p of serverPrograms(current))
        if (p.instance) forgetAgentInfo(serverChoice(id, p.instance))
    const prior = saved.find((s) => s.id === id)
    if (remove || logout) {
      inspections.delete(id)
      const registration = records.get(id) ?? current?.registration
      if (registration) preferences.removeItem('panetide/host/' + serverKey(registration))
      recorded.current.delete(id)
      cache((old) => {
        const next = { ...old }
        delete next[id]
        return next
      })
      await persist(id).catch(() => {})
    } else if (lastProfile && prior?.scope) {
      const scope = prior.scope
      cache((old) => ({
        ...old,
        [id]: {
          scope,
          projects: lastProfile.projects,
          chats: lastProfile.chats,
          origin: draftOrigin(current),
        },
      }))
    }
    if (remove || logout) {
      forgetServerViews(id)
      await clearServerDrafts(id).catch(() => error((old) => ({ ...old, [id]: '本机草稿清理失败' })))
    }
    if (remove && !id) preferences.setItem(key + '.used', '1')
    setList((items) => items.filter((x) => x.id !== id))

    save((items) =>
      remove
        ? items.filter((x) => x.id !== id)
        : items.map((s) =>
            s.id === id
              ? {
                  ...s,
                  paused: true,
                  scope: logout ? undefined : s.scope,
                  details: logout ? undefined : s.details,
                }
              : s,
          ),
    )
    error((e) => ({ ...e, [id]: '' }))
    inspect(null)
    if (forgotten)
      await invoke('station_edit', {
        change: { type: 'reference', id: 'server:' + serverKey(forgotten), data: null },
      })
  }
  const receive = useCallback((a: Account, id: string, expected?: ModelCatalog) => {
    setList((items) =>
      items.map((s) =>
        s.id !== id || (expected && s.catalog !== expected) || s.c.profile.version >= a.version
          ? s
          : {
              ...s,
              c: {
                ...s.c,
                device: a.devices.find((d) => d.id === s.c.device.id) ?? s.c.device,
                profile: scopedProfile(id, a),
              },
            },
      ),
    )
  }, [])
  const [syncErrors, syncError] = useState<Record<string, string>>({})
  const pending = useRef(new Set<ModelCatalog>())
  const sync = useCallback(
    async (target?: string, manual = false) => {
      await Promise.all(
        live.current.map(async (s) => {
          if (
            s.c.station &&
            (manual || s.c.agent === 'codex') &&
            !pending.current.has(s.catalog) &&
            (target === undefined || target === s.id)
          ) {
            pending.current.add(s.catalog)
            try {
              if (s.c.agent === 'codex' && s.c.station.device === machine.device.id) {
                const status = await invoke<{ enabled: boolean; changed?: boolean }>('station_index', {
                  device: s.c.station.device,
                  input: { program: s.c.station.program, op: 'sync', mode: manual ? 'refresh' : 'poll' },
                })
                if (
                  !manual &&
                  (!status?.enabled || (status.changed === false && s.c.profile.nativeSync))
                ) {
                  return
                }
              }
              const history = await stationHistory(s.c, s.c.station.device !== machine.device.id)
              setList((items) =>
                items.map((item) =>
                  item.catalog === s.catalog && item.c.profile === s.c.profile
                    ? {
                        ...item,
                        c: {
                          ...item.c,
                          profile: scopedProfile(s.id, { ...item.c.profile, ...history }),
                        },
                      }
                    : item,
                ),
              )
            } finally {
              pending.current.delete(s.catalog)
            }
            return
          }
          if (s.c.direct || pending.current.has(s.catalog) || (target !== undefined && s.id !== target))
            return
          pending.current.add(s.catalog)
          try {
            const revision = s.catalog.snapshot().revision
            const result = await syncThreads(revision, s.id, manual, s.c.profile.version)
            if (result.connection) refreshAgentList(s.id, result.connection)
            else {
              if (result.profile && result.profile.version > s.c.profile.version)
                receive(result.profile, s.id, s.catalog)
              s.catalog.sync(revision, result.catalog)
            }
            syncError((old) => (old[s.id] ? { ...old, [s.id]: '' } : old))
          } catch (e) {
            window.dispatchEvent(new CustomEvent('panetide:ssh-check', { detail: s.id }))
            if (live.current.some((x) => x.catalog === s.catalog))
              syncError((old) => ({ ...old, [s.id]: String(e) }))
            throw e
          } finally {
            pending.current.delete(s.catalog)
          }
        }),
      )
    },
    [receive, machine.device.id],
  )
  // Discover existing personal sessions without creating an empty chat.
  const [revision, reload] = useState(0)
  const discovered = useRef(new Set<string>())
  const discoveryKey = (d: Machine, a: Program) =>
    d.id + ':' + a.key + (a.server ? ':' + serverKey(a.server) : '')
  // Discovery, reconnection and two simultaneous first posts can race to
  // register the same program. Share its route, never its message or chat ID.
  const stationStarts = useRef(new Map<string, Promise<Live | undefined>>())
  async function openStation(
    d: Machine,
    a: Program,
    root: string,
    prior?: string,
    chatId?: string,
    options?: Partial<Pick<Chat, 'name' | 'transfer' | 'projectId' | 'cwd'>>,
  ) {
    const signature = d.id + ':' + a.key
    const discover = !chatId && prior === undefined
    const run = async (previous?: Live) => {
      const existing =
        previous ??
        live.current.find((x) => x.c.station?.device === d.id && x.c.station.program === a.key)
      if (existing && !chatId) return existing
      const id = existing?.id ?? prior ?? crypto.randomUUID()
      const c = deviceConnection(d, a, root, id, chatId)
      const chat = c.profile.chats[0]
      if (chat && options) Object.assign(chat, options)
      if (existing) {
        await stationChange(c.station!, chat)
        tabs(id, { ...chat, id: local(id, chat.id) })
        return existing
      }
      const history = await stationHistory(c)
      if (
        discover &&
        (!discovered.current.has(discoveryKey(d, a)) ||
          (!history.nativeSync && !history.chats.length && !history.projects.length && !a.server))
      )
        return
      Object.assign(c.profile, history)
      await invoke('station_open', { id, ...c.station })
      try {
        if (chatId) {
          await stationChange(c.station!, chat)
          if (chat.projectId) chat.projectId = raw(chat.projectId)
          c.profile.chats = [chat, ...history.chats.filter((h) => h.id !== chatId)]
        }
        return connected(id, c)
      } catch (e) {
        await close(id, false).catch(() => {})
        throw e
      }
    }
    const active = stationStarts.current
    const before = active.get(signature)
    const task = before ? before.then(run, () => run()) : run()
    active.set(signature, task)
    try {
      return await task
    } finally {
      if (active.get(signature) === task) active.delete(signature)
    }
  }
  useEffect(() => {
    if (!snapshot || hidden) return
    const candidates = [snapshot.local, ...snapshot.peers.filter((d) => d.personal && d.online)]
    const current = new Set<string>()
    for (const d of candidates)
      for (const a of d.agents) {
        if (a.problem) continue
        const signature = discoveryKey(d, a)
        current.add(signature)
        if (
          discovered.current.has(signature) ||
          saved.some((e) => e.binding?.device === d.id && e.binding?.program === a.key)
        )
          continue
        discovered.current.add(signature)
        void openStation(d, a, d.id === snapshot.local.id ? snapshot.directory : d.name).catch(() =>
          discovered.current.delete(signature),
        )
      }
    for (const sig of discovered.current) if (!current.has(sig)) discovered.current.delete(sig)
  }, [revision, snapshot, hidden])
  // The peer can advertise a running program before the versioned server
  // directory reaches us. Enrich that open route without recreating the
  // session or waiting for a new device connection.
  useEffect(() => {
    if (!directory.byProgram.size) return
    const changed = new Map<string, ServerRegistration>()
    for (const { id, c } of connections) {
      if (!c.station) continue
      const r = directory.byProgram.get(c.station.program)
      if (!r || r === c.registration || r.programs[c.station.program.slice(4)] !== c.agent) continue
      if (c.registration && serverKey(c.registration) !== serverKey(r)) continue
      changed.set(id, r)
    }
    if (!changed.size) return
    setList((items) =>
      items.map((x) => {
        const r = changed.get(x.id)
        if (!r) return x
        const c = x.c
        return {
          ...x,
          c: {
            ...c,
            registration: r,
            workspace: r.user,
            hostHome: r.directory,
            personalWorkspace: r.directory,
            target: {
              ...c.target,
              host: r.host,
              port: r.port,
              user: r.user,
              alias: r.alias,
              root: r.directory,
            },
            device: { ...c.device, workspace: r.user },
            profile: { ...c.profile, account: r.account, defaultWorkspace: r.directory },
          },
        }
      }),
    )
  }, [connections, directory.byProgram])
  const hydratedServers = useRef(new WeakSet<ModelCatalog>())
  useEffect(() => {
    for (const { id, c, catalog } of connections) {
      if (!c.station?.program.startsWith('ssh:')) continue
      if (!c.registration) hydratedServers.current.add(catalog)
      else if (hydratedServers.current.delete(catalog)) void sync(id, true)
    }
  }, [connections, sync])
  // A peer status or name change need not rebuild the whole conversation index.
  const nativeDevices = useMemo(
    () =>
      new Set(
        connections.flatMap(({ c }) => (c.station && c.profile.nativeSync ? [c.station.device] : [])),
      ),
    [connections],
  )
  const profile = useMemo(() => {
    const sources = [...connections]
      .sort((a, b) => Number(!!a.c.station) - Number(!!b.c.station))
      .map((s) => s.c.profile)
    const seen = new Set(connections.map((s) => entries.find((e) => e.id === s.id)?.scope))
    for (const e of entries) {
      const p = offline[e.id]
      if (!p || p.scope !== e.scope || seen.has(e.scope) || connections.some((s) => s.id === e.id))
        continue
      seen.add(e.scope)
      sources.push({ ...machine.profile, projects: p.projects, chats: p.chats })
    }
    const chats = new Map<string, Chat>()
    const projects = new Map<string, Account['projects'][number]>()
    const aliases = new Map<string, string>()
    for (const p of sources)
      for (const item of p.projects) {
        const server = locations.get(slotOf(item.id))
        const key = server != null ? server + ':' + raw(item.id) : item.id
        const target = projects.get(key)
        if (target) aliases.set(item.id, target.id)
        else projects.set(key, item)
      }
    for (const p of sources) {
      for (const h of p.chats) {
        // Keep each route addressable by its original pane, draft and journal.
        // redundantRoutes ranks verified installs for the sidebar and search.
        const k = h.id
        if (!chats.has(k))
          chats.set(
            k,
            h.projectId && aliases.has(h.projectId) ? { ...h, projectId: aliases.get(h.projectId)! } : h,
          )
      }
    }
    return {
      ...machine.profile,
      projects: Array.from(projects.values()),
      chats: Array.from(chats.values()),
    }
  }, [connections, machine, entries, offline, locations])
  const get = (id: string) => list.find((s) => s.id === id)
  const redundant = useMemo(() => {
    const sources = new Map(
      entries.map((e) => [
        e.id,
        {
          slot: e.id,
          scope: e.scope,
          online: list.some((s) => s.id === e.id),
          ids: [] as string[],
          instances: new Map<string, string>(),
        },
      ]),
    )
    if (!entries.some((e) => e.binding?.program.startsWith('ssh:'))) return new Set<string>()
    for (const chat of profile.chats) {
      const source = sources.get(slotOf(chat.id))
      source?.ids.push(chat.id)
      if (chat.instance) source?.instances.set(chat.id, chat.instance)
    }
    return redundantRoutes([...sources.values()])
  }, [entries, list, profile])
  const visible = (id: string) => !redundant.has(id)
  const tabs = (slot: string, chat: Chat, remove = false) => {
    setList((items) =>
      items.map((s) => {
        if (slot !== s.id || !s.c.direct) return s
        const profile = s.c.profile
        const chats = profile.chats.filter((h) => h.id !== chat.id)
        if (!remove) chats.push({ ...chat, direct: true })
        return { ...s, c: { ...s.c, profile: { ...profile, chats } } }
      }),
    )
  }
  return {
    nativeDevices,
    offlineKey(id: string, scope: string) {
      const source = offline[slotOf(id)]
      if (source?.scope !== scope || !Array.isArray(source.origin)) return
      // The saved endpoint must match the current slot. Verify the origin
      // separately so a renamed station or reassigned alias cannot change it.
      if (!matchesOrigin(scope, source.origin)) return
      return draftKey(source.origin, id)
    },
    async writeNative(id: string, change: Record<string, unknown>) {
      const s = live.current.find((e) => e.id === id)
      if (!s?.c.station || !s.c.profile.nativeSync) throw Error('请先连接启用了同步的设备')
      const { device, program } = s.c.station
      const result = await invoke<{ id: string }>('station_index', {
        device,
        input: { ...change, op: 'nativeWrite', program },
      })
      const history = await stationHistory(s.c, false)
      setList((items) =>
        items.map((item) =>
          item.catalog === s.catalog
            ? {
                ...item,
                c: { ...item.c, profile: scopedProfile(id, { ...item.c.profile, ...history }) },
              }
            : item,
        ),
      )
      return result.id
    },
    async reloadNative(device: string, program: string) {
      discovered.current.delete(device + ':' + program)
      const slot = live.current.find(
        (s) => s.c.station?.device === device && s.c.station.program === program,
      )
      if (slot) await sync(slot.id, true)
      else reload((n) => n + 1)
    },
    async startStation(
      d: Machine,
      a: Program,
      root: string,
      chatId: string,
      options?: Partial<Pick<Chat, 'name' | 'transfer' | 'projectId' | 'cwd'>>,
    ) {
      const prior = saved.find((s) => s.binding?.device === d.id && s.binding?.program === a.key)
      const owner = await openStation(d, a, root, prior?.id, chatId, options)
      if (!owner) throw Error('设备已离线')
      return { id: local(owner.id, chatId), connection: owner.c }
    },
    async setKey(id: string, path: string) {
      const slot = get(id)
      if (!slot || slot.c.direct) throw Error('服务器未连接')
      await onServer(id)('change_ssh_key', { route: slot.c.device.route, path })
      setList((items) =>
        items.map((s) =>
          s.catalog === slot.catalog
            ? {
                ...s,
                c: {
                  ...s.c,
                  target: { ...s.c.target, identity: path, explicitKey: !!path, passwordLogin: false },
                },
              }
            : s,
        ),
      )
    },
    // The quota rail can resolve a name before settings have ever opened.
    // Only persist that label, and only to the matching active installation.
    rememberAccount(
      slot: string,
      route: string,
      program: Pick<import('./types').Candidate, 'kind' | 'native' | 'path'>,
      label: string,
    ) {
      if (!label || live.current.find((s) => s.id === slot)?.c.device.route !== route) return
      save((rows) => {
        const index = rows.findIndex((r) => r.id === slot)
        const row = rows[index]
        if (!row?.details) return rows
        const { agents } = row.details
        const i = agents.findIndex(
          (a) => a.kind === program.kind && a.path === program.path && !!a.native === !!program.native,
        )
        if (i < 0 || agents[i].signedOut || agents[i].accountLabel === label) return rows
        const next = agents.slice()
        next[i] = { ...next[i], accountLabel: label }
        const updated = rows.slice()
        updated[index] = { ...row, details: { ...row.details, agents: next } }
        return updated
      })
    },
    describe: (
      id: string,
      route: string,
      details: Partial<NonNullable<Saved['details']>>,
      directory?: string,
    ) => {
      if (live.current.find((s) => s.id === id)?.c.device.route !== route) return
      save((rows) => {
        const at = rows.findIndex((s) => s.id === id),
          old = rows[at]
        if (!old) return rows
        const updated = {
          ...old,
          details: { agents: [], ...old.details, ...details },
          directory: directory ?? old.directory,
        }
        if (JSON.stringify(old) === JSON.stringify(updated)) return rows
        const copy = rows.slice()
        copy[at] = updated
        return copy
      })
    },
    refreshAgentList,
    inspectionOwner,
    quotaOwner,
    async setAgent(id: string, kind: Agent, path: string, native?: boolean) {
      const owner = get(id)
      if (!owner) throw Error('服务器已断开')
      const { c } = owner
      if (c.direct) {
        const next = crypto.randomUUID()
        await invoke('reserve_server', { id: next })
        try {
          const other = await directApi(next, c.target).enter(next, {
            kind,
            path,
            root: c.target.root,
            launcher: '',
          })
          connected(next, other)
          if (!c.target.codex) await disconnect(id, true)
          inspect(next)
        } catch (e) {
          await close(next, false)
          throw e
        }
      } else {
        const next = await onServer(id)<Connection>('register_program', {
          native,
          route: c.device.route,
          kind,
          path,
        })
        refreshAgentList(id, next)
        if (native !== undefined && c.runtimeLauncher)
          save((rows) => rows.map((r) => (r.id === id ? { ...r, nativePicker: native } : r)))
      }
    },
    tabs,
    detail,
    inspect,
    renameDevice,
    last,
    choose,
    autoConnect,
    machine,
    list: saved.flatMap((s) => {
      const x = get(s.id)
      return x ? [x] : []
    }),
    saved,
    records,
    locations,
    connectRegistered: (seed: ServerRegistration) =>
      connect(crypto.randomUUID(), false, undefined, undefined, seed),
    name,

    profile,
    receive,
    sync,
    get,
    visible,
    connect,
    disconnect,
    rename,
    errors,
    syncErrors,
    loading,
    editor,
    editConnection: async (id: string) => {
      await invoke('reserve_server', { id: wireSlot(id) })
      stopRetry(id)
      const current = get(id)?.c
      const boot: Bootstrap = current
        ? {
            connection: current,
            hosts: [],
            deviceId: current.device.id,
            deviceName: current.device.name,
            last: { account: current.profile.account, target: current.target },
          }
        : await loginApi(id).bootstrap(false, true)
      edit({ id, boot: { ...boot, restoreError: undefined } })
    },
    cancel: async () => {
      if (editor) {
        currentEditor.current = null
        edit(null)
        if (!live.current.some((x) => x.id === editor.id)) await close(editor.id, false)
      }
    },
    enter: (c: Connection) => {
      if (editor && currentEditor.current === editor) {
        connected(editor.id, c)
        choose(editor.id)

        edit(null)
        return true
      }
      return false
    },
  }
}
