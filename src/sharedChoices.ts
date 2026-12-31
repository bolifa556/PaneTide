import { useEffect, useMemo, useRef } from 'react'
import { update } from './api'
import { raw } from './routes'
import type { useServers } from './useServers'
import type { useStations } from './useStations'
import { previousSelections, type ComposePage } from './newChat'

type Selection = Pick<ComposePage, 'fields' | 'settings'>
type Row = Selection & { at: number; author: string; program: string }
export type Choices = Record<string, Row>
export type Preferences = { type: 'preferences'; choices: Choices; prompt?: [number, string] }

export function stableProgram(key: string) {
  const match = /^(?:server:[^:]*:|device:[^:]+:ssh:)([a-f0-9-]{36})$/i.exec(key)
  if (match && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(match[1])) return 'ssh:' + match[1]
  return /^device:[\w-]+:[\w.-]+$/.test(key) ? key : ''
}
function newer(row: Row, prior?: Row) {
  return !prior || row.at > prior.at || (row.at === prior.at && row.author > prior.author)
}
function delta(all: Choices, old: Choices = {}, accept: (key: string, r: Row) => boolean = () => true) {
  return Object.fromEntries(Object.entries(all).filter(([k, r]) => newer(r, old[k]) && accept(k, r)))
}
export function useSharedChoices(
  stations: ReturnType<typeof useStations>,
  servers: ReturnType<typeof useServers>,
  warn: (s: string) => void,
  saved: { defaultAgent?: string; projectAgents: Record<string, string> },
) {
  const local = stations.snapshot
  const hosts = useMemo(
    () =>
      servers.list.filter(
        ({ c }) => !c.direct && !c.station && !!local?.username && c.profile.account === local.username,
      ),
    [servers.list, local?.username],
  )
  // Seed older local preferences at the lowest revision. They must never override
  // a subsequent choice from a different device, including clearing a default.
  const seed = useRef(saved)
  const legacy = useMemo(() => {
    const rows: Choices = {}
    if (!local?.username) return rows
    const author = local.local.id
    const add = (k: string, key?: string) => {
      const program = stableProgram(key || '')
      if (program) rows[k] = { author, at: 1, program }
    }
    add('default', seed.current.defaultAgent)
    for (const [k, v] of Object.entries(seed.current.projectAgents)) add('project:' + raw(k), v)
    for (const item of previousSelections()) {
      const program = stableProgram(item.choice)
      if (program && (!item.account || item.account === local.username)) {
        rows['agent:' + program] = {
          at: 1,
          author,
          program,
          settings: item.settings,
          fields: item.fields,
        }
      }
    }
    return rows
  }, [local?.username, local?.local.id])
  const shared = useMemo(() => {
    const choices = { ...legacy, ...local?.choices }
    let at = local?.modified || 0,
      text = local?.instructions ?? ''
    for (const {
      c: { profile: p },
    } of hosts) {
      if (p.choices) Object.assign(choices, delta(p.choices, choices))
      if (p.prompt_at && (p.prompt_at > at || (p.prompt_at === at && p.instructions > text))) {
        at = p.prompt_at
        text = p.instructions
      }
    }
    return { choices, at, text }
  }, [hosts, legacy, local?.choices, local?.modified, local?.instructions])
  const pending = useRef(new Set<string>())
  useEffect(() => {
    if (!local?.username) return
    const send = (
      id: string,
      choices: Choices,
      at: number,
      text: string,
      write: (p: Preferences) => Promise<void>,
    ) => {
      const prompt: Preferences['prompt'] =
        shared.at && (shared.at > at || (shared.at === at && shared.text > text))
          ? [shared.at, shared.text]
          : undefined
      if (!prompt && !Object.keys(choices).length) return
      const change: Preferences = { type: 'preferences', choices, prompt }
      const token = JSON.stringify([id, change])
      if (pending.current.has(token)) return
      pending.current.add(token)
      void write(change)
        .catch((e) => warn('配置同步失败 · ' + String(e)))
        .finally(() => pending.current.delete(token))
    }
    send(
      '@local',
      delta(shared.choices, local.choices),
      local.modified,
      local.instructions ?? '',
      stations.change,
    )
    for (const { c, id, catalog } of hosts) {
      const p = c.profile
      const programs = new Set(Object.values(p.instances ?? {}).map((v) => 'ssh:' + v))
      if (c.instance) programs.add('ssh:' + c.instance)
      const projects = new Set(p.projects.map((v) => 'project:' + raw(v.id)))
      const changes = delta(
        shared.choices,
        p.choices,
        (k, r) =>
          k === 'default' || projects.has(k) || (k.startsWith('agent:') && programs.has(r.program)),
      )
      send(id, changes, p.prompt_at || 0, p.instructions, async (change) =>
        servers.receive(await update(change, id), id, catalog),
      )
    }
  }, [hosts, shared])
  const clock = useRef(0)
  function save(key: string, program: string, value: Selection = {}, started?: number) {
    if (!local?.username || (!program && key !== 'default')) return
    const previous = shared.choices[key]
    if (started && previous && previous.at > started) return
    if (!started && key.startsWith('agent:') && previous && previous.author !== local.local.id) return
    if (!key.startsWith('agent:') && previous?.program === program) return
    const at = (clock.current = Math.max(clock.current + 1, Date.now(), (previous?.at ?? 0) + 1))
    const row = { at, author: local.local.id, program, ...value }
    void stations.change({ type: 'preferences', choices: { [key]: row } }).catch((e) => warn(String(e)))
  }
  return {
    select: (key: string | undefined, project?: string) => {
      const program = stableProgram(key || '')
      if (!key || program) save(project ? 'project:' + raw(project) : 'default', program)
    },
    settings: (key: string) => shared.choices['agent:' + stableProgram(key)],
    remember: (key: string, value: Selection, started?: number) => {
      const program = stableProgram(key)
      if (program)
        save('agent:' + program, program, { settings: value.settings, fields: value.fields }, started)
    },
    resolve: (options: { key: string }[], fallback?: string, project?: string) => {
      const row = shared.choices[project ? 'project:' + raw(project) : 'default']
      if (!row) return fallback
      if (!row.program) return undefined
      const match = options.find(
        (o) => o.key.startsWith('server:') && stableProgram(o.key) === row.program,
      )
      return match?.key ?? options.find((o) => stableProgram(o.key) === row.program)?.key
    },
  }
}
