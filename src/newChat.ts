import type { Project, Connection, Chat, Candidate } from './types'
import { dependsOnModel, idOf, type Settings, type Controls, type Skill } from './chat/controls'
import { type CatalogModel } from './nativeComposer'
import { invoke } from '@tauri-apps/api/core'
import { onServer, raw, slotOf } from './routes'
import type { Capabilities } from './chat/room'
import { useMemo, useSyncExternalStore, useEffect } from 'react'
import { serverKey, type Machine, type Program } from './useStations'
import type { AgentKind } from './agents'
import { ModelCatalog } from './catalog'
import {
  protocol,
  deviceChoice,
  programLocation,
  agentTitle,
  distinctPrograms,
  serverChoice,
  serverPrograms,
} from './agents'
import { preferences } from './desktopStore'

// No transient route, connection or prompt is part of the layout record.
export type ComposePage = {
  id: string
  projectId: string | null
  projectName?: string
  separate?: boolean
  from?: string
  choice: string
  label?: string
  kind?: AgentKind
  dirty?: boolean
  settings?: Settings
  fields?: Record<string, string>
}
export type FirstPost = Pick<ComposePage, 'settings' | 'fields'> & { pane: string; started: number }
type Live = { id: string; c: Connection; catalog: ModelCatalog }
type Source = {
  key: string
  kind: AgentKind
  name: string
  path: string
  group: string
  host: string
  version?: string
  catalog?: ModelCatalog
} & (
  | { type: 'server'; server: Live; instance?: string; signedOut?: boolean }
  | { type: 'device'; device: Machine; program: Program }
)
export const isPage = (id: string) => /^new-[a-f0-9-]{36}$/.test(id)
export function choiceFor(chat: Chat, c?: Connection) {
  return c?.station
    ? deviceChoice(c.station.device, c.station.program)
    : serverChoice(
        slotOf(chat.runtimeId ?? chat.id),
        chat.instance ?? c?.instance ?? chat.agent ?? 'codex',
      )
}
export function availablePrograms(
  machines: Machine[],
  localId: string,
  servers: Live[],
  name: (id: string) => string,
  project?: Project,
  inventory?: { id: string; details?: { agents?: Candidate[] } }[],
) {
  const all: Source[] = []
  for (const d of machines) {
    if (
      !d.online ||
      (project &&
        !project.remoteServer &&
        d.id !== localId &&
        project.device !== localId &&
        project.device !== d.id)
    )
      continue
    for (const a of distinctPrograms(d.agents.filter((a) => !a.problem))) {
      const ssh = a.key.startsWith('ssh:')
      if (project?.remoteServer && (!a.server || serverKey(a.server) !== project.remoteServer)) continue
      const owner = servers.find((s) => s.c.station?.device === d.id && s.c.station.program === a.key)
      all.push({
        type: 'device',
        device: d,
        program: a,
        group: ssh
          ? 'shared:' + (a.server ? serverKey(a.server) : programLocation(d.name, a))
          : 'device:' + d.id,
        host: ssh ? programLocation(d.name, a) : d.id === localId ? '本机' : d.name,
        key: deviceChoice(d.id, a.key),
        kind: a.kind,
        name: ssh ? agentTitle(a.kind) : a.name,
        path: a.path,
        catalog: owner?.catalog,
      })
    }
  }
  for (const s of servers) {
    if (s.c.station || project?.remoteServer || (s.c.direct && project)) continue
    const stored = inventory?.find((row) => row.id === s.id)?.details?.agents
    for (const a of distinctPrograms(
      serverPrograms(s.c).filter((p) => !p.instance || !s.c.unavailable?.includes(p.instance)),
    )) {
      const same = (v: Candidate) => v.kind === a.kind && v.path === a.path && !!v.native === !!a.native
      all.push({
        type: 'server',
        server: s,
        instance: a.instance,
        version: stored?.find(same)?.version || s.c.detectedAgents?.find(same)?.version,
        signedOut: a.signedOut,
        group: 'server:' + s.id,
        host: name(s.id),
        key: serverChoice(s.id, a.instance ?? a.kind),
        kind: a.kind,
        name: a.name,
        path: a.path,
        catalog: s.catalog.forProgram(a.instance === s.c.instance ? undefined : a.instance),
      })
    }
  }
  return all
}
export type ProgramOption = ReturnType<typeof availablePrograms>[number]
export function choosePage(a?: ProgramOption) {
  return { choice: a?.key || '', label: a?.name, kind: a?.kind, settings: undefined, fields: undefined }
}
export type Known = {
  settings?: Settings
  controls?: Controls
  caps?: Capabilities
  commands?: string[]
  descriptions?: Record<string, string>
  skills?: Skill[]
}
export type CacheScope = { choice: string; version: string; scope: string; account: string }
export function programScope(
  choice: string,
  account: string,
  project?: Project,
  program?: ProgramOption,
): CacheScope {
  return {
    choice,
    account,
    scope: JSON.stringify(
      project
        ? [project.id, project.device, project.path]
        : program?.type === 'server'
          ? [program.server.c.profile.defaultWorkspace]
          : [],
    ),
    version:
      program?.type === 'device'
        ? program.program.version
        : program?.version ||
          (program && program.instance === program.server.c.instance
            ? program.server.c.codexVersion?.match(/\d+\.\d+\.\d+[^ ]*/)?.[0]
            : '') ||
          '',
  }
}
// Cache what a program offers, not the authority or mode of another thread.
// Each scope can contribute skills and defaults only to its own workspace.
const cacheKey = 'panetide.program-capabilities'
type CacheRow = CacheScope & { value: Known }
let revision = 0
let memo: { raw: string; rows: CacheRow[] } | undefined
const listeners = new Set<() => void>()
function read(): CacheRow[] {
  try {
    const raw = preferences.getItem(cacheKey) || '[]'
    if (raw === memo?.raw) return memo.rows
    const rows = JSON.parse(raw)
    memo = { raw, rows: Array.isArray(rows) ? rows : [] }
    return memo.rows
  } catch {
    return []
  }
}
function save(rows: CacheRow[]) {
  try {
    if (rows.length) preferences.setItem(cacheKey, JSON.stringify(rows))
    else preferences.removeItem(cacheKey)
  } catch {
    return
  }
  notify()
}
let invalidated = 0
const menuGeneration = () => invalidated
export function forgetProgram(choice: string) {
  invalidated++
  draftMenus.delete(choice)
  for (const [key, job] of scopedMenus) if (job.choice === choice) scopedMenus.delete(key)
  inFlight.delete(choice)
  failures.delete(choice)
  const saved = choices()
  if (saved.some((row) => row.choice === choice))
    saveChoices(saved.filter((row) => row.choice !== choice))
  const rows = read()
  if (rows.some((r) => r.choice === choice)) save(rows.filter((r) => r.choice !== choice))
  else notify()
}
const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
const snapshot = () => revision
const inactive = () => () => {}
export function useKnown(p: CacheScope, offline = false) {
  const change = useSyncExternalStore(p.choice ? subscribe : inactive, snapshot)
  return useMemo(() => {
    if (!p.choice) return {} as Known
    if (offline) {
      // No version can be probed. Use only labels/options from the same
      // account and installation, never tools or an executable policy.
      const rows = read().filter(
        (row) =>
          row.choice === p.choice &&
          row.account === p.account &&
          (row.value.settings || row.value.controls),
      )
      const value = rows.at(-1)?.value
      return { settings: value?.settings, controls: value?.controls } as Known
    }
    const own = known(p)
    if (own.settings || own.controls?.perModel) return own
    // Choices from this installation can cross workspaces. Commands and skills stay local.
    const rows = read().filter((row) => match(row, p))
    const recent = rows.filter((row) => row.value.controls || row.value.settings).at(-1)?.value
    if (!recent) return own
    const controls = own.controls ?? recent.controls
    const perModel = rows.find((row) => row.value.controls?.perModel)?.value.controls?.perModel
    return {
      ...own,
      settings: recent.settings,
      controls: controls && perModel ? { ...controls, perModel } : controls,
    }
  }, [p.choice, p.scope, p.version, p.account, change, offline])
}
const match = (r: ProgramKey, p: ProgramKey) =>
  r.choice === p.choice && r.account === p.account && r.version === p.version
