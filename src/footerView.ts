import type { Terminal } from '@xterm/xterm'
import { revealNative } from './composerMotion'
import { readFrame, type Frame } from './nativeComposer'

export const redrawWindow = 1100
const rule = /^─{8}/
const local = /^Local\s+\^x b cycle$/

// Reflow can split a rule, the chevron and even the grey prompt itself.
// This is only a clipping hint during a *known* redraw, never authorization
// to send input. Keep new prompts, numbered choices and approvals native.
export function redrawCut(line: (i: number) => string, cursor: number, end: number) {
  if (end < 0) return 0
  // Cursor reports describe the old grid. A wrap can displace it by several
  // lines. Match the footer itself and check for other interactive controls.
  let greeting = false,
    ruleAt: number | undefined
  for (let i = end; i >= Math.max(0, end - 10); i--) {
    const row = line(i)
    if (/^─*›/.test(row)) {
      // Old and new cells can overlap by a glyph at the seam. A
      // chevron appended to a full-width rule is a torn prompt, even
      // when only part of its placeholder was in this packet.
      const tail = row.slice(row.indexOf('›')).split('─', 1)[0].trimEnd()
      if (
        !tail.startsWith('› Ask Codex') &&
        !(row.startsWith('─') && '› Ask Codex to do anything'.startsWith(tail))
      )
        return
      if (i > 0 && !rule.test(row) && !/^─/.test(line(i - 1)) && !local.test(line(i - 1))) return
      while (i > 0 && /^─/.test(line(i - 1))) i--
      if (i > 0 && local.test(line(i - 1))) i--
      return i
    }
    if (/›|^\d+\.\s|enter select|esc back|\[y\/n\]/i.test(row)) return
    if (row.endsWith('?') && !row.endsWith('· ?')) return
    if (/^─/.test(row)) ruleAt = i
    if (/^Local\s+\^x b cycle\b/.test(row)) return i
    // tmux can write the header, a clipped cwd, and the tail of a rule in
    // distinct packets. Only hold a partial banner near the top of the grid.
    if (/^>_ OpenAI Codex\b|^[.\dv]*[…)]$|^~\//.test(row)) greeting = true
  }
  if (greeting && cursor <= 5 && end <= 9) return ruleAt ?? end + 1
}

// Codex sometimes clears a picker (CSI J) and draws its replacement in
// another SSH packet. Hold just the vacant area, never an incoming choice.
function clearedPicker(t: Terminal, previous: Frame) {
  const b = t.buffer.active
  if (b.cursorX !== 0 || b.cursorY > previous.cut + 1) return false
  if (previous.kind === 'input' && b.cursorY < previous.cut - 1) return false
  if (b.cursorY > 0) {
    const preceding = b.getLine(b.baseY + b.cursorY - 1)?.translateToString(true) ?? ''
    if (/[›?？]|enter select|esc back|\[y\/n\]/i.test(preceding)) return false
  }
  for (let i = Math.min(b.cursorY, previous.cut); i < t.rows; i++) {
    if (
      b
        .getLine(b.baseY + i)
        ?.translateToString(true)
        .trim()
    )
      return false
  }
  return true
}

function firstSlash(t: Terminal) {
  const b = t.buffer.active
  if (b.cursorX !== 3 || b.cursorY < 1) return false
  const row = (offset: number) =>
    b
      .getLine(b.baseY + b.cursorY + offset)
      ?.translateToString(true)
      .trim() ?? ''
  return row(0) === '› /' && rule.test(row(-1)) && rule.test(row(1))
}

function isIncompleteWrite(t: Terminal) {
  const b = t.buffer.active
  if (b.cursorY > 6) return false
  for (let i = 0; i < t.rows; i++) {
    const row = b
      .getLine(b.baseY + i)
      ?.translateToString(true)
      .trim()
    if (!row) continue
    if (i >= b.cursorY || /[›?？]|^\d+\.\s|enter|esc\b|\[y\/n\]/i.test(row)) return false
  }
  return true
}

export function fragmentCut(t: Terminal, resizing = false): number | undefined {
  const b = t.buffer.active
  const line = (i: number) =>
    i < 0
      ? ''
      : (b
          .getLine(b.baseY + i)
          ?.translateToString(true)
          .trim() ?? '')
  let end = t.rows - 1
  while (end >= 0 && !line(end)) end--
  if (end < 0) return 0
  if (resizing) {
    const wrapped = redrawCut(line, b.cursorY, end)
    if (wrapped !== undefined) return wrapped
  }
  const last = line(end)
  if (/^─{8,}$/.test(last)) {
    const middle = line(end - 1)
    if (/^›\s*Ask Cod/.test(middle) || middle === '›') return Math.max(0, end - 2)
    if (!middle || end === b.cursorY - 1 || b.cursorY === end) return end
  }
  if ((last === '›' || '› Ask Codex to do anything'.startsWith(last)) && /^─{8,}$/.test(line(end - 1)))
    return end - 1
  if (/^Local\s+\^x b cycle$/.test(last)) return end
}

