import { retainedRefs } from './mentions'
import type { ContextRef } from './controls'
import type { PendingFile } from '../drafts'

// Every request belongs to one room and one send attempt. Only an explicit
// resume may release a paused queue. A missing receipt never means retry.
export type Letter = {
  id: string
  text: string
  files: PendingFile[]
  state: 'queued' | 'sending' | 'paused' | 'failed' | 'uncertain'
  expectedTurnId?: string
  problem?: string
  refs?: ContextRef[]
  quote?: string
  source?: string
  revision?: string
  origin?: { id: string; title: string; source: string }
}
export function deliveredText(text: string, origin?: Letter['origin']) {
  return origin ? '来自「' + origin.title.replace(/[\r\n]/g, ' ') + '」的消息\n\n' + text : text
}
export type SendContext = {
  ready: boolean
  busy: boolean
  turn?: string
  blocked: boolean
  steer: boolean
}
export class Delivery {
  rows: Letter[] = []
  pending?: Letter
  private waitingForStart = false
  constructor(private readonly changed: () => void) {}
  restore(rows: Letter[]) {
    this.rows = rows
      .filter((m) => !m.origin)
      .map((m) => ({
        ...m,
        expectedTurnId: undefined,
        ...(m.files.some((f) => f.missing) && { problem: '附件缺失，请移除或重新添加' }),
        state:
          m.state === 'sending'
            ? 'uncertain'
            : m.files.some((f) => f.missing)
              ? 'failed'
              : m.state === 'queued'
                ? 'paused'
                : m.state,
      }))
  }
  add(
    text: string,
    files: PendingFile[],
    expectedTurnId?: string,
    quote?: string,
    source?: string,
    refs?: ContextRef[],
    origin?: Letter['origin'],
  ) {
    if (!text.trim() && !files.length && !refs?.length) return
    const row: Letter = {
      id: origin?.id ?? crypto.randomUUID(),
      origin,
      text,
      files,
      refs,
      state: 'queued',
      expectedTurnId,
      quote,
      source: quote ? source : undefined,
    }
    if (expectedTurnId) {
      const after = this.rows.findIndex((m) => m.state !== 'sending' && !m.expectedTurnId)
      this.rows.splice(after < 0 ? this.rows.length : after, 0, row)
    } else this.rows.push(row)
    this.changed()
    return row
  }
  // Record an explicit edit before the native rollback. On disconnect
  // restore only a paused copy. Never replay a destructive edit automatically.
  beginRevision(
    text: string,
    files: PendingFile[],
    context?: Pick<Letter, 'refs' | 'quote' | 'source'>,
  ) {
    if (this.rows.length || this.pending || this.waitingForStart) return
    const m: Letter = { id: crypto.randomUUID(), text, files, ...context, state: 'sending' }
    this.pending = m
    this.rows.push(m)
    this.changed()
    return m
  }
  // The edit belongs to the letter, not to a mounted textarea. Hiding a
  // queue or switching a tab must never send the text under revision.
  edit(id: string, value?: string) {
    const row = this.rows.find((m) => m.id === id)
    if (!row || row.origin || row.state === 'sending') return
    row.revision = value
    this.changed()
  }
  update(id: string, text: string) {
    const row = this.rows.find((m) => m.id === id)
    if (
      !row ||
      row.origin ||
      row.state === 'sending' ||
      (!row.files.length && !row.refs?.length && !text.trim())
    )
      return
    if (row.state === 'uncertain' && row.text !== text) {
      row.state = 'paused'
      row.id = crypto.randomUUID()
      row.problem = '内容已修改，原消息发送结果待确认'
    }
    row.refs = row.refs && retainedRefs(row.refs, text)
    row.text = text
    row.revision = undefined
    this.changed()
  }
  remove(id: string) {
    this.rows = this.rows.filter((m) => m.id !== id || m.state === 'sending')
    this.changed()
  }
  move(id: string, to: number) {
    const from = this.rows.findIndex((m) => m.id === id)
    if (
      from < 0 ||
      !this.rows[to] ||
      this.rows[from].state !== 'queued' ||
      this.rows[to].state !== 'queued' ||
      this.rows[from].expectedTurnId !== this.rows[to].expectedTurnId
    )
      return
    this.rows.splice(to, 0, ...this.rows.splice(from, 1))
    this.changed()
  }
  removeMissing(id: string) {
    const row = this.rows.find((m) => m.id === id)
    if (!row || row.state === 'sending') return
    row.files = row.files.filter((f) => !f.missing)
    row.problem = undefined
    this.changed()
  }
  prioritize(id: string, turn: string) {
    const row = this.rows.find((m) => m.id === id)
    if (
      !turn ||
      row?.origin ||
      this.pending ||
      !row ||
      row.state !== 'queued' ||
      row.revision !== undefined ||
      (row.expectedTurnId && row.expectedTurnId !== turn) ||
      row.files.some((f) => f.missing)
    )
      return
    row.expectedTurnId = turn
    this.rows.splice(this.rows.indexOf(row), 1)
    this.rows.unshift(row)
    this.changed()
  }
  resume(id: string) {
    const row = this.rows.find((m) => m.id === id)
    if (
      !row ||
      row.origin ||
      row.state === 'sending' ||
      row.revision !== undefined ||
      row.files.some((f) => f.missing) ||
      (!row.text.trim() && !row.files.length && !row.refs?.length)
    )
      return
    // A resume button applies only to that row, even after a restart.
    row.id = crypto.randomUUID()
    row.state = 'queued'
    row.problem = row.expectedTurnId = undefined
    this.rows.splice(this.rows.indexOf(row), 1)
    this.rows.splice(this.pending ? 1 : 0, 0, row)
    this.changed()
  }
  started() {
    this.waitingForStart = false
  }
  finish(ok: boolean, turnId?: string) {
    this.started()
    if (ok && turnId)
      for (const m of this.rows) {
        if (m.state === 'queued' && m.expectedTurnId === turnId) m.expectedTurnId = undefined
      }
    if (!ok) this.pause()
  }
  pause() {
    let any = false
    for (const m of this.rows)
      if (m.state === 'queued') {
        m.state = 'paused'
        m.expectedTurnId = undefined
        any = true
      }
    if (any) this.changed()
  }
  // A steering-capable ACP acknowledges prompts only at completion. Release
  // the writer but keep the input in the existing draft journal until then.
  submitted(id: string) {
    if (this.pending?.id === id) this.pending = undefined
  }
  detach() {
    this.started()
    for (const m of this.rows) if (m.state === 'sending') this.fail(m.id, '请先核对对话记录', true)
    this.pause()
  }
  // A replayed native item can confirm a previous attempt even if its RPC
  // response was lost. Never consume a revision or release the next letter.
  reconcile(id: string | undefined) {
    if (!id) return
    const item = this.rows.find((row) => row.id === id && row.state === 'uncertain')
    if (!item) return
    if (item.revision !== undefined) {
      item.id = crypto.randomUUID()
      item.state = 'paused'
      item.problem = '原消息已收到，编辑内容尚未发送'
    } else this.rows.splice(this.rows.indexOf(item), 1)
    this.changed()
  }
  accepted(id: string | undefined, awaitStart = false) {
    const m = this.rows.find((row) => row.id === id && row.state === 'sending')
    if (!m) {
      this.reconcile(id)
      return false
    }
    if (m === this.pending) this.pending = undefined
    this.waitingForStart = awaitStart && !m.expectedTurnId
    this.rows = this.rows.filter((row) => row !== m)
    this.changed()
    return true
  }
  recallUpload(id: string, hasGoal = false) {
    const row = this.pending
    if (
      !row ||
      id !== row.id ||
      (!row.files.length && !row.refs?.length && !hasGoal) ||
      this.rows.length !== 1 ||
      row.expectedTurnId
    )
      return
    this.pending = undefined
    this.rows = []
    return row
  }
  fail(id: string | undefined, problem: string, unknown = false) {
    const m = this.rows.find((row) => row.id === id && row.state === 'sending')
    if (!m) return
    m.state = unknown ? 'uncertain' : 'failed'
    m.problem = problem
    if (m === this.pending) this.pending = undefined
    this.pause()
    this.changed()
  }
  take(ctx: SendContext) {
    const m = ctx.busy && ctx.steer ? this.rows.find((row) => row.state !== 'sending') : this.rows[0]
    if (
      !m ||
      m.revision !== undefined ||
      m.files.some((f) => f.missing) ||
      this.pending ||
      this.waitingForStart ||
      m.state !== 'queued' ||
      !ctx.ready ||
      ctx.blocked
    )
      return
    if (m.expectedTurnId) {
      if (!ctx.steer || !ctx.busy || ctx.turn !== m.expectedTurnId) {
        m.state = 'paused'
        m.problem = '原任务已结束'
        this.changed()
        return
      }
    } else if (ctx.busy) return
    this.pending = m
    m.state = 'sending'
    this.changed()
    return m
  }
}