// No active-room privileges, selected policy or provider metadata in another workspace.
function programFeatures(caps: Capabilities): Capabilities {
  const result: Capabilities = {}
  for (const key of [
    'images',
    'files',
    'goal',
    'nativeDelete',
    'cliDelete',
    'nativeLoad',
    'nativeResume',
    'nativeFork',
    'nativeTitle',
    'nativeStatus',
    'nativeQueue',
    'nativeQuota',
    'childUpdates',
    'embeddedContext',
    'audio',
  ] as const)
    if (typeof caps[key] === 'boolean') result[key] = caps[key]
  return result
}
export function known(p: CacheScope): Known {
  const rows = read().filter((r) => match(r, p))
  const scoped = rows.find((r) => r.scope === p.scope)
  if (scoped) return scoped.value
  const caps = rows.at(-1)?.value.caps
  return caps ? { caps: programFeatures(caps) } : {}
}
export function rememberProgram(p: CacheScope, next: Known) {
  if (!p.choice) return
  const rows = read()
  const prior = rows.find((r) => match(r, p) && r.scope === p.scope)?.value
  const s = next.settings
  const value: Known = {
    caps: next.caps
      ? {
          ...next.caps,
          goal: next.caps.goal ?? prior?.caps?.goal,
          cliDelete: next.caps.cliDelete ?? prior?.caps?.cliDelete,
        }
      : prior?.caps,
    settings: s
      ? { model: '', effort: 'default', speed: 'standard', profiles: s.profiles, modes: s.modes }
      : prior?.settings,
    controls: next.controls
      ? {
          saving: false,
          perModel: next.controls.perModel ?? prior?.controls?.perModel,
          // The model id identifies which effort and speed choices were advertised.
          // No current permission, mode, or speed is copied into a different draft.
          fields: next.controls.fields.map((f) => ({
            ...f,
            value: f.field === 'model' || f.field === 'effort' ? f.value : undefined,
          })),
        }
      : prior?.controls,
    commands: next.commands ?? prior?.commands,
    descriptions: next.commands ? next.descriptions : prior?.descriptions,
    skills: next.commands ? next.skills : prior?.skills,
  }
  if (JSON.stringify(prior) === JSON.stringify(value)) return
  const others = rows.filter(
    (r) =>
      r.choice !== p.choice ||
      r.account !== p.account ||
      (r.version === p.version && r.scope !== p.scope),
  )
  save([...others.slice(-31), { ...p, value }])
}

