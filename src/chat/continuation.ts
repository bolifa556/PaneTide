import { deliveredText } from './delivery'
import {
  digest,
  isNativeSummary,
  mediaFor,
  portableHistory,
  withText,
  type Message,
} from './nativeContext'
import type { Chat, Connection, NativeBinding, Transfer, Workspace } from '../types'
import type { ProgramOption } from '../newChat'
import { protocol } from '../agents'
import { raw, slotOf, wireSlot } from '../routes'
import { serverIdentity } from '../workspaceMoves'
import { reconcileAcp } from './recent'
import { TurnLog, type Block, type Entry } from './turnLog'
import {
  savedImage,
  storedAttachment,
  historyBlocks,
  historyKey,
  saveHistory,
  storedBlocks,
} from './library'

export const conflict = '原生会话已变化，请转换为新对话。'
export const missing = '原生会话不可用，无法在原对话中切换。请转换为新对话。'
export function transferOf(chat: Chat) {
  const t = chat.transfer
  return t && 'sessions' in t && Array.isArray(t.sessions) && raw(chat.id) === t.root ? t : undefined
}
export function programKey(a: ProgramOption) {
  if (a.type === 'device')
    return a.program.key.startsWith('ssh:')
      ? a.program.key
      : 'device:' + a.device.id + ':' + a.program.key
  return 'ssh:' + (a.instance || a.server.c.instance || a.key)
}
export function bindingKey(
  chat: Pick<Chat, 'agent' | 'instance'>,
  c: Pick<Connection, 'station' | 'instance'>,
) {
  const d = c.station
  if (d) return d.program.startsWith('ssh:') ? d.program : 'device:' + d.device + ':' + d.program
  return 'ssh:' + (chat.instance || c.instance || chat.agent)
}
export function runtimeId(h: Chat) {
  return h.runtimeId || h.id
}
export function sourceWorkspace(h: Chat, c: Connection): Workspace {
  if (h.workspace) return h.workspace
  if (h.linkedWorkspace || !h.cwd) throw Error('请先恢复原工作区')
  if (c.station) {
    if (c.station.program.startsWith('ssh:')) throw Error('请直接连接工作区所在服务器')
    return { kind: 'device', id: c.station.device, path: h.cwd }
  }
  return { kind: 'server', id: wireSlot(slotOf(h.id)), identity: serverIdentity(c), path: h.cwd }
}
export function resolveWorkspace(
  workspace: Workspace | undefined,
  connections: { id: string; c: Connection }[],
) {
  if (workspace?.kind === 'server') {
    const owner = connections.find((s) => !s.c.direct && serverIdentity(s.c) === workspace.identity)
    if (owner) return { ...workspace, id: wireSlot(owner.id) }
  }
  return workspace
}
export function canAccess(a: ProgramOption, w?: Workspace, localId?: string) {
  if (protocol(a.kind) === 'terminal' || (a.type === 'server' && a.server.c.direct))
    return '此 Agent 不支持结构化对话'
  if (!w) return '原工作区不可用'
  if (
    a.type === 'device' &&
    a.device.id !== localId &&
    (w.kind !== 'device' || (w.id !== localId && w.id !== a.device.id))
  )
    return '此 Agent 无法访问原工作区'
  return ''
}
// Only the original list row is visible. Older clients and disconnected
// devices cannot accidentally promote an internal execution into a new chat.
export function projectTransfers(chats: Chat[], connections: { id: string; c: Connection }[]) {
  const rows = new Map(chats.map((h) => [raw(h.id), h]))
  return chats.flatMap((h): Chat[] => {
    if (!h.transfer) return [h]
    const t = transferOf(h)
    if (!t) return h.transfer.root === raw(h.id) ? [{ ...h, missingRuntime: true }] : []
    const active = t.sessions.find((b) => b.id === t.active)
    const run = rows.get(t.active)
    if (
      !active ||
      !run ||
      (run.archived && !h.archived) ||
      run.transfer?.root !== t.root ||
      run.agent !== active.agent
    )
      return [{ ...h, missingRuntime: true }]
    const conn = connections.find((c) => c.id === slotOf(run.id))?.c
    if (conn && bindingKey(run, conn) !== active.key) return [{ ...h, missingRuntime: true }]
    const workspace = resolveWorkspace(
      t.active === t.root && !t.source ? h.workspace : t.workspace || h.workspace,
      connections,
    )
    return [
      {
        ...h,
        agent: run.agent,
        runtimeId: run.id,
        instance: run.instance,
        thread: run.thread,
        workspace,
        linkedWorkspace: !!workspace,
      },
    ]
  })
}

