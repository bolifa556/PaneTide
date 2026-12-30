import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useEffect, useRef, useState } from 'react'
import type { Chat } from '../types'
import type { AgentKind } from '../agents'

type Destination = { id: string; side: string }
type EventKind = 'approve' | 'answer' | 'done' | 'failed'

function dismiss(key: string) {
  void invoke('task_alert', { key, agent: '', event: 'dismiss' }).catch(() => {})
}

// Notification Center sees a random key, a built-in Agent name and an event
// category. All routing data lives only for this signed-in workspace.
export function useTaskAlerts(chats: Chat[], select: (id: string) => void) {
  const latest = useRef({ chats, select })
  latest.current = { chats, select }
  const targets = useRef(new Map<string, Destination>())
  const [destination, set] = useState<Destination>()
  useEffect(() => {
    const active = targets.current
    const subscription = listen<string>('panetide-open-task', ({ payload }) => {
      const target = active.get(payload)
      if (!target) return
      active.delete(payload)
      if (!latest.current.chats.some((h) => h.id === target.id && !h.archived)) return
      latest.current.select(target.id)
      set(target)
    })
    return () => {
      for (const key of active.keys()) dismiss(key)
      active.clear()
      void subscription.then((stop) => stop())
    }
  }, [])
  useEffect(() => {
    if (!targets.current.size) return
    const available = new Set(chats.filter((h) => !h.archived).map((h) => h.id))
    for (const [key, target] of targets.current)
      if (!available.has(target.id)) {
        targets.current.delete(key)
        dismiss(key)
      }
  }, [chats])
  function alert(id: string, side: string, agent: AgentKind, event: EventKind) {
    const active = targets.current
    let prior: string | undefined
    for (const [key, target] of active)
      if (target.id === id && target.side === side) {
        prior = key
        break
      }
    const key = prior ?? crypto.randomUUID()
    const target = { id, side }
    active.set(key, target)
    const discard = () => {
      if (active.get(key) === target) active.delete(key)
    }
    void invoke<boolean>('task_alert', { key, agent, event })
      .then((shown) => {
        if (!shown) discard()
      })
      .catch(discard)
  }
  function forget(id: string, side?: string) {
    for (const [key, target] of targets.current) {
      if (target.id !== id || (side !== undefined && side !== target.side)) continue
      targets.current.delete(key)
      dismiss(key)
    }
  }
  return {
    alert,
    destination,
    clear: () => set(undefined),
    forget,
    navigate: (target: Destination) => set({ ...target }),
  }
}
