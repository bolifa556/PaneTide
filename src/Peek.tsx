import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'

type Entry = { anchor: HTMLElement; render: () => ReactNode; kind: string }
type Control = {
  show: (anchor: HTMLElement, render: () => ReactNode, kind?: string, immediate?: boolean) => void
  refresh: (anchor: HTMLElement, render: () => ReactNode) => void
  leave: () => void
  hide: () => void
}
const PeekContext = createContext<Control | null>(null)
export const usePeek = () => useContext(PeekContext)!

// One surface for every row. Only the first hover pays the full delay.
export function PeekProvider({ children }: { children: ReactNode }) {
  const [entry, render] = useState<Entry>()
  const layer = useRef<HTMLDivElement>(null)
  const control = useMemo(() => {
    let timer = 0,
      skipUntil = 0,
      current: Entry | undefined
    function retain() {
      clearTimeout(timer)
    }
    function hide() {
      retain()
      if (current) {
        if (current.kind === 'ui-hint') skipUntil = performance.now() + 300
        current.anchor.removeAttribute('data-peek')
        current = undefined
        render(undefined)
      }
    }
    function leave() {
      retain()
      timer = window.setTimeout(hide, current?.kind === 'quota-detail' ? 150 : 125)
    }
    function show(anchor: HTMLElement, body: () => ReactNode, kind = 'project-info', immediate = false) {
      retain()
      timer = window.setTimeout(
        () => {
          if (!anchor.isConnected) {
            hide()
            return
          }
          current?.anchor.removeAttribute('data-peek')
          anchor.setAttribute('data-peek', '')
          current = { anchor, render: body, kind }
          render(current)
        },
        immediate || (kind === 'ui-hint' && performance.now() < skipUntil)
          ? 0
          : current
            ? 38
            : kind === 'quota-detail'
              ? 180
              : kind === 'pt-file-hint'
                ? 230
                : kind === 'ui-hint'
                  ? 150
                  : 450,
      )
    }
    function refresh(anchor: HTMLElement, body: () => ReactNode) {
      if (current?.anchor !== anchor) return
      current = { ...current, render: body }
      render(current)
    }
    return { hide, leave, show, retain, refresh }
  }, [])
  useLayoutEffect(() => {
    let anchor: HTMLElement | undefined
    const over = (e: PointerEvent | FocusEvent) => {
      if (
        e instanceof FocusEvent &&
        (!(e.target instanceof Element) || !e.target.matches(':focus-visible'))
      )
        return
      if (
        (e instanceof PointerEvent && (e.pointerType === 'touch' || e.buttons)) ||
        !(e.target instanceof Element)
      )
        return
      const el = e.target.closest<HTMLElement>('[data-hint]')
      const label = el?.dataset.hint?.trim()
      if (
        !el ||
        !label ||
        el === anchor ||
        el.closest(
          '[data-peek],.rail-peek,.pt-shine,.quota-strip,.pt-path,[data-state=open][aria-expanded=true]',
        )
      )
        return
      const visible = el.textContent?.trim() || ''
      if (
        visible &&
        el.scrollWidth <= el.clientWidth + 1 &&
        el.scrollHeight <= el.clientHeight + 1 &&
        (label === visible ||
          visible.includes(label) ||
          el.matches('.agent-line,.handle,.model-trigger'))
      )
        return
      anchor = el
      control.show(el, () => label, 'ui-hint')
    }
    const out = (e: PointerEvent | FocusEvent) => {
      if (!anchor || (e.relatedTarget instanceof Node && anchor.contains(e.relatedTarget))) return
      anchor = undefined
      control.hide()
    }
    window.addEventListener('focusin', over, true)
    window.addEventListener('focusout', out, true)
    window.addEventListener('pointerover', over, true)
    window.addEventListener('pointerout', out, true)
    const close = (e: Event) => {
      if (!layer.current?.contains(e.target as Node)) control.hide()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') control.hide()
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', control.hide)
    window.addEventListener('blur', control.hide)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('focusin', over, true)
      window.removeEventListener('focusout', out, true)
      window.removeEventListener('pointerover', over, true)
      window.removeEventListener('pointerout', out, true)
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', control.hide)
      window.removeEventListener('blur', control.hide)
      window.removeEventListener('keydown', key)
      control.hide()
    }
  }, [control])
  useLayoutEffect(() => {
    const el = layer.current
    if (!entry || !el) return
    if (!entry.anchor.isConnected) {
      control.hide()
      return
    }
    if (entry.kind === 'quota-detail') {
      const rail = entry.anchor.closest('.rail') ?? document.querySelector('.rail')
      const origin = entry.anchor.closest('.quota-more-menu, .quota-rail')
      if (!rail || !origin) return control.hide()
      const align = () => {
        if (!entry.anchor.isConnected || !origin.isConnected) return control.hide()
        const bounds = rail.getBoundingClientRect()
        const bottom = origin.getBoundingClientRect().top - 8
        const inset = 11
        el.style.left = Math.max(4, bounds.left + inset) + 'px'
        el.style.width = Math.max(1, bounds.width - inset * 2) + 'px'
        el.style.bottom = Math.max(4, innerHeight - bottom) + 'px'
        el.style.maxHeight = Math.max(56, bottom - 8) + 'px'
        el.style.removeProperty('top')
      }
      align()
      const watch = new ResizeObserver(align)
      watch.observe(rail)
      watch.observe(origin)
      watch.observe(entry.anchor)
      return () => watch.disconnect()
    }
    for (const name of ['width', 'bottom', 'max-height']) el.style.removeProperty(name)
    const rect = entry.anchor.getBoundingClientRect()
    if (entry.kind === 'project-info search-tip') {
      const panel = entry.anchor.closest('.dialog')?.getBoundingClientRect() ?? rect
      const outside = panel.right + el.offsetWidth + 16 <= innerWidth
      const left = outside ? panel.right + 8 : rect.left
      const top = outside
        ? rect.top
        : rect.bottom + el.offsetHeight + 16 < innerHeight
          ? rect.bottom + 8
          : rect.top - el.offsetHeight - 8
      el.style.left = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, left)) + 'px'
      el.style.top = Math.max(8, Math.min(innerHeight - el.offsetHeight - 8, top)) + 'px'
      return
    }
    const hint = entry.kind === 'pt-file-hint' || entry.kind === 'ui-hint'
    const right = hint
      ? entry.kind === 'ui-hint'
        ? rect.left + (rect.width - el.offsetWidth) / 2
        : rect.left
      : (entry.anchor.closest('.rail, .quota-more-menu') || entry.anchor).getBoundingClientRect().right +
        9
    const offset = entry.kind === 'ui-hint' ? 2 : 7
    const above = rect.top - el.offsetHeight - offset
    const agent = entry.kind === 'agent-detail'
    const top = agent
      ? rect.bottom + el.offsetHeight + 14 <= innerHeight
        ? rect.bottom + 6
        : above
      : hint
        ? above >= 8
          ? above
          : rect.bottom + offset
        : rect.top
    el.style.top = Math.max(8, Math.min(innerHeight - el.offsetHeight - 8, top)) + 'px'
    el.style.left =
      Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, agent ? rect.left : right)) + 'px'
  })
  return (
    <PeekContext.Provider value={control}>
      {children}
      {entry &&
        createPortal(
          <div
            className={'rail-peek ' + entry.kind}
            ref={layer}
            role={
              entry.kind === 'ui-hint' ||
              entry.kind === 'pt-file-hint' ||
              entry.kind === 'agent-detail' ||
              entry.kind === 'project-info search-tip'
                ? 'tooltip'
                : 'dialog'
            }
            onPointerEnter={control.retain}
            onPointerLeave={control.leave}
          >
            {entry.render()}
          </div>,
          document.body,
        )}
    </PeekContext.Provider>
  )
}