function answer(items: Entry[]) {
  return [...items]
    .reverse()
    .find((e) => e.kind === 'agentMessage' && e.phase !== 'commentary' && e.text?.trim())
}
export async function checkpoint(binding: NativeBinding, blocks: Block[], root: string) {
  const own = blocks.filter((b) =>
    b.items.some((e) => e.kind === 'userMessage' && (e.runtime || root) === binding.id),
  )
  const last = own.at(-1)
  if (!last) return binding
  const q = last.items.find((e) => e.kind === 'userMessage')
  const a = answer(last.items)
  const lastQuestion =
    q?.origin || q?.refs?.length || q?.attachments?.length ? undefined : await digest(q?.text)
  return {
    ...binding,
    started: true,
    after: last.id,
    lastReply: await digest(a?.text),
    lastMessage: a?.nativeMessage,
    lastQuestion,
    replies: own.filter((b) => answer(b.items)).length,
  }
}
export function increment(blocks: Block[], b: NativeBinding) {
  if (!b.after) return blocks
  const cursor = blocks.findIndex((v) => v.id === b.after)
  if (cursor < 0) throw Error(conflict)
  return blocks.slice(cursor + 1)
}
// Codex manual compaction is a standalone native turn. It has no
// submitted prompt and must never be compared as a changed answer.
function lastExchange(rows: Block[]) {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!rows[i].items.every((e) => e.kind === 'contextCompaction' || e.kind === 'turnEnd'))
      return rows[i]
  }
}
export async function confirmHead(b: NativeBinding, observed: TurnLog) {
  if (!b.started) {
    if (observed.size) throw Error(conflict)
    return
  }
  if (!observed.size) throw Error(missing)
  const last = lastExchange(observed.blocks)
  if (!last) throw Error(missing)
  if (b.agent === 'codex' && b.after !== last.id) throw Error(conflict)
  const a = answer(last.items)
  const hash = await digest(a?.text)
  if (b.lastReply ? hash !== b.lastReply : b.agent !== 'codex') throw Error(conflict)
  if (b.agent !== 'codex') {
    // Qoder CN may omit the first prompt while replaying its answer. Check
    // every independent signal available, including repeated identical replies.
    const question = last.items.find((e) => e.kind === 'userMessage')
    if (b.lastQuestion && question && (await digest(question.text)) !== b.lastQuestion)
      throw Error(conflict)
    if (b.lastMessage && a?.nativeMessage && b.lastMessage !== a.nativeMessage) throw Error(conflict)
    if (b.replies != null && observed.blocks.filter((row) => answer(row.items)).length !== b.replies)
      throw Error(conflict)
  }
}
export async function verifyReplay(b: NativeBinding, blocks: Block[], root: string, actual: Block[]) {
  const expected = blocks.filter((row) =>
    row.items.some((e) => e.kind === 'userMessage' && (e.runtime || root) === b.id),
  )
  const observed = actual.filter((row) =>
    row.items.some((e) => ['userMessage', 'agentMessage'].includes(e.kind)),
  )
  if (observed.length > expected.length) throw Error(conflict)
  const start = expected.length - observed.length
  const normalize = (s?: string) => s?.trim().replace(/\r\n/g, '\n')
  const answers = (items: Entry[]) =>
    items
      .filter(
        (e) =>
          e.kind === 'agentMessage' &&
          e.phase !== 'commentary' &&
          !e.delegated &&
          !e.prompts?.length &&
          e.text?.trim(),
      )
      .map((e) => normalize(e.text))
      .join('\n\n')
  for (let i = 0; i < observed.length; i++) {
    const want = expected[start + i],
      got = observed[i]
    if (b.agent === 'codex' && want.id !== got.id) throw Error(conflict)
    const inputs = want.items.filter((e) => e.kind === 'userMessage')
    const replies = got.items.filter((e) => e.kind === 'userMessage')
    // A provider can omit a single original question. Never accept a
    // partial or reordered sequence of same-turn steering messages.
    if (inputs.length !== replies.length && (b.agent === 'codex' || replies.length || inputs.length > 1))
      throw Error(conflict)
    for (const [index, other] of replies.entries()) {
      const q = inputs[index]
      if (!q || (q.nativeMessage && other.nativeMessage && q.nativeMessage !== other.nativeMessage))
        throw Error(conflict)
      if (b.agent === 'codex' && q.id !== other.id) throw Error(conflict)
      if (q.nativeInput && other.nativeInput && q.nativeInput !== other.nativeInput)
        throw Error(conflict)
      if (q.nativeMedia && other.nativeMedia) {
        if (
          q.nativeMedia.length !== other.nativeMedia.length ||
          q.nativeMedia.some((value, i) => {
            const current = other.nativeMedia![i]
            return (
              value &&
              current &&
              value.split(':', 1)[0] === current.split(':', 1)[0] &&
              value !== current
            )
          })
        )
          throw Error(conflict)
      } else if (b.agent === 'codex' && (q.images?.length || 0) !== (other.images?.length || 0))
        throw Error(conflict)
      if (
        other.attachments?.length &&
        JSON.stringify(q.attachments) !== JSON.stringify(other.attachments)
      )
        throw Error(conflict)
      if (other.refs?.length && JSON.stringify(q.refs) !== JSON.stringify(other.refs))
        throw Error(conflict)
      const expectedText = normalize(deliveredText(q.text, q.origin)) || ''
      const returnedText = normalize(other.text) || ''
      if (
        expectedText !== returnedText &&
        !(q.origin && other.origin?.id === q.origin.id && returnedText === normalize(q.text))
      ) {
        if (!q.nativeInput || (await digest(returnedText)) !== q.nativeInput) throw Error(conflict)
      }
    }
    if (answers(want.items) !== answers(got.items)) throw Error(conflict)
  }
}
export function through(blocks: Block[], turn?: string | null) {
  if (turn === null) return []
  if (!turn) return blocks
  // The first visible turn can have an unloaded predecessor. An explicit
  // exclusive boundary keeps editing available at that page edge.
  const before = turn.startsWith('before:')
  const target = before ? turn.slice(7) : turn
  const end = blocks.findIndex((b) => b.id === target)
  if (end < 0) throw Error('分支起点已发生变化，请重新选择')
  return blocks.slice(0, before ? end : end + 1)
}
export type ImportContext = { token: string; items: Message[]; reference?: string }
// Both desktop and peer channels accept one UTF-8 JSON line up to 1 MiB.
// Account for JSON escaping and the actual new request, including attachments.
// This is only the provider input. Disk history and its read-only link are complete.
const utf8 = new TextEncoder()
const bytes = (v: unknown) => utf8.encode(JSON.stringify(v)).length
export function fitContext(
  data: ImportContext,
  cmd: object,
  root: string,
  agent: string,
  window?: { size?: number | null; used?: number | null },
): ImportContext {
  const { items, token } = data
  let space = 1048576 - 1 - bytes({ ...cmd, continuation: { token, items: [], reference: root } })
  if (space < 256) throw Error('本次消息过长，请拆分发送')
  // Prefer the active model's reported remaining window. A conservative
  // character estimate supplements the independent serialized-byte limit.
  const available = (window?.size ?? 0) - (window?.used ?? 0)
  let chars = window?.size
    ? Math.max(0, Math.floor(available * 0.8) - bytes(cmd))
    : agent === 'codex'
      ? 450000
      : 110000
  if (chars < 128) throw Error('目标对话的可用上下文不足，请转换为新对话')
  let start = items.length
  while (start > 0) {
    const item = items[start - 1]
    if (item.text.length > chars) break
    const size = bytes(item) + 1
    if (size > space) break
    chars -= item.text.length
    space -= size
    start--
  }
  if (!start) return data
  // Prefer complete exchanges over an orphaned answer at the start.
  if (start < items.length) {
    // If a long tail displaced the provider checkpoint, restore it ahead
    // of the most recent complete exchanges. Never synthesize a summary.
    let marker: Message | undefined
    for (let i = start - 1; i >= 0; i--) {
      if (isNativeSummary(items[i])) {
        marker = items[i]
        break
      }
    }
    if (marker) {
      const cost = bytes(marker) + 1
      let i = start
      const lastQuestion = items.map((x) => x.role).lastIndexOf('user')
      while ((cost > space || marker.text.length > chars) && i < lastQuestion) {
        space += bytes(items[i]) + 1
        chars += items[i].text.length
        i++
      }
      if (cost <= space && marker.text.length <= chars) start = i
      else marker = undefined
    }
    if (
      start < items.length - 1 &&
      items[start].role === 'assistant' &&
      !isNativeSummary(items[start]) &&
      items[start - 1].role === 'user'
    )
      start++
    return {
      token,
      items: marker ? [marker, ...items.slice(start)] : items.slice(start),
      reference: root,
    }
  }
  const last = items.at(-1)!
  // A single oversized message may contain multibyte text and escapes. Work
  // on a bounded suffix, preserving the last full Unicode code points.
  let n = Math.min(last.text.length, chars, space)
  for (;;) {
    const offset = last.text.length - n
    const low = /[\udc00-\udfff]/.test(last.text[offset])
    const tail = withText(last, last.text.slice(offset + Number(low)))
    const size = bytes(tail)
    if (size <= space) return { token, items: [tail], reference: root }
    n = Math.max(1, Math.floor((n * (space - 64)) / size))
  }
}
type ContextFiles = {
  images: boolean
  documents: boolean
  send: (file: File) => Promise<string>
  selected: { path: string; image: boolean; historical?: boolean }[]
  absent: () => void
}
async function transferAttachments(id: string, data: ImportContext, cmd: object, files: ContextFiles) {
  const seen = new Set<string>()
  let skipped = false,
    imageCount = 0
  const items = []
  for (const msg of data.items) {
    const original = mediaFor(msg)
    let text = msg.text
    const documents = original?.attachments || []
    const pics = (original?.images || []).filter((pic) => !documents.some((a) => a.key === pic.id))
    for (const attachment of [...documents, ...pics]) {
      const saved = 'key' in attachment
      const key = saved ? attachment.key : attachment.id
      if (seen.has(key)) continue
      seen.add(key)
      const image = !saved || attachment.type.startsWith('image/')
      if ((!files.images && image) || (!image && !files.documents)) {
        skipped = true
        continue
      }
      const file = await (
        saved ? storedAttachment(id, key, attachment.name, attachment.type) : savedImage(id, attachment)
      ).catch(() => undefined)
      if (!file || (image && !file.size)) {
        skipped = true
        continue
      }
      const path = await files.send(file)
      if (image) files.selected.push({ path, image: true, historical: true })
      text +=
        '\n' +
        (image ? '历史图片 ' + ++imageCount + ' · ' + file.name : '历史附件 ' + file.name + ' · ' + path)
    }
    items.push({ role: msg.role, text })
  }
  if (skipped) files.absent()
  const result = { ...data, items }
  if (bytes({ ...cmd, continuation: result }) >= 1048576) throw Error('接续附件信息过长，请拆分发送')
  return result
}