const draftMenus = new Map<string, { account: string; version: string; menu: ModelCatalog }>()
export function draftMenu(p: CacheScope, program?: ProgramOption) {
  const cached = draftMenus.get(p.choice)
  if (
    cached &&
    cached.account === p.account &&
    (!program || (cached.version === p.version && (!program.catalog || program.catalog === cached.menu)))
  )
    return cached.menu
  const menu = program?.catalog ?? new ModelCatalog()
  if (p.choice && program?.kind === 'codex') {
    draftMenus.delete(p.choice)
    if (draftMenus.size >= 12) draftMenus.delete(draftMenus.keys().next().value!)
    draftMenus.set(p.choice, { account: p.account, version: p.version, menu })
  }
  return menu
}
function fetchMenu<T>(program: ProgramOption, inspect = false, project?: Project) {
  return program.type === 'device'
    ? invoke<T>('station_index', {
        device: program.device.id,
        input: {
          op: 'models',
          program: program.program.key,
          inspect,
          project:
            project?.path &&
            project.device === program.device.id &&
            !program.program.key.startsWith('ssh:')
              ? project.id
              : undefined,
        },
      })
    : onServer(program.server.id)<T>('draft_models', {
        route: program.server.c.device.route,
        instance: program.instance,
        inspect,
        project:
          project?.path && !project.device && slotOf(project.id) === program.server.id
            ? raw(project.id)
            : undefined,
      })
}

// Installation metadata can be reused before the first message. A live
// session always wins over an older asynchronous discovery response.
const inFlight = new Map<string, { identity: string }>()
const scopedMenus = new Map<string, { choice: string }>()
const failures = new Map<string, string>()
const token = (p: CacheScope, program: ProgramOption) =>
  JSON.stringify([
    p.account,
    p.choice,
    p.version,
    p.scope,
    program.path,
    program.type === 'server' ? program.server.c.device.route : program.device.id,
  ])
