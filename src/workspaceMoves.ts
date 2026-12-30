import type { Snapshot } from './useStations'
import { raw, slotOf, wireSlot } from './routes'
import type { Account, Chat, Connection, Project, Workspace } from './types'

// Matches Workspace::server on the host. The display name and route may
// change on reconnect, but a different SSH login cannot inherit a binding.
export function serverIdentity(server: Connection) {
  return (
    server.workspace + '@' + server.target.host + ':' + server.target.port + '#' + server.profile.account
  )
}

export function serverMatches(w: Workspace, server?: Connection) {
  return !!server && !server.direct && !server.station && w.identity === serverIdentity(server)
}

// Grouping never changes the execution target. A matching path on another
// device is a different workspace, even if both machines have the same name.
export function sameRoot(w: Workspace, p: Project) {
  if (!p.path || w.path !== p.path) return false
  return p.device
    ? w.kind === 'device' && w.id === p.device
    : w.kind === 'server' && w.id === wireSlot(slotOf(p.id))
}

export function canGroup(chat: Chat, target: Project | null, source?: Connection) {
  if (!source || (chat.direct && !source.station) || (chat.linkedWorkspace && !chat.workspace))
    return false
  if (!target) return !!chat.projectId
  if (!target.path || target.id === chat.projectId) return false
  const station = source.station
  if (station && source.profile.nativeSync && (!target.nativeId || target.device !== station.device))
    return false
  if (chat.workspace) return sameRoot(chat.workspace, target)
  if (chat.cwd !== target.path) return false
  return station
    ? target.device === station.device && !station.program.startsWith('ssh:')
    : !target.device && slotOf(chat.id) === slotOf(target.id)
}

export type ProjectBindings = {
  personalProjects: Project[]
  bindings: Record<string, { project: string; workspace: Workspace }>
  nativeLinks: Record<string, string>
}

// IDs survive device renames and reconnects. A path alone may identify an
// unlinked project only if it is unambiguous on the same device.
export function mergeProjects(
  source: Pick<Account, 'chats' | 'projects'>,
  saved: ProjectBindings,
  references: Snapshot['references'],
  nativeDevices: ReadonlySet<string>,
): Pick<Account, 'chats' | 'projects'> {
  const projects = new Map(saved.personalProjects.map((p) => [p.id, p]))
  for (const [id, record] of Object.entries(references ?? {})) {
    if (!id.startsWith('local-')) continue
    if (record.data && 'device' in record.data) projects.set(id, { ...record.data, id })
    else projects.delete(id)
  }

  const aliases = new Map<string, string>()
  const present = new Map(source.projects.map((p) => [p.id, p]))
  const byPath = new Map<string, Project | null>()
  const byId = new Map<string, Project | null>()
  for (const p of projects.values()) {
    if (p.nativeId || !p.device) continue
    const linked = saved.nativeLinks[p.id]
    if (linked && nativeDevices.has(p.device) && !present.has(linked)) {
      projects.delete(p.id)
      continue
    }
    const index = linked ? byId : byPath
    const key = linked || p.device + '\0' + p.path
    index.set(key, index.has(key) ? null : p)
  }
  for (const p of source.projects) {
    if (!p.device) continue
    const candidate =
      projects.get(p.id) ??
      (byId.has(p.id) ? byId.get(p.id) : p.path ? byPath.get(p.device + '\0' + p.path) : undefined)
    if (candidate && candidate.device === p.device && !projects.get(candidate.id)?.nativeId) {
      aliases.set(p.id, candidate.id)
      projects.set(candidate.id, { ...candidate, ...p, id: candidate.id, pinned: candidate.pinned })
    } else if (!references?.[p.id]) projects.set(p.id, p)
  }
  const chats = source.chats.map((h): Chat => {
    const prev = saved.bindings[h.id]
    if (prev?.workspace.kind === 'server') {
      const p = present.get(prev.project)
      const grouped = p && sameRoot(prev.workspace, p)
      return {
        ...h,
        projectId: grouped ? p.id : null,
        workspace: grouped ? prev.workspace : { ...prev.workspace, project: undefined },
      }
    }
    const nativeId = h.nativeProject ? 'local-' + h.nativeProject : ''
    const dest = projects.get(aliases.get(nativeId) ?? nativeId)
    // Keep a detached workspace even when a project is hidden or removed.
    // Never let a refreshed project assignment retarget a live conversation.
    if (prev && (!prev.project || (dest && !sameRoot(prev.workspace, dest)))) {
      const group = projects.get(prev.project)
      return {
        ...h,
        projectId: group && sameRoot(prev.workspace, group) ? group.id : null,
        workspace: prev.workspace,
      }
    }
    if (dest && h.nativeProject) {
      const projectId = dest.id
      if (!dest.path && prev?.workspace)
        return { ...h, projectId: prev.project, workspace: prev.workspace }
      return {
        ...h,
        projectId,
        ...(dest.path && dest.device
          ? {
              workspace: {
                kind: 'device' as const,
                id: dest.device,
                path: dest.path,
                project: { id: dest.nativeId ?? h.nativeProject, name: dest.name },
              },
            }
          : {}),
      }
    }
    if (h.nativeProject === '')
      return prev ? { ...h, projectId: null, workspace: { ...prev.workspace, project: undefined } } : h
    const ref = references?.[raw(h.id)]
    const id = ref ? (ref.data && 'project' in ref.data ? ref.data.project : null) : prev?.project
    const p = id ? projects.get(id) : undefined
    if (prev && (!p || !sameRoot(prev.workspace, p))) {
      return { ...h, projectId: null, workspace: { ...prev.workspace, project: undefined } }
    }
    return p?.device
      ? {
          ...h,
          projectId: p.id,
          workspace: {
            kind: 'device' as const,
            id: p.device,
            path: p.path,
            project: { id: p.id.replace(/^local-/, ''), name: p.name },
          },
        }
      : h
  })
  return {
    chats,
    projects: [...source.projects.filter((p) => !p.device), ...projects.values()],
  }
}
