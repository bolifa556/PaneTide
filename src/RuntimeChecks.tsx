import { useRef, useState, useEffect, type ReactNode } from 'react'
import { CircleAlert, Check, LoaderCircle, RefreshCw } from 'lucide-react'
import { Tooltip } from 'radix-ui'
import type { Model } from './useWorkspace'
import { onServer } from './routes'
import { Arrow, FoldPanel } from './Disclosure'
import { SettingLine } from './SettingLine'

// One inspection per login and configuration, across transient reconnects. A cached result is
// available during render, so opening Settings never flashes a spinner.
type Entry = {
  key: string
  route: string
  pending: Promise<unknown>
  data?: unknown
  completed?: number
}
const cache = new WeakMap<object, Map<string, Entry>>()
export function inspectOnce<T>(
  owner: object,
  command: string,
  key: string,
  route: string,
  load: () => Promise<T>,
  maxAge = Infinity,
) {
  let entries = cache.get(owner)
  if (!entries) cache.set(owner, (entries = new Map()))
  const previous = entries.get(command)
  if (
    previous?.key === key &&
    (previous.completed != null ? Date.now() - previous.completed < maxAge : previous.route === route)
  )
    return previous.pending as Promise<T>
  const pending = load()
  const current: Entry = { key, route, pending }
  entries.set(command, current)
  pending.then(
    (data) => {
      current.data = data
      current.completed = Date.now()
    },
    () => {
      if (entries.get(command) === current) entries.delete(command)
    },
  )
  return pending
}
export function useInspection<T>(m: Model, command: string, context = '') {
  const owner = m.servers.inspectionOwner(m.scope, m.c)
  const route = m.c.device.route
  const key = JSON.stringify([command, context, m.c.target.launcher, m.c.agent, m.c.codexVersion])
  const scope = m.scope
  const [generation, refresh] = useState(0)
  const [result, set] = useState<{
    owner: object
    key: string
    error?: string
    data?: T
    refreshing?: boolean
  }>()
  const saved = cache.get(owner)?.get(command)
  const entry = saved?.key === key ? saved : undefined
  useEffect(() => {
    let live = true
    if (entry?.data !== undefined) return
    const pending = inspectOnce(owner, command, key, route, () => onServer(scope)<T>(command))
    pending.then(
      (data) => {
        if (live && cache.get(owner)?.get(command)?.pending === pending) set({ owner, key, data })
      },
      (e) => {
        if (live && !cache.get(owner)?.has(command)) set({ owner, key, error: String(e) })
      },
    )
    return () => {
      live = false
    }
  }, [owner, key, generation, command, scope, route])
  const value =
    result?.owner === owner && result.key === key
      ? result
      : { data: entry?.data as T | undefined, error: undefined, refreshing: false }
  return {
    data: value.data,
    error: value.error,
    refreshing: !!value.refreshing,
    refresh: () => {
      if (value.refreshing) return
      cache.get(owner)?.delete(command)
      set({ owner, key, data: value.data, refreshing: true })
      refresh((n) => n + 1)
    },
  }
}
export function clearInspection(m: Model) {
  cache.delete(m.servers.inspectionOwner(m.scope, m.c))
}
export function Explain({
  label,
  children,
  disabled = false,
}: {
  label: string
  children: ReactNode
  disabled?: boolean
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  type Position = { side: 'left' | 'right' | 'top' | 'bottom'; gap: number }
  const [position, setPosition] = useState<Position>({ side: 'right', gap: 6 })
  function place() {
    const el = trigger.current
    const menu = el?.closest('.menu')
    if (!menu || !el) return
    // Offset the trigger to the edge of the popover itself. Simply raising
    // z-index still covers the action when the tooltip flips to the left.
    const box = menu.getBoundingClientRect(),
      icon = el.getBoundingClientRect()
    const margin = 10,
      width = 280 + margin + 12
    if (box.left >= width) setPosition({ side: 'left', gap: icon.left - box.left + margin })
    else if (innerWidth - box.right >= width)
      setPosition({ side: 'right', gap: box.right - icon.right + margin })
    else if (box.top > innerHeight - box.bottom)
      setPosition({ side: 'top', gap: icon.top - box.top + margin })
    else setPosition({ side: 'bottom', gap: box.bottom - icon.bottom + margin })
  }
  function show(next: boolean) {
    if (next) place()
    setOpen(next)
  }
  useEffect(() => {
    if (!open || !trigger.current?.closest('.menu')) return
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open])
  return (
    <Tooltip.Provider delayDuration={250}>
      <Tooltip.Root open={open} onOpenChange={show}>
        <Tooltip.Trigger asChild>
          <button
            type="button"
            disabled={disabled}
            ref={trigger}
            className="check-help"
            aria-label={label + '说明'}
            onFocus={(e) => {
              // WebKit scrolls a newly focused control into view. Open after that
              // scroll so Radix doesn't immediately dismiss keyboard help.
              const trigger = e.currentTarget
              if (trigger.matches(':active')) return
              e.preventDefault()
              requestAnimationFrame(() => {
                if (trigger === document.activeElement) show(true)
              })
            }}
          >
            <CircleAlert />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className="check-tip"
            side={position.side}
            align="center"
            sideOffset={position.gap}
            collisionPadding={12}
          >
            {children}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  )
}
export function Result({ ok, failed }: { ok: boolean; failed?: string }) {
  return (
    <div className="test-result" role="status">
      {ok ? (
        <span className="passed">
          <Check />
          已就绪
        </span>
      ) : failed ? (
        <span className="danger">{failed}</span>
      ) : (
        <LoaderCircle className="spin" aria-label="检测中" />
      )}
    </div>
  )
}

// A full-row hit target with separate, non-nested buttons for help and retry.
export function RuntimePanel({
  help,
  tip,
  expanded,
  toggle,
  refresh,
  pending,
  details,
  children,
}: {
  help: ReactNode
  tip?: ReactNode
  expanded: boolean
  toggle: () => void
  refresh?: () => void
  pending?: boolean
  details?: ReactNode
  children: ReactNode
}) {
  const open = !!details && expanded
  const header = (
    <SettingLine
      name={
        <span className="check-name">
          {details ? (
            <button
              className="inspect-runtime fold-trigger"
              type="button"
              aria-expanded={open}
              onClick={toggle}
            >
              环境状态
            </button>
          ) : (
            '环境状态'
          )}
          <Explain label="环境状态">{help}</Explain>
        </span>
      }
      tip={tip}
    >
      {children}
      {refresh && (open || !details) && (
        <button
          type="button"
          className="icon small runtime-recheck"
          aria-label="重新检测"
          data-hint="重新检测"
          disabled={pending}
          onClick={refresh}
        >
          <RefreshCw className={pending ? 'spin' : undefined} />
        </button>
      )}
      {details && <Arrow open={open} />}
    </SettingLine>
  )
  if (!details) return header
  return (
    <div className="runtime-section">
      <FoldPanel className="runtime-panel" open={open} header={header}>
        <div className="runtime-more">{details}</div>
      </FoldPanel>
    </div>
  )
}
