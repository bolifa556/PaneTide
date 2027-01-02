import type { Command, Packet } from './room'
import type { Entry, TurnLog } from './turnLog'

type Result = 'completed' | 'failed' | 'unavailable'
type Request = {
  entry: Entry
  parts: string[]
  size: number
  promise: Promise<Result>
  finish: (result: Result) => void
}

// Only in-flight requests are held here. A completed read updates the
// original transcript entry so folding, reconnect and offline use agree.
export class ToolOutputs {
  private pending = new Map<string, Request>()
  clear() {
    for (const request of this.pending.values()) request.finish('failed')
  }
  read(e: Entry, send: (cmd: Command) => void): Promise<Result> {
    if (!e.turnId || !e.expandOutput || !['commandExecution', 'mcpToolCall'].includes(e.kind))
      return Promise.resolve('unavailable')
    for (const req of this.pending.values()) if (req.entry === e) return req.promise
    const requestId = crypto.randomUUID()
    let resolve!: (result: Result) => void
    const promise = new Promise<Result>((done) => {
      resolve = done
    })
    const finish = (result: Result) => {
      if (!this.pending.delete(requestId)) return
      clearTimeout(timer)
      resolve(result)
    }
    const timer = window.setTimeout(() => finish('failed'), 15000)
    this.pending.set(requestId, { entry: e, parts: [], size: 0, promise, finish })
    try {
      send({ op: 'itemOutput', requestId, turnId: e.turnId, itemId: e.id })
    } catch {
      finish('failed')
    }
    return promise
  }
  receive(p: Packet, log: TurnLog) {
    const r = p.requestId && this.pending.get(p.requestId)
    if (!r || p.turnId !== r.entry.turnId || p.id !== r.entry.id) return
    if (
      p.status === 'part' &&
      typeof p.text === 'string' &&
      p.text.length > 0 &&
      p.text.length <= 65536
    ) {
      r.size += p.text.length
      if (r.size > 64 * 1024 * 1024) return r.finish('failed')
      r.parts.push(p.text)
      return
    }
    if (p.status !== 'completed') return r.finish(p.status === 'unavailable' ? 'unavailable' : 'failed')
    const old = log.item(p.id)
    if (
      !old?.expandOutput ||
      old.status !== 'completed' ||
      old.turnId !== p.turnId ||
      old.kind !== r.entry.kind ||
      old.text !== r.entry.text ||
      old.toolInput !== r.entry.toolInput
    )
      return r.finish('unavailable')
    const entry = {
      ...old,
      type: 'item',
      output: r.parts.join(''),
      truncated: false,
      expandOutput: undefined,
    }
    log.apply(entry)
    r.finish('completed')
    return entry
  }
}
export type LoadOutput = (e: Entry) => Promise<Result>
