import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { Agent, Candidate, Connection, Project } from './types'
import { protocol } from './agents'
export type Program = Candidate & { key: string }
export type Machine = {
  id: string
  name: string
  platform: string
  cpu: string
  agents: Program[]
  shareAgents: boolean
  capabilities: string[]
  personal?: boolean
  online?: boolean
  directEnabled?: boolean
  transport?: 'WebRTC' | 'QUIC'
  path?: string
  latency?: number
  viaServer?: string
}
export type DirectPlan = {
  key: string
  mailbox: string
  dial: boolean
  invitation: boolean
  automatic?: boolean
}
export type PairState = {
  dialFailed?: boolean
  direct?: boolean
  mode: 'offer' | 'join'
  code: string
  expires: number
  name?: string
  notice?: string
  waiting?: boolean
}
export type Snapshot = {
  choices?: import('./sharedChoices').Choices
  references?: Record<string, { data: Project | { project: string } | null }>
  username?: string
  privateNetwork?: boolean
  transit?: boolean
  noRelay?: string[]
  local: Machine
  directory: string
  runtimeDirectory?: string
  instructions: string | null
  modified: number
  peers: Machine[]
  direct?: DirectPlan[]
  pairing?: PairState
  network?: {
    installed: boolean
    version: string
    running: boolean
    public?: boolean
    relay?: string | null
    error?: string | null
  }
}
type Edit =
  | import('./sharedChoices').Preferences
  | { type: 'reference'; id: string; data: Project | { project: string } | null }
  | { type: 'network'; private: boolean }
  | { type: 'transit'; enabled: boolean }
  | { type: 'serverRelay'; id: string; enabled: boolean }
  | { type: 'rename' | 'directory'; value: string }
  | { type: 'share'; enabled: boolean }
  | { type: 'program'; kind: Agent; path: string }
  | { type: 'removeProgram'; key: string }
  | { type: 'scan' }
  | { type: 'instructions'; text: string; expected: number }

export function useStations() {
  const [snapshot, set] = useState<Snapshot>()
  const direct = useRef<typeof import('./peerDirect') | null>(null)
  useEffect(() => {
    let live = true
    const plans = snapshot?.direct ?? []
    if (direct.current) direct.current.reconcile(plans)
    else if (plans.length)
      void import('./peerDirect')
        .then((adapter) => {
          if (live) {
            direct.current = adapter
            adapter.reconcile(plans)
          }
        })
        .catch(() => {
          if (live) fail('无法加载跨网直连组件')
        })
    return () => {
      live = false
    }
  }, [snapshot?.direct])
  const [detail, inspect] = useState<string | null>(null)
  const [error, fail] = useState('')
  const seq = useRef(0)
  // Merge bursts of device events. A mutation during a read still gets a fresh snapshot.
  const pending = useRef<Promise<void> | null>(null)
  const refresh = useCallback(() => {
    seq.current++
    if (!pending.current) {
      pending.current = Promise.resolve().then(async () => {
        let n: number
        do {
          n = seq.current
          try {
            const info = await invoke<Snapshot>('station_snapshot')
            if (n === seq.current) {
              set(info)
              fail('')
            }
          } catch (e) {
            if (n === seq.current) fail(String(e))
          }
        } while (n !== seq.current)
        pending.current = null
      })
    }
    return pending.current
  }, [])
  useEffect(() => {
    const stop = listen('station-change', () => void refresh())
    let timer = 0
    const changed = () => {
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        direct.current?.refreshNetwork()
        void refresh()
      }, 650)
    }
    const off = listen('station-network-change', changed)
    window.addEventListener('online', changed)
    void refresh()
    return () => {
      seq.current++
      clearTimeout(timer)
      window.removeEventListener('online', changed)
      void off.then((fn) => fn())
      void stop.then((fn) => fn())
    }
  }, [refresh])
  const change = async (change: Edit) => {
    await invoke('station_edit', { change })
    await refresh()
  }
  const list = snapshot ? [{ ...snapshot.local, online: true }, ...snapshot.peers] : []
  return { snapshot, list, detail, inspect, error, change, refresh }
}
export const platformName = (os: string) =>
  ({ macos: 'macOS', linux: 'Linux', windows: 'Windows' })[os] || os
export const stationLabel = (device: Machine, agent: Program) => device.name + ' · ' + agent.name
export function deviceConnection(
  device: Machine,
  agent: Program,
  root: string,
  id: string,
  chatId: string = crypto.randomUUID(),
): Connection {
  const now = Date.now()
  return {
    station: { device: device.id, program: agent.key },
    direct: true,
    agent: agent.kind,
    target: {
      user: '',
      host: stationLabel(device, agent),
      alias: '',
      port: 0,
      identity: '',
      root,
      launcher: '',
      codex: agent.path || '',
    },
    workspace: device.name,
    runtimeHome: root,
    hostHome: root,
    personalWorkspace: root,
    codexVersion: agent.version,
    profile: {
      account: '',
      version: 1,
      chats: [
        {
          direct: true,
          structured: protocol(agent.kind) !== 'terminal',
          id: chatId,
          agent: agent.kind,
          projectId: null,
          name: protocol(agent.kind) === 'terminal' ? agent.name : '新对话',
          cwd: root,
          created: now,
          updated: now,
        },
      ],
      instructions: '',
      projects: [],
      devices: [],
      defaultWorkspace: root,
    },
    device: {
      name: device.name,
      workspace: device.name,
      platform: device.platform,
      lastSeen: now,
      id: device.id,
      route: id,
    },
  }
}
