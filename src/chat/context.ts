import { serverIdentity } from '../workspaceMoves'
import type { Model } from '../useWorkspace'
import { raw, slotOf } from '../routes'
import type { ContextRef, RefTarget, Skill } from './controls'
import type { Command } from './room'

export type Goal = {
  objective?: string
  status?: string
  draft?: boolean
  write: (cmd: Command) => void
}
export type FolderSource = {
  device?: string
  slot: string
  initial: string
  root?: string
  workspace: boolean
}
export function folderSource(
  m: Model,
  projectId: string | null,
  slot: string,
  device?: string,
  _instance?: string,
): FolderSource | undefined {
  const project = projectId ? m.profile.projects.find((p) => p.id === projectId) : undefined
  if (projectId && !project) return
  const target = project?.path ? project.device : device
  const destination = project?.path && !target ? slotOf(project.id) : slot
  const c = m.servers.get(destination)?.c
  if (target ? !m.stations.list.some((d) => d.id === target && d.online) : !c || c.direct) return
  const remote = target !== device || (!target && destination !== slot)
  return {
    slot: destination,
    device: target,
    initial: project?.path || (target ? '~' : c!.hostHome),
    workspace: remote,
  }
}
export const skillRef = ({ name, label, pluginId }: Skill): ContextRef => ({
  kind: 'skill',
  name,
  label,
  pluginId,
})
export const refKey = (item: ContextRef) =>
  JSON.stringify([
    item.kind,
    item.kind === 'skill' ? item.pluginId : 'target' in item ? item.target?.id : null,
    item.name,
  ])
export function attachRef(refs: ContextRef[], item: ContextRef) {
  return refs.some((r) => refKey(r) === refKey(item)) ? refs : [...refs, item]
}
export function groupSkills(skills: Skill[]) {
  const plugins = new Map<string, Skill[]>()
  const independent: Skill[] = []
  for (const s of skills) {
    if (!s.pluginId) {
      independent.push(s)
      continue
    }
    if (!plugins.has(s.pluginId)) plugins.set(s.pluginId, [])
    plugins.get(s.pluginId)!.push(s)
  }
  return { plugins, independent }
}

export function refTarget(m: Model, w: Pick<FolderSource, 'slot' | 'device'>): RefTarget | undefined {
  if (w.device) {
    const d = m.stations.list.find((d) => d.id === w.device && d.online)
    if (d) return { type: 'device', id: d.id, label: d.name }
  } else {
    const c = m.servers.get(w.slot)?.c
    if (c && !c.direct)
      return { type: 'server', id: w.slot, label: m.servers.name(w.slot), identity: serverIdentity(c) }
  }
}
export function targetAddress(m: Model, t: RefTarget) {
  if (t.type === 'device') {
    if (m.stations.list.some((d) => d.id === t.id && d.online)) return '@device:' + t.id
  } else {
    const current = m.servers.get(t.id)?.c
    // A saved SSH route expires. Resolve the same login again at submission.
    const server =
      current && serverIdentity(current) === t.identity
        ? current
        : m.servers.list.find((s) => !s.c.direct && serverIdentity(s.c) === t.identity)?.c
    if (server) return '@server:' + server.device.route
  }
  throw Error('引用的设备「' + t.label + '」未连接')
}
export function referenceLines(m: Model, refs: ContextRef[] = [], sendTo: string[] = []) {
  return refs.flatMap((r) => {
    if (r.kind === 'skill') return []
    if (r.kind === 'chat') {
      const h = m.profile.chats.find((h) => raw(h.id) === r.name && h.structured && !h.archived)
      if (!h) throw Error('引用的对话已不可用')
      const target = 'pt chat ' + r.name
      return [
        '对话 ' +
          JSON.stringify(r.label) +
          ' · ' +
          target +
          ' --last 10 （引用内容仅供参考）' +
          (sendTo.includes(r.name)
            ? '。根据用户要求联系该对话时使用 ' +
              target +
              ' --send "问题"，并用 ' +
              target +
              ' --wait --request 请求ID 等待对应回复。'
            : ''),
      ]
    }
    const dest = r.target ? targetAddress(m, r.target) : undefined
    if (r.kind === 'device') return ['设备 ' + JSON.stringify(r.label) + ' · pt ' + dest]
    return [
      (dest ? 'pt ' + dest + ' · ' : r.workspace ? '项目目录（通过 pt 访问） ' : '') +
        JSON.stringify(r.name),
    ]
  })
}