// A wrapped, six-row footer can displace *all* transcript rows from
// a very short PTY for one packet. Keep at most eight rendered lines for
// that gap, once per resize gesture. Never clone an editor or a live TTY.
function lastRows(root: HTMLElement, screen: HTMLElement) {
  let copy: HTMLElement | undefined
  const clear = () => {
    copy?.remove()
    copy = undefined
  }
  return {
    remember(cut: number) {
      if (!copy && cut > 0 && cut <= 12) {
        const live = screen.querySelector<HTMLElement>('.xterm-rows')
        if (!live) return
        const rows = live.cloneNode(false) as HTMLElement
        rows.setAttribute('aria-hidden', 'true')
        rows.classList.add('last-rows')
        for (let i = 0; i < Math.min(8, cut); i++) {
          const row = live.children[i]
          if (!row || /^\s*(?:─|Local\s+\^x b cycle|› Ask Codex)/.test(row.textContent || '')) break
          rows.append(row.cloneNode(true))
        }
        if (rows.textContent?.trim()) copy = rows
      }
    },
    present(gap: boolean) {
      if (!copy) return 0
      if (!gap) {
        if (copy.isConnected) copy.remove()
        return 0
      }
      if (!copy.isConnected) root.append(copy)
      return copy.childElementCount
    },
    clear,
  }
}

export type FooterState = {
  frame: Frame | null
  input: Frame | null
  reserved?: number
  resizingUntil?: number
  accessRequestedUntil?: number
}
// A normal streamed reply can arrive between erase and repaint, even when
// the window has never resized. Yield immediately to real interactive choices.
export function nativeChoice(t: Terminal) {
  const b = t.buffer.active
  for (let i = t.rows - 1; i >= Math.max(0, b.cursorY - 3); i--) {
    const s = b
      .getLine(b.baseY + i)
      ?.translateToString(true)
      .trim()
    if (
      s &&
      /^(?:›\s*)?\d+[.)]\s|\[y\/n\]|enter select|esc back|(?:allow|approve|proceed|would you like)\b.*\?/i.test(
        s,
      )
    )
      return true
  }
  return false
}

