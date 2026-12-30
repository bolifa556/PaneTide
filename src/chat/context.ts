import { onHost } from '../agents'
import type { Model } from '../useWorkspace'
import { slotOf } from '../routes'
import type { ContextRef, Skill } from './controls'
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
  instance?: string,
): FolderSource | undefined {
  const project = projectId ? m.profile.projects.find((p) => p.id === projectId) : undefined
  if (projectId && !project) return
  const target = project?.path ? project.device : device
  const destination = project?.path && !target ? slotOf(project.id) : slot
  const c = m.servers.get(destination)?.c
  if (target ? !m.stations.list.some((d) => d.id === target && d.online) : !c || c.direct) return
  const remote = target !== device || (!target && destination !== slot)
  const isolated = c && !!(c.runtimeLauncher || c.target.launcher) && !onHost(c, instance)
  const bound = remote || (!target && isolated)
  if (bound && !project?.path) return
  return {
    slot: destination,
    device: target,
    initial: project?.path || (target ? '~' : c!.hostHome),
    root: bound ? project?.path : undefined,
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
  JSON.stringify([item.kind, item.kind === 'skill' ? item.pluginId : null, item.name])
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
