import { codexFields, type Controls, type Settings } from './controls'
import { lineCounts } from './changes'
import { TurnLog, type Entry } from './turnLog'
import type { Chat } from '../types'

// A rendering snapshot only. No native turn handles, image keys, tool input,
// output, approvals, prompts or hidden reasoning are persisted.
const limit = 24 * 1024
const sensitive =
  /<panetide-context>|\bdata:[^,\s]*;base64,|-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:authorization|bearer|api[_-]?key|password|passwd|access[_-]?token|secret)\s*[:= ]\s*\S+|\bsk-[\w-]{15}/i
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
    ? item.images
        .slice(0, 16)
        .map(({ width, height }, j) => ({
          id: 'preview-image:' + id + ':' + j,
          name: '图片',
          width,
          height,
        }))
    : undefined
  if (message && !text && !images?.length) return
  const changes =
    kind === 'fileChange' && Array.isArray(item.changes)
      ? item.changes
          .slice(0, 64)
          .map((change) => ({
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
function labels(fields?: Controls['fields']): Controls | undefined {
  if (!Array.isArray(fields)) return
  const selected = fields.slice(0, 8).flatMap((f) => {
    if (
      !['model', 'mode', 'permission', 'effort', 'speed'].includes(f.field) ||
      !Array.isArray(f.choices)
    )
      return []
    const choice = f.choices.find((c) => c.value === f.value)
    const value = clean(f.value),
      label = clean(choice?.label)
    if (!value || !label || value.length > 128 || label.length > 128) return []
    return [{ field: f.field, value, choices: [{ value, label }] }]
  })
  if (selected.length) return { fields: selected, saving: false }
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
  const fields = info?.settings ? codexFields(info.settings) : info?.controls?.fields
  if (info?.settings && fields) {
    for (const field of ['model', 'effort', 'speed'] as const) {
      const value = info.settings[field]
      if (value) fields.push({ field, value, choices: [{ value, label: value }] })
    }
  }
  const view = labels(fields)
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
      result.previewFields = labels(fields)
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
