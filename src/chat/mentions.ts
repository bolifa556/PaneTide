import type { Model } from '../useWorkspace'
import { raw, slotOf } from '../routes'
import type { ContextRef } from './controls'
import { agentTitle } from '../agents'
import { refTarget } from './context'

type Mention = Extract<ContextRef, { token: string }>
export type Suggestion = { key: string; hint: string; ref?: Mention }

// Keep the real textarea and IME. A selected label is plain editable text;
// its stable target travels with the draft and its undo checkpoint.
export function mentionAt(text: string, caret: number, ignored = -1, refs: ContextRef[] = []) {
  if (caret <= 0 || caret > text.length) return
  const at = text.lastIndexOf('@', caret - 1)
  if (at < 0 || at === ignored) return
  // Use Desktop's word boundary. Spaces inside a device or chat name
  // belong to the query. A newline starts a new paragraph.
  if (at && !/[\s\p{Ps}]$/u.test(text.slice(Math.max(0, at - 2), at))) return
  const query = text.slice(at + 1, caret)
  if (/^\s|[\r\n]/u.test(query)) return
  if (refs.some((r) => 'token' in r && text.startsWith(r.token, at))) return
  if (text[caret] && /[a-zA-Z0-9_]/.test(text[caret])) return
  return { at, caret, query: query.toLocaleLowerCase() }
}

export function mentions(model: Model, id: string, query: string, refs: ContextRef[]): Suggestion[] {
  const result: Suggestion[] = []
  const used = new Set(refs.map((r) => ('token' in r ? r.token : '')))
  const append = (ref: Mention, hint: string) => {
    const label = ref.label.trim().replace(/\s+/g, ' ')
    if (!label || !(label + ' ' + hint).toLocaleLowerCase().includes(query)) return
    const key = ref.kind + ':' + ref.name
    if (refs.some((r) => r.kind === ref.kind && r.name === ref.name)) return
    const base = '@' + label.slice(0, 36) + (label.length > 36 ? '…' : '')
    let token = base,
      n = 1
    while (used.has(token)) token = base + '（' + ++n + '）'
    used.add(token)
    result.push({ key, hint, ref: { ...ref, token } })
  }
  for (const d of model.stations.list) {
    if (!d.online) continue
    const target = refTarget(model, { slot: '', device: d.id })
    if (target)
      append(
        { kind: 'device', name: 'device:' + d.id, label: d.name, target, token: '' },
        d.id === model.localDevice.id ? '本机' : '个人设备',
      )
  }
  for (const s of model.servers.list) {
    const target = refTarget(model, { slot: s.id })
    if (target)
      append(
        { kind: 'device', name: 'server:' + s.id, label: target.label, target, token: '' },
        '服务器',
      )
  }
  const recent = model.profile.chats
    .filter((h) => h.structured && !h.archived && h.id !== id)
    .sort((a, b) => b.updated - a.updated)
  for (const chat of recent) {
    const slot = slotOf(chat.runtimeId ?? chat.id),
      c = model.servers.get(slot)?.c
    const source = c?.station
      ? model.stations.list.find((d) => d.id === c.station!.device)?.name
      : model.servers.name(slot)
    append(
      { kind: 'chat', name: raw(chat.id), label: chat.name, token: '' },
      [agentTitle(chat.agent), source].filter(Boolean).join(' · '),
    )
  }
  return result
}

// Tokens are plain text. A remaining “@项目（2）” must not keep access to
// “@项目” when the first of two identically named mentions was deleted.
export function retainedRefs(refs: ContextRef[], text: string) {
  if (!refs.length) return refs
  const tokens = refs
    .flatMap((r) => ('token' in r && r.token ? [r.token] : []))
    .sort((a, b) => b.length - a.length)
  if (!tokens.length) return refs
  const found = new Set<string>()
  for (let i = text.indexOf('@'); i >= 0 && found.size < tokens.length;) {
    const token = tokens.find(
      (t) =>
        text.startsWith(t, i) &&
        !/^(?:（\d+）|[\p{L}\p{N}\p{M}_])/u.test(text.slice(i + t.length, i + t.length + 18)),
    )
    if (token) found.add(token)
    i = text.indexOf('@', i + (token?.length || 1))
  }
  return refs.filter((r) => !('token' in r) || found.has(r.token))
}
