import { markLinks, snapshotLinks } from './webLinks'
import { styleMessages } from './messageRows'
import { onServer, slotOf, raw } from './routes'
import type { Terminal, IBufferLine, IBufferCell } from '@xterm/xterm'
import { fragmentCut, redrawWindow, nativeChoice } from './footerView'
import { readFrame } from './nativeComposer'
import { scrollMotion } from './wheel'
import { historyBuffer } from './historyBuffer'

type Snapshot = ReturnType<typeof historyBuffer>

// Only one idle capture is worth keeping for a quick return. Active readers
// keep their own snapshots and never evict each other.
let spare: (() => void) | undefined

// Share a small budget for undecoded, idle snapshots across visible panes.
// Keep open readers and the most recently closed one independent.
const previews = new Map<symbol, { lines: string[]; weight: number }>()
function remember(key: symbol, lines: string[]) {
  const weight = lines.reduce((n, line) => n + line.length * 2 + 32, 0)
  const budget = 1024 * 1024
  if (weight > budget) return
  previews.delete(key)
  let used = weight
  for (const item of previews.values()) used += item.weight
  for (const [id, item] of previews) {
    if (used <= budget) break
    previews.delete(id)
    used -= item.weight
  }
  previews.set(key, { lines, weight })
}

function paintRow(line: IBufferLine, cell: IBufferCell, width: number, row: number) {
  const div = document.createElement('div')
  div.style.height = div.style.lineHeight = row + 'px'
  let span: HTMLSpanElement | undefined,
    content = '',
    lastFg = -1,
    lastBg = -1,
    lastStyle = -1,
    count = 0
  const finish = () => {
    if (!span) return
    span.style.width = width * count + 'px'
    span.textContent = content
    div.appendChild(span)
    count = 0
    content = ''
  }
  for (let x = 0; x < line.length - 1; x++) {
    if (!line.getCell(x, cell) || cell.getWidth() === 0) continue
    const fg = cell.getFgColor(),
      bg = cell.getBgColor()
    // Compare palette and RGB separately without allocating a style key per cell.
    const style =
      (cell.isBold() ? 1 : 0) |
      (cell.isDim() ? 2 : 0) |
      (cell.isItalic() ? 4 : 0) |
      (cell.isInverse() ? 8 : 0) |
      (cell.isUnderline() ? 16 : 0) |
      (cell.isStrikethrough() ? 32 : 0) |
      (cell.isFgRGB() ? 64 : 0) |
      (cell.isBgRGB() ? 128 : 0)
    if (!span || fg !== lastFg || bg !== lastBg || style !== lastStyle) {
      finish()
      span = document.createElement('span')
      const inverse = cell.isInverse()
      const color = (n: number, rgb: boolean, foreground: boolean) => {
        const prop = foreground ? 'color' : 'backgroundColor'
        if (n === -1) {
          if (inverse) span!.style[prop] = foreground ? 'var(--bg)' : 'var(--fg)'
        } else if (rgb) span!.style[prop] = '#' + n.toString(16).padStart(6, '0')
        else span!.classList.add((foreground ? 'xterm-fg-' : 'xterm-bg-') + n)
      }
      color(fg, cell.isFgRGB(), !inverse)
      color(bg, cell.isBgRGB(), !!inverse)
      if (cell.isBold()) span.classList.add('xterm-bold')
      if (cell.isItalic()) span.classList.add('xterm-italic')
      if (cell.isDim()) span.classList.add('xterm-dim')
      if (cell.isUnderline()) span.style.textDecoration = 'underline'
      if (cell.isStrikethrough()) span.style.textDecoration = 'line-through'
      lastFg = fg
      lastBg = bg
      lastStyle = style
    }
    count += cell.getWidth()
    content += cell.isInvisible() ? ' '.repeat(cell.getWidth()) : cell.getChars() || ' '
  }
  finish()
  return div
}