function notify() {
  revision++
  for (const cb of listeners) cb()
}
function menuReady(p: CacheScope, kind?: AgentKind) {
  if (kind === 'codex') {
    const current = known(p)
    return !!(
      current.settings?.profiles?.length &&
      current.settings.modes?.length &&
      current.caps?.goal != null
    )
  }
  return read().some(
    (row) =>
      match(row, p) &&
      (kind !== 'qoder' || row.value.controls?.perModel) &&
      row.value.controls?.fields.some((f) => f.choices?.length),
  )
}
export function menuStatus(choice: string) {
  return inFlight.has(choice) ? 'loading' : failures.has(choice) ? 'failed' : undefined
}
export function useMenuStatus(choice: string) {
  return useSyncExternalStore(choice ? subscribe : inactive, () => menuStatus(choice))
}
type CodexMenu = Known & { models?: CatalogModel[] }
function acceptCodex(p: CacheScope, program: ProgramOption, data: CodexMenu | CatalogModel[]) {
  const menu = draftMenu(p, program)
  menu.offer(Array.isArray(data) ? data : data.models)
  if (Array.isArray(data)) return
  const { settings, caps, commands, descriptions, skills } = data
  if (
    !settings?.profiles?.length ||
    !settings.profiles.every((k) => typeof k === 'string') ||
    !Array.isArray(settings.modes) ||
    !settings.modes.every((c) => typeof c.label === 'string' && typeof c.value === 'string') ||
    typeof caps?.goal !== 'boolean'
  )
    throw Error()
  if (
    skills &&
    (!Array.isArray(skills) ||
      !skills.every((s) => typeof s.name === 'string' && typeof s.label === 'string'))
  )
    throw Error()
  rememberProgram(p, { settings, caps, commands, descriptions, skills })
}
// Only a deliberate opening of the add menu needs a missing workspace-specific index.
export async function queryWorkspace(p: CacheScope, program: ProgramOption, project?: Project) {
  const key = JSON.stringify(p)
  if (scopedMenus.has(key) || known(p).skills || (!project && inFlight.has(p.choice))) return
  const job = { choice: p.choice }
  scopedMenus.set(key, job)
  try {
    const data = await fetchMenu<CodexMenu>(program, true, project)
    if (scopedMenus.get(key) !== job || known(p).skills) return
    acceptCodex(p, program, data)
    if (!known(p).skills) throw Error()
  } finally {
    if (scopedMenus.get(key) === job) scopedMenus.delete(key)
  }
}
export async function discoverMenu(account: string, program: ProgramOption, retry = false) {
  const p = programScope(program.key, account, undefined, program)
  if (program.type === 'server' && program.server.c.direct) return
  const codex = program.kind === 'codex'
  if (!codex && protocol(program.kind) !== 'acp') return
  if (!retry && menuReady(p, program.kind)) {
    if (codex) await draftMenu(p, program).preview(() => fetchMenu<CatalogModel[]>(program))
    return
  }
  const identity = token(p, program)
  if (inFlight.get(p.choice)?.identity === identity) return
  const job = { identity }
  inFlight.set(p.choice, job)
  failures.delete(p.choice)
  notify()
  try {
    if (codex) {
      const data = await fetchMenu<CodexMenu>(program, true)
      if (inFlight.get(p.choice) !== job) return
      if (!retry && menuReady(p, program.kind)) draftMenu(p, program).offer(data.models)
      else acceptCodex(p, program, data)
      if (!menuReady(p, program.kind)) failures.set(p.choice, identity)
      return
    }
    const data = await fetchMenu<Known>(program)
    if (inFlight.get(p.choice) !== job || (!retry && menuReady(p, program.kind))) return
    if (!data?.caps || typeof data.caps.images !== 'boolean') throw Error()
    const validFields = (fields: Controls['fields']) =>
      Array.isArray(fields) &&
      fields.every(
        (f) =>
          typeof f.field === 'string' &&
          Array.isArray(f.choices) &&
          f.choices.every((c) => typeof c.label === 'string' && typeof c.value === 'string'),
      )
    if (data.controls) {
      if (
        !validFields(data.controls.fields) ||
        data.controls.perModel?.some(
          (v) =>
            typeof v.model !== 'string' || !validFields(v.fields) || !v.fields.every(dependsOnModel),
        )
      )
        throw Error()
      if (program.kind === 'qoder') data.controls.perModel ??= []
    }
    rememberProgram(p, {
      caps: programFeatures(data.caps),
      controls: data.controls,
    })
    if (!menuReady(p)) failures.set(p.choice, identity)
  } catch {
    if (inFlight.get(p.choice) === job && !menuReady(p, program.kind)) failures.set(p.choice, identity)
  } finally {
    if (inFlight.get(p.choice) === job) {
      inFlight.delete(p.choice)
      notify()
    }
  }
}
// One pass when the installed/connected set changes, never on a timer or on
// opening a draft. Limit concurrent cold starts on machines with many agents.
export function useDiscoverPrograms(programs: ProgramOption[], account: string, hidden: boolean) {
  const generation = useSyncExternalStore(subscribe, menuGeneration)
  const tokens = programs.map((p) => token(programScope(p.key, account, undefined, p), p))
  const signature = JSON.stringify(tokens)
  useEffect(() => {
    if (hidden) return
    let alive = true,
      cursor = 0
    const live = new Set(programs.map((p) => p.key))
    for (const [key, job] of scopedMenus) if (!live.has(job.choice)) scopedMenus.delete(key)
    for (const key of failures.keys()) if (!live.has(key)) failures.delete(key)
    for (const key of inFlight.keys()) if (!live.has(key)) inFlight.delete(key)
    async function work() {
      while (alive && cursor < programs.length) {
        const index = cursor++
        const p = programs[index]
        if (failures.get(p.key) !== tokens[index]) await discoverMenu(account, p)
      }
    }
    for (let i = 0; i < Math.min(2, programs.length); i++) void work()
    return () => {
      alive = false
    }
  }, [signature, hidden, generation])
}

