import { createContext } from 'react'
import { preferences } from '../desktopStore'
import { raw, slotOf } from '../routes'

type Panels = { tabs: string[]; selected: string; open: boolean; expanded: boolean }
export type Place = {
  message?: string
  top: number
  turn?: string
  offset?: number
  unit?: number
  unitOffset?: number
}
type State = {
  panels?: Panels
  width?: number
  positions?: Record<string, Place>
  folds?: Record<string, boolean>
  marks?: string[]
  unread?: string[]
}
const prefix = (slot: string) => 'panetide.chat-view.' + JSON.stringify(slot) + '.'
const keyFor = (id: string) => prefix(slotOf(id)) + raw(id)
const live = new Map<string, ChatView>()
export function forgetChatView(id: string) {
  const key = keyFor(id)
  live.get(key)?.close(false)
  preferences.removeItem(key)
}
export function forgetServerViews(slot: string) {
  for (const key of new Set([...preferences.keys(), ...live.keys()])) {
    if (key.startsWith(prefix(slot))) {
      live.get(key)?.close(false)
      preferences.removeItem(key)
    }
  }
}

// UI metadata only. No text, agent replies, command lines, file names or image data.
export class ChatView {
  private key: string
  private state: State
  private timer?: ReturnType<typeof setTimeout>
  private dirty = false
  constructor(id: string) {
    this.key = keyFor(id)
    try {
      this.state = JSON.parse(preferences.getItem(this.key) ?? '{}') || {}
    } catch {
      this.state = {}
    }
  }
  mount() {
    live.set(this.key, this)
    const commit = () => this.commit()
    window.addEventListener('panetide:commit-views', commit)
    return () => {
      window.removeEventListener('panetide:commit-views', commit)
      this.close(true)
    }
  }
  close(save: boolean) {
    clearTimeout(this.timer)
    if (live.get(this.key) !== this) return
    if (save) this.commit()
    live.delete(this.key)
  }
  private commit() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.dirty || live.get(this.key) !== this) return
    this.dirty = false
    if (
      !this.state.width &&
      !this.state.panels &&
      !Object.keys(this.state.positions || {}).length &&
      !Object.keys(this.state.folds || {}).length &&
      !this.state.unread?.length &&
      !this.state.marks?.length
    )
      preferences.removeItem(this.key)
    else preferences.setItem(this.key, JSON.stringify(this.state))
  }
  private schedule() {
    this.dirty = true
    if (!this.timer) this.timer = setTimeout(() => this.commit(), 300)
  }
  get panels() {
    const p = this.state.panels
    return Array.isArray(p?.tabs) && p.tabs.every((v) => typeof v === 'string') ? p : undefined
  }
  panel(value: Panels) {
    const next = value.tabs.length ? value : undefined
    if (JSON.stringify(this.state.panels) === JSON.stringify(next)) return
    this.state.panels = next
    this.schedule()
  }
  get width() {
    return Math.max(30, Math.min(70, Number(this.state.width) || 47))
  }
  resize(value: number) {
    this.state.width = Number(value.toFixed(2))
    this.schedule()
  }
  read(room: string) {
    return this.state.positions?.[room]
  }
  position(room: string, place?: Place) {
    const positions = (this.state.positions ??= {})
    if (!place && !positions[room]) return
    delete positions[room]
    if (place) positions[room] = place
    const keys = Object.keys(positions)
    if (keys.length > 32) delete positions[keys.find((k) => k !== '')!]
    this.schedule()
  }
  marked(room: string, id: string) {
    return this.state.marks?.includes(JSON.stringify([room, id])) ?? false
  }
  bookmark(room: string, id: string) {
    const marks = (this.state.marks ??= [])
    const key = JSON.stringify([room, id])
    const i = marks.indexOf(key)
    if (i < 0) marks.push(key)
    else marks.splice(i, 1)
    this.schedule()
  }
  discard(room: string, removed: Set<string>) {
    this.position(room)
    const same = (key: string, fold = false) => {
      if (!key.startsWith('[' + JSON.stringify(room) + ',')) return false
      try {
        const id = JSON.parse(key)[1]
        return removed.has(fold ? id.slice(id.indexOf(':') + 1) : id)
      } catch {
        return true
      }
    }
    this.state.marks = this.state.marks?.filter((k) => !same(k))
    for (const k of Object.keys(this.state.folds || {})) if (same(k, true)) delete this.state.folds![k]
    this.schedule()
  }
  get unread() {
    return this.state.unread ?? []
  }
  markUnread(room: string, value: boolean) {
    const list = this.unread
    if (!room || list.includes(room) === value) return false
    this.state.unread = value ? [...list, room] : list.filter((k) => k !== room)
    this.schedule()
    return true
  }
  forgetRoom(room: string) {
    this.markUnread(room, false)
    if (this.state.positions) delete this.state.positions[room]
    const prefix = '[' + JSON.stringify(room) + ','
    this.state.marks = this.state.marks?.filter((k) => !k.startsWith(prefix))
    for (const k of Object.keys(this.state.folds || {}))
      if (k.startsWith(prefix)) delete this.state.folds![k]
    this.schedule()
  }
  isOpen(key: string) {
    return this.state.folds?.[key]
  }
  toggle(key: string, value: boolean) {
    const states = (this.state.folds ??= {})
    delete states[key]
    states[key] = value
    const keys = Object.keys(states)
    if (keys.length > 96) delete states[keys[0]]
    this.schedule()
  }
}
export const Folds = createContext<{
  view: ChatView
  room: string
  hit?: string
  output?: import('./toolOutput').LoadOutput
} | null>(null)
const units =
  '.pt-user, article :is(p,li,h1,h2,h3,h4,pre,table,blockquote), .pt-fold > button, .pt-code, .pt-images, .pt-app-card'
