import type { Chat } from './types'
import { local, raw, slotOf } from './routes'

// Only flatten a suffix when the parent also belongs to the numbered family.
// A real title such as “报告（2025）” is not itself a sequence number.
export function branchTitle(source: Chat, chats: Chat[], pending: Iterable<string> = []) {
  const byId = new Map(chats.map((c) => [c.id, c]))
  const names = new Set([...chats.map((c) => c.name.trim()), ...pending])
  const identifiers = new Map(chats.map((c) => [raw(c.id), c]))
  const parent = (c: Chat): Chat | undefined =>
    c.branch
      ? byId.get(local(slotOf(c.id), c.branch.source))
      : c.transfer && 'source' in c.transfer && c.transfer.source
        ? identifiers.get(c.transfer.source)
        : undefined
  function numbered(base: string, n: number) {
    const tail = '（' + n + '）'
    return (
      Array.from(base)
        .slice(0, 60 - tail.length)
        .join('')
        .trimEnd() + tail
    )
  }
  const ordinal = (name: string, base: string) => {
    if (name === base) return 1
    const n = Number(name.match(/（(\d+)）$/u)?.[1])
    return Number.isSafeInteger(n) && n >= 2 && numbered(base, n) === name ? n : 0
  }
  const family = (c: Chat) => {
    const seen = new Set<string>()
    const chain: Chat[] = []
    for (let p: Chat | undefined = c; p && !seen.has(p.id); p = parent(p)) {
      seen.add(p.id)
      chain.push(p)
    }
    let root = chain.pop()!
    for (const child of chain.reverse()) if (!ordinal(child.name.trim(), root.name.trim())) root = child
    return root
  }
  const root = family(source)
  const base = root.name.trim() || '新对话'
  let max = 1
  for (const chat of chats) {
    const n = ordinal(chat.name.trim(), base)
    if (n > max && family(chat).id === root.id) max = n
  }
  let name
  do {
    name = numbered(base, ++max)
  } while (names.has(name))
  return name
}
