import { Terminal } from '@xterm/xterm'

import { webUrl, snapshotLinks } from './webLinks'

// Consume whole escape sequences. Never replay clipboard, title, navigation
// or cursor operations. OSC 8 targets are data for the isolated reader.
function clean(line: string, styles: boolean) {
  return line.replace(
    /(?:\x1b\]|\x9d)([^\x07\x1b\x9c]*)(?:\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f]/g,
    (token, osc?: string) => {
      if (!styles) return ''
      if (osc?.startsWith('8;')) {
        const sep = osc.indexOf(';', 2)
        const url = sep < 0 ? '' : webUrl(osc.slice(sep + 1))
        return '\x1b]8;;' + url + '\x07'
      }
      return /^\x1b\[[0-9;:]*m$/.test(token) ? token : ''
    },
  )
}
export function safeRows(lines: string[]) {
  return lines.map((line) => clean(line, true)).join('\r\n')
}

// tmux can carry attributes over a physical newline. Replay only SGR
// since the last full reset, never the preceding text or control sequences.
export function stylesBefore(lines: string[], from: number) {
  const prefix: string[] = []
  for (let i = from - 1; i >= 0; i--) {
    if (!lines[i].includes('\x1b[')) continue
    const styles = lines[i].match(/\x1b\[[0-9;:]*m/g)
    if (!styles) continue
    for (let j = styles.length - 1; j >= 0; j--) {
      if (styles[j] === '\x1b[0m' || styles[j] === '\x1b[m') return prefix.reverse().join('')
      prefix.push(styles[j])
    }
  }
  return prefix.reverse().join('')
}

// Keep one immutable capture for stable selection while the remote screen
// changes. Only materialize cells near the viewport. A wide 5000-line grid
// otherwise allocates millions of blank cells even for one wheel tick.
export function historyBuffer(lines: string[], cols: number, rows: number) {
  const size = Math.max(32, rows)
  const pagesPerBlock = 8
  const perBlock = pagesPerBlock * size
  const cache = new Map<number, Terminal>()
  const loading = new Map<number, Promise<void>>()
  let wanted = new Set<number>()
  let firstBlock = -1,
    lastBlock = -1
  let disposed = false
  function load(i: number) {
    if (cache.has(i)) return
    const active = loading.get(i)
    if (active) return active
    const from = i * perBlock
    const chunk = lines.slice(from, from + perBlock)
    const term = new Terminal({ cols: cols + 1, rows: 1, scrollback: chunk.length, disableStdin: true })
    const pending = new Promise<void>((done) =>
      term.write(stylesBefore(lines, from) + safeRows(chunk), done),
    )
      .then(() => {
        if (!disposed && wanted.has(i)) cache.set(i, term)
        else term.dispose()
      })
      .finally(() => loading.delete(i))
    loading.set(i, pending)
    return pending
  }
  function prepare(first: number, last: number) {
    const left = Math.floor(first / pagesPerBlock),
      right = Math.floor(last / pagesPerBlock)
    if (disposed || (left === firstBlock && right === lastBlock && !loading.size)) return
    firstBlock = left
    lastBlock = right
    const next = new Set<number>()
    for (let i = left; i <= right; i++) next.add(i)
    wanted = next
    for (const [i, term] of cache) {
      if (!next.has(i)) {
        term.dispose()
        cache.delete(i)
      }
    }
    const pending: Promise<void>[] = []
    for (const i of next) {
      const job = load(i)
      if (job) pending.push(job)
    }
    if (pending.length) return Promise.all(pending)
  }
  const end = Math.ceil(lines.length / size) - 1
  return {
    size,
    length: lines.length,
    prepare,
    warm: () => prepare(Math.max(0, end - 1), end),
    line(y: number) {
      return cache.get(Math.floor(y / perBlock))?.buffer.active.getLine(y % perBlock)
    },
    links(y: number) {
      const term = cache.get(Math.floor(y / perBlock))
      const line = term?.buffer.active.getLine(y % perBlock)
      return term && line ? snapshotLinks(term, line) : []
    },
    text: () => lines.map((line) => clean(line, false).trimEnd()),
    dispose() {
      disposed = true
      for (const term of cache.values()) term.dispose()
      cache.clear()
    },
  }
}