// Keep one successful main chat per installation. No transcript, instructions,
// skills, or queue entries are stored with the preference.
type Selection = Pick<ComposePage, 'settings' | 'fields'>
type ProgramKey = Omit<CacheScope, 'scope'>
type LastSelection = Selection & ProgramKey & { chat: string; started: number }
const preferencesKey = 'panetide.last-chat-choices'
function choices(): LastSelection[] {
  try {
    const entries = JSON.parse(preferences.getItem(preferencesKey) || '[]')
    return Array.isArray(entries) ? entries : []
  } catch {
    return []
  }
}
export function previousSelections() {
  return choices()
}
function saveChoices(rows: LastSelection[]) {
  try {
    if (rows.length) preferences.setItem(preferencesKey, JSON.stringify(rows))
    else preferences.removeItem(preferencesKey)
  } catch {
    /* A settings write must never block the actual message. */
  }
}
export function selectedOptions(s?: Settings, controls?: Controls): Selection {
  const fields: Record<string, string> = {}
  for (const field of controls?.fields || []) {
    if (
      !field.value ||
      !['model', 'mode', 'permission', 'speed', 'effort', 'model_config'].includes(field.field)
    )
      continue
    const choice = field.choices.find((c) => c.value === field.value)
    if (choice) fields[idOf(field)] = choice.value
  }
  if (!s) return Object.keys(fields).length ? { fields } : {}
  const { model, effort, speed, tier, access, mode } = s
  return { settings: { model, effort, speed, tier, access, mode } }
}
export function rememberSelection(
  p: CacheScope,
  chat: string,
  started: number | undefined,
  s?: Settings,
  controls?: Controls,
) {
  if (!p.choice || (!s && !controls)) return
  const rows = choices()
  const same = (row: LastSelection) => row.choice === p.choice && row.account === p.account
  const old = rows.find(same)
  if (started === undefined && old?.chat !== chat) return
  if (old && started !== undefined && old.started > started) return
  const { choice, version, account } = p
  const next = {
    choice,
    version,
    account,
    chat,
    started: started ?? old!.started,
    ...selectedOptions(s, controls),
  }
  if (JSON.stringify(old) === JSON.stringify(next)) return
  saveChoices([...rows.filter((row) => !same(row)).slice(-63), next])
  return next
}
export function lastSelection(p: CacheScope): Selection {
  const prior = choices().find((row) => match(row, p))
  if (!prior) return {}
  return { settings: prior.settings, fields: prior.fields }
}
