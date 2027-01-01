import { codexFields, type Controls, type Settings } from './controls'
import { lineCounts } from './changes'
import { deliveredText } from './delivery'
import { TurnLog, type Entry } from './turnLog'
import type { Chat } from '../types'

// A rendering snapshot only. No native turn handles, image keys, tool input,
// output, approvals, prompts or hidden reasoning are persisted.
const limit = 24 * 1024
const sensitive =
  /\bdata:[^,\s]*;base64,|-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:authorization|bearer|api[_-]?key|password|passwd|access[_-]?token|secret)\s*[:= ]\s*\S+|\bsk-[\w-]{15}/i
export function recentIdentity(chat: Chat, ownerKey: string) {
  return JSON.stringify([ownerKey, chat.agent, chat.instance, chat.created])
}

function clean(s?: string) {
  return typeof s === 'string' && !sensitive.test(s) ? s : ''
}
const kinds = new Set([
  'agentMessage',
  'userMessage',
  'commandExecution',
  'fileChange',
  'imageView',
  'imageGeneration',
  'mcpToolCall',
  'dynamicToolCall',
  'webSearch',
  'turnEnd',
  'collabAgentToolCall',
])
function snapshot(item: Entry, group: string, i: number): Entry | undefined {
  const { kind, phase, status, completedAt, durationMs } = item
  if (!kinds.has(kind) || status === 'inProgress') return
  const message = kind === 'agentMessage' || kind === 'userMessage'
  const text = message ? clean(item.text) : ''
  const id =
    clean(item.id) && item.id !== item.turnId && item.id.length < 160 ? item.id : group + '-' + i
  const images = Array.isArray(item.images)
    ? item.images.slice(0, 16).map(({ width, height }, j) => ({
        id: 'preview-image:' + id + ':' + j,
        name: '图片',
        width,
        height,
      }))
    : undefined
  if (message && !text && !images?.length) return
  const changes =
    kind === 'fileChange' && Array.isArray(item.changes)
      ? item.changes.slice(0, 64).map((change) => ({
          path: clean(change.path).split(/[\\/]/).pop() || '文件',
          diff: '',
          counts: lineCounts(change),
        }))
      : undefined
  return {
    kind,
    id,
    text,
    previewGroup: group,
    phase,
    status,
    completedAt,
    durationMs,
    images,
    changes,
    action: item.action === 'read' ? 'read' : undefined,
    title: clean(item.title).slice(0, 128) || undefined,
  }
}
// Only the current display choices. Never restore these as live permissions.
export function displayFields(fields?: Controls['fields']): Controls | undefined {
  if (!Array.isArray(fields)) return
  const selected = fields.slice(0, 8).flatMap((f) => {
    if (
      !f ||
      !['model', 'mode', 'permission', 'effort', 'speed'].includes(f.field) ||
      !Array.isArray(f.choices)
    )
      return []
    const choice = f.choices.find((c) => c?.value === f.value)
    const value = clean(f.value),
      label = clean(choice?.label)
    if (!value || !label || value.length > 128 || label.length > 128) return []
    return [{ field: f.field, value, choices: [{ value, label }] }]
  })
  if (selected.length) return { fields: selected, saving: false }
}
export function displaySelection(info?: { settings?: Settings; controls?: Controls }) {
  const fields = info?.settings ? codexFields(info.settings) : info?.controls?.fields
  if (info?.settings && fields) {
    for (const field of ['model', 'effort', 'speed'] as const) {
      const value = info.settings[field]
      if (value) fields.push({ field, value, choices: [{ value, label: value }] })
    }
  }
  return displayFields(fields)
}
export function previewText(
  log: TurnLog,
  identity: string,
  info?: { settings?: Settings; controls?: Controls },
) {
  const groups: Entry[][] = []
  let budget = limit * 2
  const blocks = log.blocks
  for (let b = blocks.length - 1; b >= 0 && groups.length < 8; b--) {
    const items = blocks[b].items
    if (items.length > 500) break
    const group = 'recent-' + groups.length
    const rows = items.map((e, i) => snapshot(e, group, i)).filter((e): e is Entry => !!e)
    if (!rows.some((e) => e.kind === 'agentMessage' || e.kind === 'userMessage')) continue
    const encoded = JSON.stringify(rows)
    if (encoded.length > budget || sensitive.test(encoded)) break
    budget -= encoded.length
    groups.push(rows)
  }
  const view = displaySelection(info)
  return groups.length ? JSON.stringify([identity, groups.reverse(), 2, view?.fields]) : ''
}

