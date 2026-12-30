import type { Terminal } from '@xterm/xterm'

// Only decorate the neutral background used by Codex. Never change cells,
// selection, glyph widths or terminal output. xterm recycles its row elements.
function shade(span: Element | null) {
  if (!(span instanceof HTMLElement)) return ''
  const indexed = span.className.match(/\bxterm-bg-(23[2-9]|24\d|25[0-5])\b/)
  if (indexed) return indexed[1]
  const rgb = span.style.backgroundColor
  return /^rgb\((\d+), \1, \1\)$/.test(rgb) ? rgb : ''
}
function mark(row: HTMLElement, key: string, value: string) {
  if (!value) {
    if (key in row.dataset) delete row.dataset[key]
  } else if (row.dataset[key] !== value) row.dataset[key] = value
}

// Borrow only unused space in adjacent lines. Never resize xterm's grid.
export function styleMessages(rows: ArrayLike<Element>, cursor = -1) {
  const pads = new Map<number, string>()
  const at = (i: number) => rows[i] as HTMLElement | undefined
  const empty = (i: number) => i !== cursor && at(i) && !rows[i].textContent?.trim()
  let color = ''
  let blanks = 0
  let last = -1
  let head = false
  function finish(continues: boolean) {
    if (last < 0) return
    const row = at(last)!
    const above = head && empty(last - 1)
    const below = !continues && empty(last + 1)
    if (above) pads.set(last - 1, pads.has(last - 1) ? 'both' : 'above')
    if (below) pads.set(last + 1, 'below')
    mark(row, 'message', head ? (continues ? 'top' : 'single') : continues ? 'middle' : 'bottom')
    mark(row, 'edge', (head && !above ? 't' : '') + (!continues && !below ? 'b' : ''))
  }
  for (let i = 0; i < rows.length; i++) {
    const row = at(i)!
    const first = shade(row.firstElementChild)
    if (
      !first &&
      !color &&
      !row.hasAttribute('data-message') &&
      !row.hasAttribute('data-fill') &&
      !row.firstElementChild?.textContent?.startsWith('›')
    )
      continue
    const text = row.textContent || ''
    const prompt = /^›\s+\S/u.test(text) && !/^›\s+\d+[.)]\s/.test(text) && cursor !== i
    const start = prompt && (first || shade(row.children[1]))
    const blank = !text.trim()
    const before = color
    if (start) color = start
    else if (cursor === i || (first !== color && !(blank && !first && blanks < 2))) color = ''
    blanks = blank ? blanks + 1 : 0
    const message = !!color && !blank
    finish(message && !start)
    head = !!start || last < 0
    last = message ? i : -1
    if (!message) {
      mark(row, 'message', '')
      mark(row, 'edge', '')
    }
    let filled = false
    for (const span of row.children) {
      const bg = shade(span)
      const trailing = span === row.lastElementChild && bg === before && bg && !span.textContent?.trim()
      const match = !!((color && bg === color) || trailing)
      span.classList.toggle('message-fill', match)
      filled ||= match
    }
    row.toggleAttribute('data-fill', filled)
  }
  finish(false)
  for (let i = 0; i < rows.length; i++) mark(at(i)!, 'messagePad', pads.get(i) || '')
}

export function followMessages(t: Terminal) {
  const grid = t.element!.querySelector('.xterm-rows')!
  // Selection, focus and link redraws replace spans without emitting onRender.
  // Observe only replacements, so our own attribute changes never trigger work.
  const paint = () => {
    const b = t.buffer.active
    styleMessages(grid.children, b.cursorY + b.baseY - b.viewportY)
  }
  paint()
  const observer = new MutationObserver(paint)
  observer.observe(grid, { childList: true, subtree: true })
  return {
    dispose() {
      observer.disconnect()
      for (const row of grid.querySelectorAll<HTMLElement>(
        '[data-message],[data-message-pad],[data-fill]',
      )) {
        row.removeAttribute('data-message')
        row.removeAttribute('data-edge')
        row.removeAttribute('data-message-pad')
        row.removeAttribute('data-fill')
        for (const span of row.querySelectorAll('.message-fill')) span.classList.remove('message-fill')
      }
    },
  }
}