export function observeFooter(t: Terminal, stable: FooterState, show: (next: Frame | null) => void) {
  const root = t.element!
  const host = root.parentElement!
  const screen = root.querySelector<HTMLElement>('.xterm-screen')!
  let raf = 0,
    retry = 0,
    settle = 0,
    last = JSON.stringify(stable.frame)
  let provisionalSince: number | undefined
  let sized = false,
    redrawUntil = stable.resizingUntil ?? 0
  const prior = lastRows(root, screen)
  const rows = screen.querySelector<HTMLElement>('.xterm-rows')?.children
  const clip = (cut: number, drawing = false) => {
    const row = (parseFloat(screen.style.height) || screen.offsetHeight) / t.rows
    if (!row) return
    // The parser can be one paint ahead of the DOM. Constrain the clip
    // against the actual rendered rows as well, including stale wrapped rules.
    if (rows && performance.now() < redrawUntil && (drawing || stable.input)) {
      for (let i = Math.max(0, cut - 7); i < cut; i++) {
        const line = rows[i]?.textContent?.trim()
        if (line && (rule.test(line) || local.test(line))) {
          cut = i
          break
        }
      }
      cut = prior.present(cut <= 0) || cut
    } else prior.present(false)
    const height = Math.floor(Math.min(t.rows, Math.max(cut, 0)) * row) + 'px'
    const overlap = Math.floor(row * (stable.reserved ?? 4)) + 'px'
    if (height !== root.style.maxHeight) {
      root.style.maxHeight = height
      root.style.setProperty('--transcript-height', height)
    }
    if (host.style.getPropertyValue('--overlap') !== overlap)
      host.style.setProperty('--overlap', overlap)
  }
  const refresh = () => {
    raf = 0
    clearTimeout(retry)
    const previous = stable.frame
    let next = readFrame(t)
    // Only a verified selection made through this very terminal may bridge
    // an interrupted permission redraw. A matching notice is still required;
    // this flag can never send a key or confirm access.
    const expectingAccess = (stable.accessRequestedUntil ?? 0) > performance.now()
    if (!next && previous) {
      const now = performance.now()
      const fragment = clearedPicker(t, previous) ? previous.cut : fragmentCut(t, now < redrawUntil)
      provisionalSince ??= now
      // Sometimes the warning title arrives before the options. The
      // buttons are disabled until the actual confirmation is complete.
      // Other native approvals should interrupt the desktop input at once.
      const merging =
        fragment === undefined &&
        !sized &&
        ((previous.kind === 'permissions' && expectingAccess) ||
          (previous.kind === 'input' &&
            (firstSlash(t) ||
              (now < redrawUntil && t.buffer.active.cursorX === 0 && isIncompleteWrite(t)))))
      const transient =
        previous.kind === 'input' && !sized && fragment === undefined && !merging && !nativeChoice(t)
      const hold = transient ? 160 : merging ? (expectingAccess ? 220 : 85) : redrawWindow
      // Resize alone only reflows the *old* local grid. Wait for a real
      // write. On a partial redraw use a bounded hold, even across Settings.
      // Unrecognized screens fall back to native controls.
      if ((sized || fragment !== undefined || merging || transient) && now - provisionalSince < hold) {
        clip(Math.min(previous.cut, fragment ?? previous.cut, t.rows - 4), previous.kind === 'input')
        retry = window.setTimeout(refresh, Math.max(1, hold + 1 - (now - provisionalSince)))
        return
      }
    }
    provisionalSince = undefined
    if (next?.kind === 'confirm-access') {
      stable.accessRequestedUntil = undefined
      if (!expectingAccess && previous?.kind !== 'permissions' && previous?.kind !== 'confirm-access')
        next = null
      else if (stable.input) next.cut = Math.min(stable.input.cut, next.cut)
    }
    if (next) {
      // Short panes otherwise spend almost their entire viewport drawing
      // native controls hidden under our one-line editor. Reserve only the
      // rows that Codex actually displayed, up to six in a compact split.
      if (next.kind === 'input' && !sized) {
        const b = t.buffer.active
        let end = Math.min(t.rows - 1, b.cursorY + 4)
        while (
          end > b.cursorY &&
          !b
            .getLine(b.baseY + end)
            ?.translateToString(true)
            .trim()
        )
          end--
        stable.reserved = Math.max(4, Math.min(6, end + 1 - next.cut))
      }
      clip(next.cut)
      if (
        (next.kind === 'permissions' ||
          next.kind === 'confirm-access' ||
          (!next.model && (next.access || performance.now() < redrawUntil))) &&
        stable.input
      ) {
        next.model = stable.input.model
        next.effort = stable.input.effort
        next.speed = stable.input.speed
      }
      if (next.kind === 'input') {
        const last = stable.input?.access
        // A truncated reviewer is not a new permission preset.
        if (next.access === '工作区写入' && (last === 'Ask for approval' || last === 'Approve for me'))
          next.access = last
        stable.input = next
      }
    } else if (previous) {
      stable.input = null
      prior.clear()
      revealNative(host, previous.cut)
      root.style.removeProperty('max-height')
      root.style.removeProperty('--transcript-height')
      host.style.removeProperty('--overlap')
    }
    stable.frame = next
    const key = JSON.stringify(next)
    if (key !== last) {
      last = key
      show(next)
    }
  }
  function schedule() {
    if (!raf) raf = requestAnimationFrame(refresh)
  }
  // A line of dashes may be genuine transcript text. Once the last
  // packet has settled, reapply the exact native cut even on a quiet PTY.
  function settleAtDeadline() {
    clearTimeout(settle)
    const left = redrawUntil - performance.now()
    if (left > 0)
      settle = window.setTimeout(() => {
        redrawUntil = 0
        prior.clear()
        schedule()
      }, Math.ceil(left))
  }
  settleAtDeadline()
  const render = t.onRender(() => {
    if (!stable.frame || (performance.now() >= redrawUntil && !raf)) return
    cancelAnimationFrame(raf)
    refresh()
  })
  const writes = t.onWriteParsed(() => {
    sized = false
    schedule()
  })
  const resize = t.onResize(() => {
    if (stable.frame) {
      sized = true
      provisionalSince = undefined
      stable.resizingUntil = redrawUntil = performance.now() + redrawWindow
      settleAtDeadline()
      if (stable.frame.kind === 'input') prior.remember(stable.frame.cut)
      clip(Math.min(stable.frame.cut, t.rows - 4), true)
    }
    schedule()
  })
  refresh()
  return () => {
    prior.clear()
    cancelAnimationFrame(raf)
    clearTimeout(retry)
    render.dispose()
    clearTimeout(settle)
    writes.dispose()
    resize.dispose()
  }
}
