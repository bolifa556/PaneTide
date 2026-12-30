import type { Connection } from './types'
import { useEffect, useRef, useState } from 'react'
import { onServer, slotOf, raw } from './routes'

// Track positive evidence only. A keypress, an attempted write, or a local
// resize cannot prove that a remote master is still usable.
export type TransportUpdate = { channels: string[]; attempt: number }
const streams = new Map<string, (attempt: number) => void>()
export function watchTransport(channel: string, apply: (attempt: number) => void) {
  streams.set(channel, apply)
  return () => streams.delete(channel)
}
export function routeTransport({ channels, attempt }: TransportUpdate) {
  for (const id of channels) streams.get(id)?.(attempt)
}

const inbound = new Map<string, number>()
export function noteTraffic(slot: string) {
  if (inbound.has(slot)) inbound.set(slot, Date.now())
}
export function monitor(slot: string) {
  inbound.set(slot, Date.now())
  return () => {
    inbound.delete(slot)
  }
}
export class HealthWindow {
  private checked = Date.now()
  private quiet = 0
  due(slot: string, reason: string, now = Date.now()) {
    if (reason === 'forced') return 0
    const recent = Math.max(this.checked, inbound.get(slot) || 0)
    if (reason === 'focus') return Math.max(0, recent + 12000 - now)
    // Back off for idle links, cap the longest gap, and never probe every
    // stream tick. Explicit loss and wake notifications bypass this window.
    return Math.max(0, Math.min(this.checked + 120000, recent + [25000, 50000, 90000][this.quiet]) - now)
  }
  observed(healthy: boolean) {
    this.checked = Date.now()
    this.quiet = healthy ? Math.min(2, this.quiet + 1) : 0
  }
}

type Route = { id: string; c: Connection }
type HealthOptions = {
  connections: Route[]
  hidden: boolean
  last: string | null
  busy: Set<string>
  lost: (id: string, route: string) => void
  resume: () => void
}
type Watched = {
  id: string
  route: string
  health: HealthWindow
  release: () => void
  checking: boolean
  due: boolean
}

// Keep one scheduler for the workspace. Changing a different connection
// must not discard a healthy link's idle backoff or its outstanding check.
export function useSshHealth(options: HealthOptions) {
  const current = useRef(options)
  current.current = options
  const reconcile = useRef<() => void>(() => {})
  useEffect(() => {
    const links = new Map<string, Watched>()
    let timer = 0
    const paused = () => current.current.hidden || document.hidden
    const schedule = () => {
      clearTimeout(timer)
      if (paused()) return
      let delay = Infinity
      for (const link of links.values()) {
        if (link.checking) continue
        if (link.due) {
          delay = 200
          break
        }
        delay = Math.min(delay, Math.max(1000, link.health.due(link.id, 'idle')))
      }
      if (Number.isFinite(delay)) timer = window.setTimeout(check, delay)
    }
    const check = (event?: Event) => {
      if (paused()) return
      const slot = event instanceof CustomEvent ? event.detail : undefined
      const reason = !event ? 'idle' : event.type === 'focus' ? 'focus' : 'forced'
      const { busy, last } = current.current
      const pending: Watched[] = []
      for (const link of links.values()) {
        if (link.checking || busy.has(link.id)) {
          link.due = false
          continue
        }
        if (typeof slot === 'string' && link.id !== slot) continue
        if (!link.due && link.health.due(link.id, reason) > 0) continue
        link.due = true
        if (link.id === last) pending.unshift(link)
        else pending.push(link)
      }
      for (const link of pending.slice(0, 3)) {
        const { id, route, health } = link
        link.checking = true
        link.due = false
        void onServer(id)<boolean | null>('ssh_alive')
          .then((ok) => {
            if (links.get(id) !== link || paused() || current.current.busy.has(id)) return
            health.observed(ok === true)
            if (ok === true) window.dispatchEvent(new CustomEvent('panetide:ssh-ready', { detail: id }))
            if (ok === false) current.current.lost(id, route)
          })
          .catch(() => health.observed(false))
          .finally(() => {
            link.checking = false
            if (links.get(id) === link) schedule()
          })
      }
      schedule()
    }
    reconcile.current = () => {
      const active = new Set<string>()
      for (const { id, c } of current.current.connections) {
        if (c.direct || c.station) continue
        active.add(id)
        const route = c.device.route
        const previous = links.get(id)
        if (previous?.route === route) continue
        previous?.release()
        links.set(id, {
          id,
          route,
          health: new HealthWindow(),
          release: monitor(id),
          checking: false,
          due: false,
        })
      }
      for (const [id, entry] of links)
        if (!active.has(id)) {
          entry.release()
          links.delete(id)
        }
      schedule()
    }
    const wake = (event: Event) => {
      if (paused()) return clearTimeout(timer)
      check(event)
      current.current.resume()
    }
    window.addEventListener('panetide:resume-connections', wake)
    window.addEventListener('panetide:ssh-check', check)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', check)
    window.addEventListener('online', wake)
    return () => {
      clearTimeout(timer)
      links.forEach((link) => link.release())
      links.clear()
      window.removeEventListener('panetide:resume-connections', wake)
      window.removeEventListener('panetide:ssh-check', check)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', check)
      window.removeEventListener('online', wake)
    }
  }, [])
  useEffect(() => reconcile.current(), [options.connections, options.hidden])
}

// Visibility checks drive the UI only. The native writer still checks the
// current owner again immediately before forwarding the user's input.
export function useNativeOccupation(id: string, observe: boolean) {
  const [lock, setLock] = useState('')
  useEffect(() => {
    if (!observe) {
      setLock('')
      return
    }
    let live = true,
      timer = 0,
      checking = false,
      stable = 0
    const check = async () => {
      if (!live || checking || document.hidden) return
      checking = true
      clearTimeout(timer)
      let problem = ''
      try {
        if (await onServer(slotOf(id))<boolean>('native_busy', { chat: raw(id) }))
          problem = 'Codex Desktop 正在使用此对话'
      } catch {
        problem = '暂时无法确认原生对话状态'
      }
      checking = false
      if (!live) return
      setLock(problem)
      stable = problem ? 0 : Math.min(4, stable + 1)
      timer = window.setTimeout(check, problem ? 1500 : [0, 4000, 8000, 16000, 30000][stable])
    }
    void check()
    window.addEventListener('focus', check)
    window.addEventListener('panetide:resume-connections', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      live = false
      clearTimeout(timer)
      window.removeEventListener('focus', check)
      window.removeEventListener('panetide:resume-connections', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [observe, id])
  return lock
}