function mount(host: HTMLElement, t: Terminal, old: Snapshot, cut: number, exit: () => void) {
  const screen = host.querySelector<HTMLElement>('.xterm-screen')!
  const rendered = screen.querySelector<HTMLElement>('.xterm-rows')!
  const row = parseFloat(screen.style.height) / t.rows
  const width = parseFloat(screen.style.width) / t.cols
  const height = Math.round(old.length * row)
  // A tall composer can clip the top of the live grid before its resize
  // reaches tmux. Start from the displayed origin, not the hidden top row.
  const bottom = height + Math.max(0, -t.element!.offsetTop)
  const viewport = document.createElement('div')
  const owner = Array.from(t.element!.classList).find((c) => c.startsWith('xterm-dom-renderer-owner-'))
  viewport.className = 'history-scroll' + (owner ? ' ' + owner : '')
  viewport.role = 'region'
  viewport.ariaLabel = '终端回看'
  viewport.style.bottom = Math.max(0, -parseFloat(getComputedStyle(host).marginBottom)) + 'px'
  const track = rendered.cloneNode(false) as HTMLElement
  track.removeAttribute('aria-hidden')
  track.classList.add('history-track')
  track.style.height = 'calc(100% + ' + bottom + 'px)'
  // These rows are already painted by the live terminal. Keep the exact
  // glyph widths, decorations and colors, and omit the native input footer.
  const live = document.createElement('div')
  live.className = 'history-live'
  live.style.top = height + 'px'
  for (let i = 0; i < cut; i++) {
    const line = rendered.children[i]
    if (line) {
      const snapshot = line.cloneNode(true) as HTMLElement
      const source = t.buffer.active.getLine(t.buffer.active.viewportY + i)
      if (source) markLinks(snapshot, snapshotLinks(t, source))
      live.appendChild(snapshot)
    }
  }
  track.append(live)
  viewport.append(track)
  host.append(viewport)
  host.classList.add('reviewing')
  const cell = t.buffer.active.getNullCell()
  const pages = new Map<number, HTMLElement>()
  const size = old.size
  // Keep one page on either side of the viewport. Movement within this
  // window uses the browser's compositor, with no React updates.
  let moved = false,
    disposed = false,
    painting = false
  const display = () => {
    if (viewport.scrollTop >= bottom - 0.5) {
      if (moved) {
        exit()
        return
      }
    } else moved = true
    const first = Math.max(0, Math.floor(viewport.scrollTop / (size * row)) - 1)
    const last = Math.min(Math.ceil(old.length / size) - 1, first + 3)
    // Coalesce scroll events while a block is decoding. Re-read the
    // current viewport on completion, even after a long scrollbar jump.
    if (painting || disposed) return
    const pending = old.prepare(first, last)
    if (pending) {
      painting = true
      void pending.then(
        () => {
          painting = false
          if (!disposed) display()
        },
        () => {
          if (!disposed) exit()
        },
      )
      return
    }
    for (const [i, el] of pages) {
      if (i < first || i > last) {
        el.remove()
        pages.delete(i)
      }
    }
    let changed = false
    for (let i = last; i >= first; i--) {
      if (pages.has(i)) continue
      const block = document.createElement('div')
      block.className = 'history-lines'
      block.style.top = i * size * row + 'px'
      for (let y = i * size; y < Math.min(old.length, (i + 1) * size); y++) {
        const renderedRow = paintRow(old.line(y)!, cell, width, row)
        markLinks(renderedRow, old.links(y))
        block.append(renderedRow)
      }
      track.insertBefore(block, pages.get(i + 1) || live)
      pages.set(i, block)
      changed = true
    }
    if (changed && !host.hasAttribute('data-native-input'))
      styleMessages(track.querySelectorAll<HTMLElement>('.history-lines > div'))
  }
  viewport.scrollTop = bottom
  display()
  viewport.addEventListener('scroll', display, { passive: true })
  const motion = scrollMotion(viewport, 'transcript')
  const selection = () => {
    const s = window.getSelection()
    if (!s || !s.anchorNode || !viewport.contains(s.anchorNode)) return ''
    if (s.anchorNode === viewport && s.focusNode === viewport && !s.isCollapsed) {
      // Select All includes non-mounted pages, but only on explicit copy.
      const text = old.text()
      for (const line of live.children) text.push(line.textContent?.trimEnd() ?? '')
      return text.join('\n')
    }
    return s.toString()
  }
  const copy = (e: ClipboardEvent) => {
    const text = selection()
    if (!text || !e.clipboardData) return
    e.clipboardData.setData('text/plain', text)
    e.preventDefault()
  }
  viewport.addEventListener('copy', copy)
  return {
    viewport,
    selection,
    move(dy: number, smooth: boolean) {
      motion.move(dy, smooth)
    },
    dispose() {
      disposed = true
      viewport.removeEventListener('copy', copy)
      viewport.removeEventListener('scroll', display)
      motion.dispose()
      host.classList.remove('reviewing')
      viewport.remove()
    },
  }
}

