import type { Connection, Target, Probe, Scan, Chat } from './types'
import { onServer } from './routes'
import { loginApi } from './api'

// A direct connection has no account profile. Keep its terminal labels in
// memory only, and never call the managed history or account endpoints.
export function directApi(slot: string, target: Target) {
  const invoke = onServer(slot)
  return {
    ...loginApi(slot),
    detect: (_: string, options: Scan) => invoke<Probe>('direct_probe', { target, options }),
    enter: async (_: string, options: Scan): Promise<Connection> => {
      const { workspace, root, agents } = await invoke<Probe & { workspace: string }>('direct_open', {
        target,
        options,
      })
      const now = Date.now()
      const chat: Chat = {
        agent: options.kind,
        id: crypto.randomUUID(),
        projectId: null,
        name: agents[0].name,
        cwd: root,
        created: now,
        updated: now,
        direct: true,
      }
      return {
        direct: true,
        agent: options.kind,
        target: { ...target, root, codex: options.path!, launcher: '' },
        workspace,
        runtimeHome: root,
        hostHome: root,
        personalWorkspace: root,
        codexVersion: '',
        profile: {
          account: workspace,
          version: 1,
          projects: [],
          chats: [chat],
          devices: [],
          defaultWorkspace: root,
          instructions: '',
        },
        device: { name: '', workspace, platform: '', lastSeen: 0, id: slot, route: slot },
      }
    },
  }
}
