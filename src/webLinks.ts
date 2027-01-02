import type { Terminal, ILinkHandler, IBufferLine } from '@xterm/xterm'
import { invoke } from '@tauri-apps/api/core'

export function webUrl(value: string) {
  if (value.length > 8192 || !/^https?:\/\//i.test(value) || /[\s\\\x00-\x1f\x7f-\x9f]/.test(value))
    return ''
  try {
    const url = new URL(value)
    return url.hostname && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
}
export async function openWebLink(value: string) {
  const url = webUrl(value)
  if (!url) throw Error('仅支持 HTTP 和 HTTPS 网页')
  await invoke('open_web_link', { url })
}
type Run = { start: number; end: number; url: string }
export function plainLinks(text: string) {
  const runs: Run[] = []
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'\x00-\x1f\u3000，。；！？、（）【】《》]+/gi)) {
    let raw = m[0].replace(/[.,;:!?]+$/, '')
    for (const [l, r] of [
      ['(', ')'],
      ['[', ']'],
    ]) {
      let extra = raw.split(r).length - raw.split(l).length
      while (extra-- > 0 && raw.endsWith(r)) raw = raw.slice(0, -1)
    }
    const url = webUrl(raw)
    if (url) runs.push({ start: m.index!, end: m.index! + raw.length, url })
  }
  return runs
}
// Translate text offsets to terminal columns (wide glyphs and combining marks).
function columns(line: IBufferLine, offset: number) {
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x)!
    if (!cell.getWidth()) continue
    if (offset <= 0) return x + 1
    offset -= cell.getChars().length || 1
  }
  return line.length + 1
}
export function wireLinks(t: Terminal, host: HTMLElement, open: (value: string) => void) {
  const handler = {
    activate(e, value) {
      if (e.button === 0 && (e.metaKey || e.ctrlKey) && webUrl(value)) open(value)
    },
    hover(_, value) {
      const url = webUrl(value)
      if (url) host.dataset.hint = url
    },
    leave() {
      delete host.dataset.hint
    },
  } satisfies ILinkHandler
  t.options.linkHandler = handler
  t.registerLinkProvider({
    provideLinks(y, done) {
      const b = t.buffer.active
      let first = y - 1,
        last = first
      while (first > 0 && y - first < 32 && b.getLine(first)?.isWrapped) first--
      while (last - y < 32 && b.getLine(last + 1)?.isWrapped) last++
      const lines = Array.from({ length: last - first + 1 }, (_, i) => b.getLine(first + i)!)
      if (lines.some((l) => !l)) return done([])
      const rows = lines.map((l) => l.translateToString(true))
      const point = (at: number) => {
        let i = 0
        while (i < rows.length - 1 && at >= rows[i].length) at -= rows[i++].length
        return { x: columns(lines[i], at), y: first + i + 1 }
      }
      done(
        plainLinks(rows.join('')).map(({ start, end, url }) => ({
          ...handler,
          text: url,
          range: { start: point(start), end: point(end - 1) },
        })),
      )
    },
  })
}
// Only detached scrollback snapshots need a link lookup by cell. xterm 6
// exposes OSC targets via hover in live views but not on its public cell API.
export function snapshotLinks(t: Terminal, line: IBufferLine) {
  const runs: Run[] = []
  const service = (
    t as unknown as {
      _core?: { _oscLinkService?: { getLinkData?: (id: number) => { uri: string } | undefined } }
    }
  )._core?._oscLinkService
  const cell = t.buffer.active.getNullCell()
  let text = '',
    previous = 0
  for (let i = 0; i < line.length; i++) {
    if (!line.getCell(i, cell) || !cell.getWidth()) continue
    const attrs = cell as { hasExtendedAttrs?: () => boolean; extended?: { urlId: number } }
    const id = attrs.hasExtendedAttrs?.() ? attrs.extended?.urlId || 0 : 0
    const start = text.length
    text += cell.getChars() || ' '
    if (id && id !== previous) {
      const url = webUrl(service?.getLinkData?.(id)?.uri || '')
      if (url) runs.push({ start, end: text.length, url })
    } else if (id && runs.length && runs[runs.length - 1].end === start)
      runs[runs.length - 1].end = text.length
    previous = id
  }
  return runs.concat(
    plainLinks(text).filter((r) => !runs.some((a) => a.start < r.end && a.end > r.start)),
  )
}
export function markLinks(row: HTMLElement, runs: Run[]) {
  if (!runs.length) return
  let pos = 0
  for (const el of Array.from(row.children)) {
    const s = el.textContent || ''
    const start = pos
    pos += s.length
    const matches = runs.filter((r) => r.start < pos && r.end > start).sort((a, b) => a.start - b.start)
    if (!matches.length) continue
    el.textContent = ''
    let offset = 0
    for (const run of matches) {
      const a = Math.max(0, run.start - start),
        b = Math.min(s.length, run.end - start)
      const link = document.createElement('span')
      link.dataset.web = link.dataset.hint = run.url
      link.textContent = s.slice(a, b)
      el.append(s.slice(offset, a), link)
      offset = b
    }
    el.append(s.slice(offset))
  }
}