export class Continuation {
  replay = new TurnLog()
  // Reuse the native archive cursor on a switch back. Only questions and
  // final replies are needed to compare older pages, not tool payloads.
  fullReplay = false
  supplement(log: TurnLog) {
    this.replay = reconcileAcp(this.replay, log)
  }
  private incoming?: ImportContext
  private cutoff?: string
  private awaiting = false
  private acceptedContext?: string
  private check?: Promise<void>
  private fault?: string
  constructor(
    readonly id: string,
    readonly transfer: Transfer,
  ) {}
  get active() {
    return this.transfer.sessions.find((s) => s.id === this.transfer.active)!
  }
  async prepare() {
    const { root, revision } = this.transfer
    const active = this.active
    const needed = this.replay.blocks.length
    let found = false,
      compared = 0
    const { page, blocks: all } = await historyBlocks(this.id, '', (batch) => {
      if (this.fullReplay || active.agent !== 'codex' || !active.after || !needed) return false
      for (let i = batch.length - 1; i >= 0; i--) {
        const b = batch[i]
        if (b.id === active.after) found = true
        if (b.items.some((e) => e.kind === 'userMessage' && (e.runtime || root) === active.id))
          compared++
      }
      return found && compared >= needed
    })
    if (!page.complete) throw Error('聊天记录尚未同步完整，请稍后再试')
    const current = await checkpoint(active, all, root)
    await confirmHead(current, this.replay)
    // Match the full available replay, not only the last answer: an
    // external edit in the middle may leave both count and tail intact.
    if (
      this.fullReplay &&
      all.filter((b) =>
        b.items.some((e) => e.kind === 'userMessage' && (e.runtime || root) === active.id),
      ).length !== this.replay.blocks.filter((b) => b.items.some((e) => e.kind === 'userMessage')).length
    )
      throw Error(conflict)
    if (current.started) await verifyReplay(current, all, root, this.replay.blocks)
    const delta = increment(all, current)
    const token = root + ':' + revision
    if (page.meta?.dispatching === token) {
      // Recover a lost acknowledgement only when both the local journal
      // and the bound agent agree on the newly submitted question AND reply.
      const prior = page.meta.cutoff
      const observed = lastExchange(this.replay.blocks)
      const submitted = observed?.items.find((e) => e.kind === 'userMessage')
      const i = all.findIndex((b) => b.id === prior)
      const pending = all.slice(i + 1).filter((b) => b.items.some((e) => e.kind === 'userMessage'))
      if (
        !page.meta.promptDigest ||
        i < 0 ||
        pending.length !== 1 ||
        current.after !== pending[0].id ||
        !current.lastReply ||
        (await digest(submitted?.text)) !== page.meta.promptDigest
      )
        throw Error('上次接续结果未确认，请转换为新对话')
      await saveHistory(historyKey(this.id), {
        op: 'write',
        meta: { dispatching: null, cutoff: null, promptDigest: null, consumed: token },
      })
      this.replay = new TurnLog()
      return
    }
    this.replay = new TurnLog()
    if (!delta.length || page.meta?.consumed === token || page.meta?.injected === token) return
    this.cutoff = all.at(-1)?.id
    const items = await portableHistory(delta, !!current.after)
    if (!items.length) return
    this.incoming = { token, items }
  }
  async verify() {
    this.check ??= this.prepare().catch((e) => {
      this.fault = String(e).replace(/^Error: /, '')
    })
    await this.check
    if (this.fault) throw Error(this.fault)
  }
  async begin(
    cmd: object,
    peer = '',
    window?: { size?: number | null; used?: number | null },
    files?: ContextFiles,
  ) {
    await this.verify()
    if (!this.incoming) return
    let data = fitContext(this.incoming, cmd, this.transfer.root, this.active.agent, window)
    if (this.awaiting) throw Error('上次接续结果未确认，请重新连接核对')
    if (data.reference) {
      const { queryLibrary } = await import('./library')
      if (
        !(await queryLibrary<boolean>({
          op: 'reference',
          chat: this.transfer.active,
          chats: [data.reference],
          through: this.cutoff,
          peer,
        }))
      )
        throw Error('较早的聊天记录尚未就绪')
    }
    if (files) data = await transferAttachments(this.id, data, cmd, files)
    const promptDigest = await digest((cmd as { text?: string }).text)
    await saveHistory(historyKey(this.id), {
      op: 'write',
      meta: { dispatching: data.token, cutoff: this.cutoff, promptDigest: promptDigest ?? null },
    })
    this.awaiting = true
    return data
  }
  injected(token: string) {
    if (this.incoming?.token !== token) return
    this.acceptedContext = token
    this.incoming = undefined
    this.awaiting = false
    return saveHistory(historyKey(this.id), {
      op: 'write',
      meta: { injected: token, dispatching: null, cutoff: null, promptDigest: null },
    })
  }
  receipt(token: string, received: boolean) {
    if (this.incoming?.token !== token && this.acceptedContext !== token) return
    this.acceptedContext = undefined
    this.awaiting = false
    if (received) this.incoming = undefined
    return saveHistory(historyKey(this.id), {
      op: 'write',
      meta: {
        dispatching: null,
        cutoff: null,
        promptDigest: null,
        ...(received ? { consumed: token, injected: null } : {}),
      },
    })
  }
}
export async function cloneHistory(source: string, id: string, blocks: Block[], agent: string) {
  await saveHistory(historyKey(id), {
    op: 'write',
    from: historyKey(source),
    complete: true,
    replace: true,
    turns: storedBlocks(blocks, agent).map((b) => ({
      ...b,
      items: b.items.map((e) => ({ ...e, runtime: e.runtime || raw(source) })),
    })),
  })
}
