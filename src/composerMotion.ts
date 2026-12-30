import { useLayoutEffect, useRef, type RefObject } from 'react'

function motion() {
  return (
    document.documentElement.dataset.motion === 'true' &&
    !document.body.matches('.resizing,.window-sizing') &&
    !matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}
const glide = { duration: 185, easing: 'cubic-bezier(.18,.76,.27,1)' }

// The native interface can be interactive immediately. Animate just the
// newly revealed control rows, leaving the transcript and its origin alone.
export function revealNative(host: HTMLElement, cut: number) {
  const screen = host.parentElement!
  const bottom = screen.clientHeight - host.offsetTop - host.offsetHeight
  host.style.setProperty('--native-bottom', Math.max(0, Math.min(32, bottom)) + 'px')
  if (!motion()) return
  const rows = host.querySelector('.xterm-screen .xterm-rows')?.children
  if (!rows) return
  for (let i = cut; i < Math.min(cut + 14, rows.length); i++) {
    rows[i].animate(
      [
        { opacity: 0.64, translate: '0 4px' },
        { opacity: 1, translate: '0 0' },
      ],
      glide,
    )
  }
}

export function useEditorSize(
  input: RefObject<HTMLTextAreaElement | null>,
  text: string,
  present: boolean,
  visible: boolean,
) {
  const animate = useRef<Animation | null>(null)
  const hadEditor = useRef(false)
  const resize = useRef<(smooth: boolean) => void>(() => {})
  useLayoutEffect(() => {
    const el = input.current
    if (!visible) {
      hadEditor.current = false
      return
    }
    if (!present || !el) return
    const host = el.closest<HTMLElement>('.compose-shell')!
    let width = 0
    let target = -1,
      frame = 0
    resize.current = (smooth) => {
      if (!el.isConnected || (!smooth && !el.value)) return
      const tween = smooth && target !== -1 && motion()
      const was = tween ? el.getBoundingClientRect().height : 0
      const scroll = el.value ? el.scrollTop : 0
      const inProgress = animate.current
      animate.current = null
      inProgress?.cancel()
      // The browser sizes an empty rows=1 textarea correctly at every
      // width. Avoid forcing layout in every pane as a divider moves.
      el.style.height = ''
      const height = el.value ? Math.min(146, el.scrollHeight) : 0
      if (height) el.style.height = height + 'px'
      if (scroll) el.scrollTop = scroll
      if (tween && (height !== target || inProgress)) {
        const end = el.getBoundingClientRect().height
        if (Math.abs(was - end) > 2)
          animate.current = el.animate([{ height: was + 'px' }, { height: end + 'px' }], {
            ...glide,
            duration: 145,
          })
      }
      if (animate.current)
        animate.current.onfinish = () => {
          animate.current = null
        }
      target = height
    }
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width
      if (next && next !== width) {
        width = next
        if (!el.value) return
        // A textarea can change its own scrollbar and flex size. Never
        // write the observed box recursively in the same observer delivery.
        if (!frame)
          frame = requestAnimationFrame(() => {
            frame = 0
            resize.current(false)
          })
      }
    })
    observer.observe(el)
    if (hadEditor.current && motion()) {
      host.animate(
        [
          { opacity: 0.3, translate: '0 7px' },
          { opacity: 1, translate: '0 0' },
        ],
        glide,
      )
    }
    hadEditor.current = true
    return () => {
      animate.current?.cancel()
      cancelAnimationFrame(frame)
      observer.disconnect()
      resize.current = () => {}
    }
  }, [input, present, visible])
  useLayoutEffect(() => {
    resize.current(true)
  }, [text, present, visible])
}