export function readPreview(raw: string, identity: string) {
  if (!raw || raw.length > limit * 6 + 4096) return
  try {
    const [key, rows, version, fields] = JSON.parse(raw)
    if (key !== identity || !Array.isArray(rows) || !rows.length || rows.length > 8) return
    const text: Entry[] = []
    if (version === 2) {
      const seen = new Set<string>()
      for (const group of rows) {
        if (!Array.isArray(group) || group.length > 500) return
        for (const e of group) {
          if (
            typeof e?.id !== 'string' ||
            seen.has(e.id) ||
            typeof e.previewGroup !== 'string' ||
            !/^recent-\d+$/.test(e.previewGroup)
          )
            return
          seen.add(e.id)
          const safe = snapshot(e, e.previewGroup, text.length)
          if (!safe) return
          text.push(safe)
        }
      }
      const result = new TurnLog(text)
      result.previewFields = displayFields(fields)
      return result
    }
    for (const row of rows) {
      if (
        !Array.isArray(row) ||
        typeof row[0] !== 'boolean' ||
        typeof row[1] !== 'string' ||
        row[1].length > limit ||
        sensitive.test(row[1])
      )
        return
      text.push({
        id: 'recent-' + text.length,
        kind: row[0] ? 'userMessage' : 'agentMessage',
        text: row[1],
      })
    }
    return new TurnLog(text)
  } catch {
    return
  }
}

// Some ACP providers replay only replies. Supply a missing question only if
// a single saved answer exactly matches, and never invent an editable turn.
export function restoreQuestions(local: TurnLog, page: TurnLog) {
  if (!local.size || !page.size || page.questions.length) return page
  const prompts = new Map<string, string>()
  const blocks = local.blocks
  for (let b = blocks.length - 1; b >= Math.max(0, blocks.length - 8); b--) {
    let question = ''
    for (const item of blocks[b].items) {
      if (item.kind === 'userMessage') question = item.text
      if (item.kind !== 'agentMessage' || !item.text || item.phase === 'commentary') continue
      // An earlier unpaired copy of the same answer is also ambiguous.
      prompts.set(item.text, prompts.has(item.text) ? '' : question)
      question = ''
    }
  }
  if (!prompts.size) return page
  // A short reply such as “OK” may occur several times in the new page.
  const matches = new Set<string>()
  for (const item of page.values()) {
    if (item.kind !== 'agentMessage' || item.phase === 'commentary' || !prompts.get(item.text)) continue
    if (matches.has(item.text)) prompts.delete(item.text)
    matches.add(item.text)
  }
  if (!matches.size || !prompts.size) return page
  const restored: Entry[] = []
  for (const item of page.values()) {
    const question =
      item.kind === 'agentMessage' && item.phase !== 'commentary' && prompts.get(item.text)
    if (question) {
      restored.push({
        kind: 'userMessage',
        text: question,
        id: 'recent-' + item.id,
        turnId: item.turnId,
      })
      prompts.delete(item.text)
    }
    restored.push(item)
  }
  return new TurnLog(restored)
}

// Protocols replay user text, not the UI's typed references or local uploads.
// Prefer a stable native id. For adapters with ephemeral ids, restore details
// only when a question has one unambiguous match in both transcripts.
export function restoreDetails(local: TurnLog, page: TurnLog) {
  if (!local.size || !page.size) return page
  const stable = new Map<string, Entry>()
  const byText = new Map<string, Entry | null>()
  for (const item of local.values()) {
    if (item.kind !== 'userMessage') continue
    if (item.origin || item.quote || item.refs?.length || item.attachments?.length)
      stable.set(item.id, item)
    const key = deliveredText(item.text, item.origin)
    byText.set(key, byText.has(key) ? null : item)
  }
  // The server replays individual tools but not its final diff or model
  // reroute notification. Only decorate the exact same completed exchange.
  const finished = new Map(
    local.blocks
      .filter((b) => b.items.some((e) => e.kind === 'turnDiff' || e.kind === 'modelRerouted'))
      .map((b) => [b.id, b]),
  )
  if (finished.size) {
    for (const block of page.blocks) {
      const before = finished.get(block.id)
      if (!before || !block.completed || before.completed !== block.completed) continue
      const returned = new Map(block.items.map((e) => [e.id, e]))
      if (
        !before.items.every((e) =>
          e.kind === 'userMessage'
            ? returned.get(e.id)?.kind === e.kind
            : e.kind !== 'agentMessage' ||
              e.phase === 'commentary' ||
              returned.get(e.id)?.text === e.text,
        )
      )
        continue
      for (const event of before.items) {
        if ((event.kind === 'turnDiff' || event.kind === 'modelRerouted') && !returned.has(event.id))
          page.apply(event)
      }
    }
  }
  if (!stable.size) return page
  const seen = new Set<string>()
  for (const e of page.values())
    if (e.kind === 'userMessage') {
      if (seen.has(e.text)) byText.delete(e.text)
      seen.add(e.text)
    }
  for (const e of page.values())
    if (e.kind === 'userMessage') {
      const old = stable.get(e.id) ?? byText.get(e.text)
      if (!old || !stable.has(old.id) || (old.turnId && e.turnId && old.turnId !== e.turnId)) continue
      page.apply({
        ...e,
        text: old.text,
        nativeInput: old.nativeInput ?? e.nativeInput,
        nativeMedia: old.nativeMedia ?? e.nativeMedia,
        refs: old.refs,
        origin: old.origin,
        quote: old.quote,
        source: old.source,
        attachments: old.attachments,
        images: old.images?.some((a) => a.id.startsWith('upload:')) ? old.images : e.images,
      })
    }
  return page
}

