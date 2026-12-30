import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { colorTheme } from '../Terminal'
import { type Look, fontStack } from '../preferences'
export function Shell({
  look,
  write,
  receive,
  hidden,
}: {
  look: Look
  hidden: boolean
  write: (data: { op: string; [k: string]: unknown }) => void
  receive: RefObject<((bytes: Uint8Array) => void) | null>
}) {
  const root = useRef<HTMLDivElement>(null),
    term = useRef<Terminal>(null)
  useLayoutEffect(() => {
    const node = root.current!
    const t = (term.current = new Terminal({
      allowTransparency: true,
      theme: colorTheme(look),
      fontFamily: fontStack(look.font),
      fontSize: look.size,
      scrollback: 600,
      cursorStyle: 'bar',
    }))
    const fit = new FitAddon()
    t.loadAddon(fit)
    t.open(node)
    fit.fit()
    t.focus()
    receive.current = (bytes) => t.write(bytes)
    write({ op: 'shell', action: 'start', cols: t.cols, rows: t.rows })
    t.onData((text) => write({ op: 'shell', action: 'input', text }))
    t.onResize((size) => write({ op: 'shell', action: 'resize', ...size }))
    const resize = new ResizeObserver(() => {
      if (node.clientWidth && node.clientHeight) fit.fit()
    })
    resize.observe(node)
    return () => {
      receive.current = null
      resize.disconnect()
      t.dispose()
    }
  }, [])
  useLayoutEffect(() => {
    if (term.current) term.current.options.theme = colorTheme(look)
  }, [look])
  return (
    <section className="thread-companion" hidden={hidden}>
      <div ref={root} className="pt-terminal" />
    </section>
  )
}
