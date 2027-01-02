import type { Room } from './room'

// The UI owns rendering and the decoded transcript. Only the last deadline is
// allowed to ask the transport to relinquish an idle, recoverable session.
export const historyDelay = 3 * 60 * 60 * 1000
export const sessionDelay = 72 * 60 * 60 * 1000
const warmLimit = 10

export function mustKeep(room: Room) {
  return !!(
    room.busy ||
    room.approvals.size ||
    room.handoff ||
    room.launch ||
    room.control ||
    room.opening ||
    (room.phase === 'opening' && !room.modelWait) ||
    room.wakeLetter ||
    (room.transport && !room.quietIdle) ||
    room.stopping ||
    room.manualCompact ||
    room.queueRequest ||
    room.editing ||
    room.delivery.pending ||
    room.delivery.rows.length ||
    room.sending ||
    room.fetching ||
    room.retrying ||
    room.controls?.saving ||
    room.settings?.applying ||
    (room.modelWait && !room.quietIdle) ||
    room.planRequest ||
    Array.from(room.agents.values()).some((a) => a.busy)
  )
}
type Stage = 'visible' | 'busy' | 'restorable' | 'idle'
type Options = {
  stage: () => Stage
  park: () => void
  compact: () => void
  retire: () => boolean
}
type Row = {
  options: Options
  hiddenAt: number
  since: number
  stage: Stage
  parked: boolean
  compacted: boolean
  retired: boolean
}
export class Retention {
  private rows = new Map<object, Row>()
  private timer?: ReturnType<typeof setTimeout>
  private deadline = Infinity
  private armed = false
  // Changes are coalesced across all panels. Streaming a token in a running
  // conversation must not rebuild an ordered list or allocate another timer.
  track(owner: object, options: Options) {
    const stage = options.stage()
    const before = this.rows.get(owner)
    if (stage === 'visible') {
      this.forget(owner)
      return
    }
    if (before?.stage === stage) {
      before.options = options
      return
    }
    this.rows.set(owner, {
      options,
      stage,
      hiddenAt: before?.hiddenAt ?? Date.now(),
      since: Date.now(),
      parked: !!before?.parked,
      compacted: false,
      retired: false,
    })
    this.request()
  }
  forget(owner: object) {
    if (!this.rows.delete(owner)) return
    if (!this.rows.size) this.schedule(Infinity)
    else this.request()
  }
  private request() {
    if (this.armed) return
    this.armed = true
    queueMicrotask(() => {
      this.armed = false
      this.check()
    })
  }
  private schedule(at: number) {
    if (at === this.deadline) return
    clearTimeout(this.timer)
    this.deadline = at
    if (at !== Infinity)
      this.timer = setTimeout(
        () => {
          this.deadline = Infinity
          this.check()
        },
        Math.max(0, at - Date.now()),
      )
  }
  check = (pressure = false) => {
    const now = Date.now()
    let next = Infinity
    const idle: Row[] = []
    for (const [owner, row] of this.rows) {
      const state = row.options.stage()
      if (state === 'visible') {
        this.rows.delete(owner)
        continue
      }
      if (state !== row.stage) {
        row.stage = state
        row.since = now
        row.compacted = false
        row.retired = false
      }
      if (!row.parked) {
        const when = row.hiddenAt + historyDelay
        if (pressure || now >= when) {
          row.options.park()
          row.parked = true
        } else next = Math.min(next, when)
      }
      if (state !== 'busy' && !row.compacted) idle.push(row)
      if (state !== 'restorable' || row.retired) continue
      if (now - row.since >= sessionDelay) {
        row.retired = row.options.retire()
        if (!row.retired) row.since = now
      }
      if (!row.retired) next = Math.min(next, row.since + sessionDelay)
    }
    idle.sort((x, y) => x.since - y.since)
    for (const [i, row] of idle.entries()) {
      const when = row.since + historyDelay
      if (pressure || i < idle.length - warmLimit || when <= now) {
        if (!row.parked) {
          row.options.park()
          row.parked = true
        }
        row.options.compact()
        row.compacted = true
      } else next = Math.min(next, when)
    }
    this.schedule(next)
  }
  mount() {
    const trim = () => this.check(true)
    const wake = () => this.check()
    window.addEventListener('panetide:memory-pressure', trim)
    window.addEventListener('panetide-wake', wake)
    window.addEventListener('focus', wake)
    return () => {
      window.removeEventListener('panetide:memory-pressure', trim)
      window.removeEventListener('panetide-wake', wake)
      window.removeEventListener('focus', wake)
      this.rows.clear()
      this.schedule(Infinity)
    }
  }
}
