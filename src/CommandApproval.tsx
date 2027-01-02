import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Terminal } from '@xterm/xterm'
import { readFrame } from './nativeComposer'

type Option = { row: number; count: number; width: number; key: string; label: string }
function inspect(t: Terminal) {
  const b = t.buffer.active
  if (b.viewportY !== b.baseY || t.modes.mouseTrackingMode !== 'none' || readFrame(t)) return null
  const rows = Array.from(
    { length: t.rows },
    (_, i) =>
      b
        .getLine(b.baseY + i)
        ?.translateToString(true)
        .trim() || '',
  )
  while (rows.length && !rows.at(-1)) rows.pop()
  const hint = /^Press enter to confirm or esc to cancel(?: or o to open thread)?$/i
  let footer = rows.length - 1
  while (footer >= 0 && footer >= rows.length - 3 && !rows[footer].startsWith('Press ')) footer--
  if (footer < 0 || !hint.test(rows.slice(footer).join(' '))) return null
  const title = rows.findIndex((row, i) =>
    row.startsWith('Would you like') || row.startsWith('Do you want')
      ? /^(?:Would you like to (?:run the following command|grant these permissions|make the following edits|send input to the existing terminal)|Do you want to approve network access to .+?)\?/.test(
          rows.slice(i, i + 3).join(' '),
        )
      : false,
  )
  if (title < 0) return null
  const options: Option[] = []
  let selected = 0
  for (let i = title + 1; i < footer; i++) {
    if (!/^(?:›\s*)?\d+\.\s+(?:Yes|No),/.test(rows[i])) continue
    const start = i
    let text = rows[i]
    while (
      !/\([a-z]+\)$/i.test(text) &&
      i + 1 < footer &&
      rows[i + 1] &&
      !/^(?:›\s*)?\d+\./.test(rows[i + 1])
    )
      text += ' ' + rows[++i]
    const match = text.match(/^(›\s*)?(\d+)\.\s+((?:Yes|No), .+ \((y|p|a|d|r|n|esc)\))$/)
    if (!match || Number(match[2]) !== options.length + 1) return null
    if (match[1]) selected++
    const key = match[4] === 'esc' ? '\x1b' : match[4]
    if (options.some((o) => o.key === key)) return null
    const width = i === start ? Math.min(t.cols, text.length + 6) : t.cols
    options.push({ row: start, count: i - start + 1, width, label: match[3], key })
  }
  if (selected !== 1 || options[0]?.key !== 'y' || !options.at(-1)?.label.startsWith('No,')) return null
  return { options, screen: rows.join('\n') }
}

// Hit targets sit over the native rows. Never replay a click on a redrawn prompt.
export function CommandApproval({ t }: { t: Terminal }) {
  const [view, set] = useState<ReturnType<typeof inspect>>(null)
  useLayoutEffect(() => {
    let raf = 0
    const update = () => {
      raf = 0
      set(inspect(t))
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    const events = [t.onWriteParsed(schedule), t.onResize(schedule), t.onScroll(schedule)]
    update()
    return () => {
      cancelAnimationFrame(raf)
      events.forEach((e) => e.dispose())
    }
  }, [t])
  const screen = t.element?.querySelector('.xterm-screen')
  if (!view || !screen) return null
  return createPortal(
    view.options.map(({ key, row, label, count, width }) => (
      <button
        type="button"
        key={view.screen + key}
        className="native-approval-option"
        aria-label={label}
        data-hint={label}
        style={{
          top: (row * 100) / t.rows + '%',
          height: (count * 100) / t.rows + '%',
          width: (width * 100) / t.cols + '%',
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => {
          e.stopPropagation()
          e.preventDefault()
        }}
        onClick={(e) => {
          e.stopPropagation()
          if (t.hasSelection() || inspect(t)?.screen !== view.screen) return
          set(null)
          t.focus()
          t.input(key)
        }}
      />
    )),
    screen,
  )
}
