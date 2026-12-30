// A paragraph boundary outside a fenced block is a stable cut only if
// the next block is unindented prose or an ATX heading. Leave documents
// with global definitions, raw HTML, display math or nested fences intact.
export function sections(value: string) {
  if (
    value.length < 1200 ||
    /(?:^|\n)[ \t]*(?:\[.+?\]:|<|\${2,})|(?:^|\n)(?:[ \t>]|[-*+]\s|\d+[.)]\s)[^\n]*?(?:\x60{3,}|~{3,}|\${2,})/.test(
      value,
    )
  )
    return [value]
  let fence = '',
    start = 0
  const parts: string[] = []
  const edges = /^(?:\x60{3,}|~{3,})[^\n]*|\n\n(?=[\p{L}\p{N}]|#{1,6}[ \t])/gmu
  for (const m of value.matchAll(edges)) {
    const line = m[0]
    if (line[0] === '\n') {
      const at = m.index! + 2
      // Do not split a loose list followed by another numbered item.
      if (!fence && at - start >= 1100 && !/^\d+[.)][ \t]/.test(value.slice(at, at + 13))) {
        parts.push(value.slice(start, at))
        start = at
      }
    } else if (fence) {
      if (line.startsWith(fence) && !line.trimEnd().split(fence[0]).join('')) fence = ''
    } else {
      const head = line.match(/^(?:\x60{3,}|~{3,})/)![0]
      if (head.startsWith('\x60') && line.slice(head.length).includes('\x60')) return [value]
      fence = head
    }
  }
  parts.push(value.slice(start))
  return parts
}
