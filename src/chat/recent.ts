import { TurnLog, type Entry } from './turnLog'
import type { Chat } from '../types'

// This is a short text preview. Never persist approvals, tool output, image data,
// hidden context, incomplete streams or a usable turn id in this cache.
type Row = [boolean, string]
const limit = 24 * 1024
const sensitive =
  /<panetide-context>|\bdata:[^,\s]*;base64,|-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:authorization|bearer|api[_-]?key|password|passwd|access[_-]?token|secret)\s*[:= ]\s*\S+|\bsk-[\w-]{15}/i
export function recentIdentity(chat: Chat, ownerKey: string) {
  return JSON.stringify([ownerKey, chat.agent, chat.instance, chat.created])
}
export function previewText(log: TurnLog, identity: string) {
  const rows: Row[] = []
  let available = limit
  const groups = log.blocks
  collect: for (let b = groups.length - 1; b >= 0; b--) {
    const items = groups[b].items
    for (let i = items.length - 1; i >= 0; i--) {
      const { kind, text, phase } = items[i]
      if ((kind !== 'userMessage' && kind !== 'agentMessage') || phase === 'commentary' || !text)
        continue
      if (text.length > available || sensitive.test(text)) break collect
      rows.push([kind === 'userMessage', text])
      available -= text.length
      if (rows.length >= 8) break collect
    }
  }
  return rows.length ? JSON.stringify([identity, rows.reverse()]) : ''
}

export function readPreview(raw: string, identity: string) {
  if (!raw || raw.length > limit * 6 + 4096) return
  try {
    const [key, rows] = JSON.parse(raw)
    if (key !== identity || !Array.isArray(rows) || !rows.length || rows.length > 8) return
    const text: Entry[] = []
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
