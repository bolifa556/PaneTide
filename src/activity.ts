import { useCallback, useEffect, useRef, useState } from 'react'
import { onServer, slotOf, raw } from './routes'
import type { Account } from './types'

export type Activity =
  'idle' | 'working' | 'waiting' | 'opening' | 'in-use' | 'failed' | 'closed' | 'offline' | 'unknown'

// Only the native footer, never the conversation body. Used for presentation only.
// Never probe attached sessions just to test whether they are idle.
export function footerPhase(footer: string): Activity | undefined {
  if (
    /would you like to (run|allow|proceed)|yes, proceed|allow once|waiting for (approval|your input)|是否(允许|运行)|等待(批准|确认)/i.test(
      footer,
    )
  )
    return 'waiting'
  if (
    /esc to (interrupt|cancel|stop)|[•◦]\s+(working|thinking|running)|正在(思考|执行)|按 esc (中断|停止)/i.test(
      footer,
    )
  )
    return 'working'
  if (/for agents|for commands|for shortcuts|查看快捷键|(?:^|\n)›\s+Ask Codex/i.test(footer))
    return 'idle'
}
export function useActivity(
  profile: Account,
  open: string[],
  retained: string[],
  active: string,
  enabled: boolean,
  mark: (id: string, unread: boolean) => void,
) {
  const [values, setValues] = useState<Record<string, Activity>>({})
  const latest = useRef<Record<string, Activity>>({})
  const focus = useRef(active)
  focus.current = active
  const set = useCallback(
    (id: string, phase: Activity) => {
      const previous = latest.current[id]
      if (phase === previous) return
      if (
        (previous === 'working' || previous === 'waiting') &&
        phase === 'idle' &&
        (focus.current !== id || document.hidden || !document.hasFocus())
      )
        mark(id, true)
      latest.current = { ...latest.current, [id]: phase }
      setValues(latest.current)
    },
    [mark],
  )
  useEffect(() => {
    const live = new Set(profile.chats.filter((c) => !c.archived).map((c) => c.id))
    const keys = Object.keys(latest.current)
    if (keys.some((k) => !live.has(k))) {
      latest.current = Object.fromEntries(Object.entries(latest.current).filter(([id]) => live.has(id)))
      setValues(latest.current)
    }
  }, [profile.chats])
  const visible = new Set([...open, ...retained])
  const detached = profile.chats
    .filter(
      (c) => !c.structured && !c.direct && !c.archived && c.agent === 'codex' && !visible.has(c.id),
    )
    .map((c) => c.id)
    .join(',')
  useEffect(() => {
    if (!enabled || !detached) return
    let live = true
    let timer = 0
    const ids = detached.split(',')
    const groups = new Map<string, string[]>()
    for (const id of ids) {
      const slot = slotOf(id)
      if (!groups.has(slot)) groups.set(slot, [])
      groups.get(slot)!.push(id)
    }
    const timers = new Map<string, number>()
    const lastFull = new Map<string, number>()
    async function check(slot: string, all: string[]) {
      const full = Date.now() - (lastFull.get(slot) ?? -Infinity) >= 75000
      const ids = full
        ? all
        : all.filter((id) => latest.current[id] === 'working' || latest.current[id] === 'waiting')
      if (full) lastFull.set(slot, Date.now())
      let delay = 75000
      try {
        const status = await onServer(slot)<Record<string, Activity | 'other' | 'detached'>>(
          'terminal_status',
          {
            ids: ids.map(raw),
          },
        )
        if (!live) return
        for (const id of ids) {
          const phase = status[raw(id)]
          if (phase === 'detached') {
            set(id, 'idle')
            continue
          }
          if (phase === 'other') {
            set(id, 'in-use')
            continue
          }
          if (phase === 'working' || phase === 'waiting') delay = 15000
          if (phase) set(id, phase)
          else if (latest.current[id]) set(id, 'closed')
        }
      } catch {
        /* SSH unavailable: never infer task completion. */
      }
      if (live)
        timers.set(
          slot,
          window.setTimeout(
            () => check(slot, all),
            Math.min(delay, Math.max(0, 75000 - (Date.now() - lastFull.get(slot)!))),
          ),
        )
    }
    timer = window.setTimeout(() => groups.forEach((list, slot) => void check(slot, list)), 1700)
    return () => {
      live = false
      clearTimeout(timer)
      timers.forEach((t) => clearTimeout(t))
    }
  }, [enabled, detached, set])
  return { values, set }
}
