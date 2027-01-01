// A projection of one conversation at an exact boundary. It never reads
// instructions, other conversations, account memories, or private reasoning.
import { deliveredText } from './delivery'
import type { Block, Entry } from './turnLog'
import { toolKind, activityLabel } from './toolActivity'

export type Message = { role: 'user' | 'assistant'; text: string }
// Keep attachment handles out of JSON, including provider prompts. Only
// selected user attachments may be looked up in this conversation's store.
const attachments = new WeakMap<Message, Entry>()
export function mediaFor(message: Message) {
  return attachments.get(message)
}
export function withText(message: Message, text: string): Message {
  const next = { role: message.role, text }
  const entry = mediaFor(message)
  if (entry) attachments.set(next, entry)
  if (isNativeSummary(message)) summaries.add(next)
  return next
}
type Projected = { entry: Entry; message: Message }
export async function digest(text?: string) {
  if (!text?.trim()) return
  const encoded = new TextEncoder().encode(text.trim().replace(/\r\n/g, '\n'))
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoded))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
}
const sensitive =
  /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:authorization|bearer|api[_-]?key|password|passwd|(?:access[_-]?|refresh[_-]?)?token|cookie|secret)["\x27]?\s*[:= ]\s*\S+|\bsk-[\w-]{15}|\bdata:[^,\s]*;base64,|<panetide-context>/i

function project(e: Entry): Message | undefined {
  if (e.kind === 'userMessage' || e.kind === 'agentMessage') {
    const annotations = [
      ...(e.refs || []).map((r) =>
        r.kind === 'skill' ? r.label : ('target' in r && r.target ? r.target.label + ' ' : '') + r.name,
      ),
      ...(e.attachments || []).map((a) => '附件 ' + a.name),
      ...(e.images || [])
        .filter((pic) => !e.attachments?.some((a) => a.key === pic.id))
        .map((pic) => '图片 ' + (pic.name || '')),
    ]
    const text = [deliveredText(e.text, e.origin), ...annotations].filter(Boolean).join('\n').trim()
    if (text && !e.delegated && !e.prompts?.length) {
      const msg: Message = { role: e.kind === 'userMessage' ? 'user' : 'assistant', text }
      if (e.kind === 'userMessage' && (e.attachments?.length || e.images?.length))
        attachments.set(msg, e)
      return msg
    }
    return
  }
  if (e.kind === 'plan' && e.text) return { role: 'assistant', text: '[历史计划]\n' + e.text }
  if (!['completed', 'failed'].includes(e.status || '')) return
  if (
    ![
      'fileChange',
      'turnDiff',
      'commandExecution',
      'mcpToolCall',
      'dynamicToolCall',
      'webSearch',
      'collabAgentToolCall',
      'subAgentActivity',
    ].includes(e.kind)
  )
    return
  // Prior calls are inert text paired with their results. Never relay a
  // referenced chat, browser/desktop captures, or a previous grant.
  const operation = toolKind(e)
  const name =
    e.kind === 'turnDiff'
      ? e.changes?.length
        ? '本轮最终文件更改'
        : '本轮无净文件更改'
      : activityLabel(e)?.verb || e.text
  if (!name || sensitive.test(name)) return
  const state = e.status === 'failed' || !!e.exitCode ? '失败' : '完成'
  const result =
    ['mcpToolCall', 'dynamicToolCall'].includes(e.kind) ||
    (operation && operation !== 'remote') ||
    /(?:^|[;&|(\s"'])(?:[^\s;&|]*[\\/])?pt(?:\.exe)?["']?\s+(?:[^\n;&|]*?\s)?(?:chat|browser|desktop)\b/i.test(
      e.text,
    )
      ? undefined
      : e.output || e.changes?.map((c) => c.path + '\n' + c.diff).join('\n')
  const safe =
    result && !/-----BEGIN [^\n]*PRIVATE KEY-----|<panetide-context>/i.test(result)
      ? result
          .split('\n')
          .filter((line) => !sensitive.test(line))
          .join('\n') || undefined
      : undefined
  return {
    role: 'assistant',
    text: [
      '[历史操作 · ' + state + '] ' + name,
      safe,
      (e.truncated || e.changes?.some((c) => c.truncated)) && safe ? '[输出已截断]' : '',
    ]
      .filter(Boolean)
      .join('\n'),
  }
}

const summaries = new WeakSet<Message>()
export function isNativeSummary(message: Message) {
  return summaries.has(message)
}
function summary(e: Entry): Projected | undefined {
  if (e.status !== 'completed' || !e.output?.trim() || e.truncated || sensitive.test(e.output)) return
  const message: Message = { role: 'assistant', text: '[原生对话摘要]\n' + e.output.trim() }
  summaries.add(message)
  return { entry: e, message }
}

// A preserved message is only recoverable by matching an existing public
// item. No data from unrecognized roles is copied to another provider.
async function retained(prefix: Entry[], marker: Projected) {
  const cp = marker.entry.checkpoint!
  if (cp.startMessage) {
    const at = prefix.findIndex((e) => e.nativeMessage === cp.startMessage)
    if (at >= 0)
      return [
        marker,
        ...prefix.slice(at).flatMap((entry) => {
          const message = project(entry)
          return message ? [{ entry, message }] : []
        }),
      ]
  }
  const pool = new Map<string, Projected[]>()
  for (const e of prefix) {
    if (e.kind !== 'userMessage' && e.kind !== 'agentMessage') continue
    const message = project(e)
    if (!message) continue
    const key = await digest(e.text)
    if (!key) continue
    const matches = pool.get(key) || []
    matches.push({ entry: e, message })
    pool.set(key, matches)
  }
  const selected: Projected[] = []
  const keep = cp.keep || []
  for (let i = 0; i <= keep.length; i++) {
    if (i === (cp.position ?? keep.length)) selected.push(marker)
    const candidates = pool.get(keep[i])
    // Text alone cannot distinguish two prompts with different pictures.
    // Preserve their public text without attaching an arbitrary file.
    const ambiguous = candidates && candidates.length > 1 && candidates.some((c) => mediaFor(c.message))
    const match = candidates?.shift()
    if (match) {
      if (ambiguous)
        for (const c of [match, ...candidates!]) c.message = { role: c.message.role, text: c.entry.text }
      selected.push(match)
    }
  }
  return selected
}

export async function portableHistory(blocks: Block[], increment = false) {
  // Prefer the final patch even for historical tool context. Keep all raw
  // operations in the journal and retain failed edits as useful diagnostics.
  const entries = blocks.flatMap((b) =>
    b.items.some((e) => e.kind === 'turnDiff' && e.status === 'completed')
      ? b.items.filter((e) => e.kind !== 'fileChange' || e.status !== 'completed')
      : b.items,
  )
  const origin = entries.find((e) => e.kind === 'userMessage')?.runtime
  const split = entries.findIndex((e) => e.kind === 'userMessage' && e.runtime !== origin)
  const end = increment ? 0 : split < 0 ? entries.length : split
  let lastSummary: Entry | undefined
  // A checkpoint summarizing an earlier import must not cross a return
  // cursor. If its span cannot be separated, keep the raw delta instead.
  const mayReplace = end > 0
  let surface: Projected[] = []
  let start = 0
  if (mayReplace) {
    for (let i = end - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.kind !== 'contextCompaction' || e.status !== 'completed') continue
      lastSummary = e
      const checkpoint = summary(e)
      if (checkpoint && e.checkpoint?.complete && e.checkpoint.kind !== 'dsh') {
        surface = await retained(entries.slice(0, i), checkpoint)
        start = i + 1
      }
      break
    }
  }
  for (let i = start; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.kind === 'contextCompaction') {
      const item = summary(entry)
      if (!item || i >= end) continue
      if (entry.checkpoint?.kind === 'dsh') {
        const covered = new Set(entry.checkpoint.seqs)
        const at = surface.findIndex((p) => p.entry.nativeSeq != null && covered.has(p.entry.nativeSeq))
        if (at < 0) continue
        surface = surface.filter((p) => p.entry.nativeSeq == null || !covered.has(p.entry.nativeSeq))
        surface.splice(at, 0, item)
      } else if (entry === lastSummary && !entry.checkpoint?.complete) {
        // ACP summaries by themselves give no replacement boundary.
        // Preserve the full transcript; only the latest retained summary
        // can help a provider whose input cannot fit the original prefix.
        surface.push(item)
      }
      continue
    }
    const message = project(entry)
    if (message) surface.push({ entry, message })
  }
  return surface.map((p) => p.message)
}