export function readingPlace(el: HTMLElement): Place {
  const rect = el.getBoundingClientRect()
  const y = rect.top + Math.min(64, rect.height / 5)
  // Only store a turn id, structural ordinal and offsets. No passage text.
  const point = document.elementFromPoint(rect.left + rect.width / 2, y)
  const turn = point?.closest<HTMLElement>('[data-pt-turn]')
  const top = el.scrollTop
  if (!turn || !el.contains(turn)) return { top }
  const offset = turn.getBoundingClientRect().top - rect.top
  const item = point?.closest<HTMLElement>(units)
  if (!item || !turn.contains(item)) return { top, turn: turn.dataset.ptTurn, offset }
  const unit = Array.prototype.indexOf.call(turn.querySelectorAll(units), item)
  return {
    top,
    message: turn.querySelector<HTMLElement>('[data-message]')?.dataset.message,
    turn: turn.dataset.ptTurn,
    offset,
    unit,
    unitOffset: item.getBoundingClientRect().top - rect.top,
  }
}
export function alignPlace(el: HTMLElement, place: Place) {
  if (!place.turn || place.offset == null) return
  const turn =
    el.querySelector<HTMLElement>('[data-pt-turn="' + CSS.escape(place.turn) + '"]') ??
    (place.message
      ? el
          .querySelector<HTMLElement>('[data-message="' + CSS.escape(place.message) + '"]')
          ?.closest<HTMLElement>('[data-pt-turn]')
      : undefined)
  if (!turn) return
  const item =
    place.unit != null && place.unit >= 0
      ? turn.querySelectorAll<HTMLElement>(units)[place.unit]
      : undefined
  const offset = item && place.unitOffset != null ? place.unitOffset : place.offset
  const delta = (item ?? turn).getBoundingClientRect().top - el.getBoundingClientRect().top - offset
  if (Math.abs(delta) > 0.75) el.scrollTop += delta
}
export function restorePlace(el: HTMLElement, place: Place) {
  el.scrollTop = place.top
  if (!place.turn || place.offset == null) return
  // Only adjust the initial layout. The browser resolves offscreen intrinsic
  // sizes after the first frame. A real scroll gesture always wins.
  let frame = 0,
    left = 3
  function stop() {
    cancelAnimationFrame(frame)
    for (const event of ['wheel', 'pointerdown', 'keydown', 'touchstart'])
      el.removeEventListener(event, stop)
  }
  for (const event of ['wheel', 'pointerdown', 'keydown', 'touchstart'])
    el.addEventListener(event, stop, { passive: true })
  const align = () => {
    if (!el.isConnected || !el.clientHeight) return stop()
    alignPlace(el, place)
    if (--left > 0) frame = requestAnimationFrame(align)
    else stop()
  }
  align()
  return stop
}