// ACP loadSession can omit the first prompt, split replies at tool calls or
// assign new ids on each replay. Keep the original prompts, tools, attachments
// and timestamps when ordered exchanges agree. Never erase an older page
// just because a provider only replayed its tail.
export function reconcileAcp(saved: TurnLog, replay: TurnLog, paged = false) {
  if (!saved.size || !replay.size) return saved.size ? saved : replay
  const describe = (b: import('./turnLog').Block) => {
    const q = b.items.find((e) => e.kind === 'userMessage')
    const a = [...b.items].reverse().find((e) => e.kind === 'agentMessage' && e.phase !== 'commentary')
    return {
      q: q && deliveredText(q.text, q.origin).trim(),
      a: a?.text?.trim(),
      native: a?.nativeMessage,
    }
  }
  const old = saved.blocks.map(describe),
    next = replay.blocks.map(describe)
  const match = (a: (typeof old)[number], b: (typeof old)[number]) => {
    if (a.a !== b.a) return false
    if (a.native && a.native === b.native) return true
    if (a.q != null && b.q != null && a.q !== b.q) return false
    return !!a.a || (a.q != null && a.q === b.q)
  }
  let offset: number | undefined
  const fits = (at: number) => {
    const start = Math.max(0, -at),
      end = Math.min(old.length, next.length - at)
    for (let i = start; i < end; i++) if (!match(old[i], next[i + at])) return false
    return end > start
  }
  if (!paged && fits(0)) offset = 0
  if (offset == null) {
    const last = old.at(-1)!
    for (let i = next.length - 1; i >= 0; i--) {
      if (!match(last, next[i])) continue
      const at = i - old.length + 1
      if (fits(at)) {
        offset = at
        break
      }
    }
  }
  if (offset == null) {
    // Finish a partially streamed answer only for the very same question.
    const tail = old.at(-1)!
    const newer = next.at(-1)!
    const last = saved.blocks.at(-1)!
    if (
      !last.items.some((e) => e.kind === 'turnEnd') &&
      tail.q &&
      tail.q === newer.q &&
      newer.a &&
      (!tail.a || newer.a.startsWith(tail.a))
    ) {
      const question = last.items.find((e) => e.kind === 'userMessage')!
      const result = replay.blocks
        .at(-1)!
        .items.filter((e) => e.kind !== 'userMessage')
        .map((e) => ({ ...e, turnId: last.id }))
      return new TurnLog([...saved.blocks.slice(0, -1).flatMap((b) => b.items), question, ...result])
    }
    return saved
  }
  const extra = replay.blocks.slice(Math.max(0, old.length + offset))
  const prefix = paged ? [] : replay.blocks.slice(0, Math.max(0, offset))
  // Retain live tools and file handles while repairing omissions in provider
  // replay. A marker belongs to its original turn, never to the current tail.
  let changed = false
  const merged = saved.blocks.map((block, i) => {
    const incoming = replay.blocks[i + offset!]
    if (!incoming) return block
    const additions = incoming.items.filter((e) => e.kind === 'contextCompaction')
    const user = incoming.items.find((e) => e.kind === 'userMessage')
    const q = block.items.find((e) => e.kind === 'userMessage')
    const native = incoming.items.some((e) => e.nativeSeq != null)
    if (!additions.length && (!user || q) && !native) return block
    const items = block.items.slice()
    if (user && !q) {
      items.unshift({ ...user, turnId: block.id })
      changed = true
    }
    if (native) {
      const queue = incoming.items.filter((e) => e.nativeSeq != null && e.kind !== 'contextCompaction')
      for (let j = 0; j < items.length; j++) {
        const e = items[j]
        const n = queue.findIndex((v) => v.kind === e.kind && v.text === e.text)
        if (n < 0) continue
        const seq = queue.splice(n, 1)[0].nativeSeq
        if (seq !== e.nativeSeq) {
          items[j] = { ...e, nativeSeq: seq }
          changed = true
        }
      }
    }
    for (const marker of additions) {
      const prev = items.findIndex(
        (e) =>
          e.kind === 'contextCompaction' &&
          (e.id === marker.id || (!!marker.output && marker.output === e.output)),
      )
      if (prev >= 0) {
        if (marker.checkpoint?.complete && !items[prev].checkpoint?.complete) {
          items[prev] = { ...marker, turnId: block.id, id: items[prev].id }
          changed = true
        }
        continue
      }
      const source = incoming.items.indexOf(marker)
      const after = incoming.items
        .slice(source + 1)
        .find((e) => e.kind === 'agentMessage' || e.kind === 'userMessage')
      const at = after
        ? items.findIndex((e) => e.kind === after.kind && e.text === after.text)
        : items.findIndex((e) => e.kind === 'turnEnd')
      items.splice(at < 0 ? items.length : at, 0, { ...marker, turnId: block.id })
      changed = true
    }
    return { ...block, items }
  })
  if (!changed && !extra.length && !prefix.length) return saved
  return new TurnLog([...prefix, ...merged, ...extra].flatMap((b) => b.items))
}