export function historyView(
  host: HTMLElement,
  t: Terminal,
  chatId: string,
  channelId: string,
  enabled: () => boolean,
  suspended: () => boolean,
) {
  const preview = Symbol()
  let view: ReturnType<typeof mount> | undefined, buffer: Snapshot | undefined
  let request: Promise<void> | undefined
  let dismissPicker: (() => void) | undefined
  let queued = 0,
    retry = 0
  let epoch = 0,
    pending = 0,
    stepped = false,
    version = 0,
    cacheVersion = -1,
    expiration = 0
  let redrawUntil = 0,
    fragmentTimer = 0
  let awaitingPrompt = true,
    earlyRows = 0,
    earlyDeadline = 0
  let warmTimer = 0,
    prefetched = -1,
    primed = false
  const discard = () => {
    previews.delete(preview)
    if (spare === discard) spare = undefined
    clearTimeout(expiration)
    buffer?.dispose()
    buffer = undefined
    cacheVersion = -1
  }
  const close = () => {
    const wasOpen = !!view || pending !== 0 || (!!queued && !dismissPicker)
    earlyRows = 0
    clearTimeout(fragmentTimer)
    fragmentTimer = 0
    clearTimeout(retry)
    retry = 0
    // The picker's own Escape may arrive after a delayed SSH reply.
    if (!dismissPicker) queued = 0
    pending = 0
    view?.dispose()
    view = undefined
    if (buffer) {
      if (cacheVersion !== version) discard()
      else {
        clearTimeout(expiration)
        if (spare !== discard) spare?.()
        spare = discard
        expiration = window.setTimeout(discard, 15000)
      }
    }
    return wasOpen
  }
  const clear = () => {
    clearTimeout(warmTimer)
    prefetched = -1
    primed = false
    queued = 0
    epoch++
    request = undefined
    close()
    discard()
  }
  const read = async () => {
    const token = epoch,
      stamp = version,
      cols = t.cols
    try {
      const rows = await onServer(slotOf(chatId))<string[]>('terminal_history', {
        chatId: raw(chatId),
        channelId,
        cols,
      })
      if (token !== epoch) return
      if (!enabled()) {
        if (suspended() && stamp === version) remember(preview, rows)
        return
      }
      if (!pending && stamp !== version) return
      if (!rows.length && t.element!.offsetTop >= 0) {
        pending = 0
        cacheVersion = stamp
        return
      }
      if (!pending) {
        remember(preview, rows)
        return
      }
      const data = historyBuffer(rows, cols, t.rows)
      await data.warm()
      if (token !== epoch || !enabled() || (!pending && stamp !== version)) {
        data.dispose()
        return
      }
      discard()
      buffer = data
      cacheVersion = stamp
    } catch {
      if (token !== epoch) return
      // Leave the live screen intact. The next gesture can request a fresh snapshot.
      pending = 0
    } finally {
      if (token === epoch) {
        request = undefined
        if (pending && enabled() && buffer) open()
        else close()
      }
    }
  }
  function open() {
    const frame = readFrame(t)
    if (!frame && pending < 0 && !nativeChoice(t)) {
      defer(pending, stepped)
      pending = 0
      return
    }
    if (!buffer || !frame || frame.kind !== 'input' || pending >= 0) {
      pending = 0
      return
    }
    clearTimeout(expiration)
    if (spare === discard) spare = undefined
    view = mount(host, t, buffer, host.hasAttribute('data-native-input') ? t.rows : frame.cut, close)
    const row = parseFloat(host.querySelector<HTMLElement>('.xterm-screen')!.style.height) / t.rows
    view.move(pending * row, stepped)
    pending = 0
  }
  // Prepare a settled full pane once before the pointer arrives. No
  // polling or repeated reads for streamed chunks. Hover can refresh an
  // invalidated snapshot, including the margins of an unfocused pane.
  const warm = (hover: boolean) => {
    if (
      !enabled() ||
      document.hidden ||
      document.body.matches('.resizing,.moving,.window-sizing') ||
      request ||
      buffer ||
      prefetched === version ||
      cacheVersion === version ||
      previews.has(preview) ||
      (!hover && primed) ||
      t.buffer.active.cursorY < t.rows - 7
    )
      return
    const frame = readFrame(t)
    if (!frame || frame.kind !== 'input' || frame.busy || frame.cut < t.rows - 10) return
    primed = true
    prefetched = version
    request = read()
  }
  const enter = () => {
    clearTimeout(warmTimer)
    warmTimer = window.setTimeout(() => warm(true), 16)
  }
  const root = host.parentElement!
  root.addEventListener('pointerenter', enter)
  const onWrite = t.onWriteParsed(() => {
    version++
    if (awaitingPrompt) {
      const frame = readFrame(t)
      if (frame || nativeChoice(t)) {
        awaitingPrompt = false
        const first = earlyRows
        earlyRows = 0
        if (frame?.kind === 'input' && first < 0 && performance.now() < earlyDeadline && enabled()) {
          begin(first, stepped)
          return
        }
      }
    }
    // A new prompt, tool approval or native menu must be visible immediately.
    if (view || pending) {
      const current = readFrame(t)
      if (
        current?.kind !== 'input' &&
        (current || fragmentCut(t, performance.now() < redrawUntil) === undefined)
      ) {
        if (current || nativeChoice(t)) clear()
        else if (!fragmentTimer)
          fragmentTimer = window.setTimeout(() => {
            fragmentTimer = 0
            if (readFrame(t)?.kind !== 'input') clear()
          }, 180)
      } else if (current?.kind === 'input') {
        clearTimeout(fragmentTimer)
        fragmentTimer = 0
      }
    } else {
      discard()
      if (!primed && enabled() && t.buffer.active.cursorY >= t.rows - 7) {
        clearTimeout(warmTimer)
        warmTimer = window.setTimeout(() => warm(false), 240)
      }
      if (queued && !dismissPicker) resume()
    }
  })
  const onResize = t.onResize(() => {
    redrawUntil = performance.now() + redrawWindow
    // Keep a reader on the same physical lines while the live grid reflows.
    // Never reopen this width-specific snapshot after returning to live output.
    version++
    if (!view) {
      // A late fit can invalidate an in-flight snapshot after the user has
      // already scrolled. Keep the gesture, never the old width's rows.
      const rows = pending + queued
      const early = earlyRows
      clear()
      earlyRows = early
      queued = rows
      if (queued)
        retry = window.setTimeout(() => {
          retry = 0
          resume()
        }, 90)
    }
  })
  const keyboard = (e: KeyboardEvent) => {
    if (e.isComposing || e.key !== 'Escape' || !(view || pending || (queued && !dismissPicker))) return
    e.stopPropagation()
    e.preventDefault()
    close()
  }
  // A split SSH write may erase the footer for a frame. Preserve the
  // gesture locally, never synthesize terminal keys or scroll an approval.
  function defer(rows: number, coarse: boolean) {
    queued = Math.min(0, queued + rows)
    stepped = coarse
    if (!fragmentTimer)
      fragmentTimer = window.setTimeout(() => {
        fragmentTimer = 0
        if (readFrame(t)?.kind === 'input') resume()
        else queued = 0
      }, 240)
  }
  function begin(rows: number, coarse: boolean) {
    const frame = readFrame(t)
    if (!frame && !nativeChoice(t)) {
      defer(rows, coarse)
      return
    }
    if (frame?.kind !== 'input') return
    clearTimeout(fragmentTimer)
    fragmentTimer = 0
    pending = Math.min(0, pending + rows)
    if (!pending) return
    stepped = coarse
    const cached = previews.get(preview)
    if (cached) {
      previews.delete(preview)
      buffer = historyBuffer(cached.lines, t.cols, t.rows)
      cacheVersion = version
    }
    if (buffer) open()
    else if (cacheVersion === version) pending = 0
    else if (!request) request = read()
  }
  function resume() {
    if (!queued || dismissPicker || retry) return
    const rows = queued
    queued = 0
    if (enabled()) begin(rows, stepped)
  }
  root.addEventListener('keydown', keyboard, true)
  return {
    resumeVisible() {
      if (!view && !buffer && !request && !previews.has(preview)) enter()
      if (queued) resume()
    },
    setPicker(dismiss?: () => void) {
      dismissPicker = dismiss
      resume()
    },
    move(e: WheelEvent, row: number, opening = false) {
      if (!enabled() && !opening) return
      clearTimeout(warmTimer)
      const rows = e.deltaY * (e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? t.rows : 1 / row)
      // The same pane handles the entire gesture even when the pointer
      // crosses from live glyphs onto the history overlay or padding.
      // WebKit can commit a native momentum event before dispatch. If it
      // already belongs to the reader, never apply its distance twice.
      if (!e.cancelable && view && e.target instanceof Node && view.viewport.contains(e.target)) return
      const coarse = !!e.deltaMode || (Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 36)
      e.preventDefault()
      e.stopPropagation()
      if (awaitingPrompt && (opening || !readFrame(t))) {
        earlyRows = Math.max(-t.rows * 4, Math.min(0, earlyRows + rows))
        earlyDeadline = performance.now() + 5000
        stepped = coarse
        return
      }
      if (view) {
        view.move(rows * row, coarse)
        return
      }
      // Wait for the native menu to close and restore the real input
      // prompt, keeping the full first gesture even on a slow SSH connection.
      if (dismissPicker || retry) {
        queued = Math.min(0, queued + rows)
        stepped = coarse
        dismissPicker?.()
        return
      }
      begin(rows, coarse)
    },
    close,
    clear,
    selection() {
      return view?.selection() || ''
    },
    selectAll() {
      if (!view) return false
      window.getSelection()?.selectAllChildren(view.viewport)
      return true
    },
    dispose() {
      clear()
      onWrite.dispose()
      onResize.dispose()
      root.removeEventListener('keydown', keyboard, true)
      root.removeEventListener('pointerenter', enter)
    },
  }
}
