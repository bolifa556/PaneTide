import { useRef, type PointerEvent as ReactPointer } from 'react'
import type { Model } from './useWorkspace'
import { clamp } from './layout'
import { planDock, type Proposal } from './docking'
import { guardSelection } from './windowDrag'

export function pointer(
  e: ReactPointer,
  move: (x: number, y: number, free: boolean) => void,
  finish: (cancel: boolean) => void,
  threshold = 0,
) {
  if (e.button !== 0 || !e.isPrimary) return
  const target = e.currentTarget as HTMLElement
  const id = e.pointerId
  const releaseSelection = guardSelection()
  if (!threshold) e.preventDefault()
  let x = e.clientX,
    y = e.clientY,
    frame = 0,
    free = e.altKey,
    started = false
  const startX = x,
    startY = y
  const paint = () => {
    frame = 0
    move(x, y, free)
  }
  function update(ev: PointerEvent) {
    if (ev.pointerId !== id) return
    x = ev.clientX
    y = ev.clientY
    free = ev.altKey
    if (!started) {
      if (Math.hypot(x - startX, y - startY) < threshold) return
      started = true
      if (target.isConnected) target.setPointerCapture(id)
      document.body.classList.add('moving')
      window.getSelection()?.removeAllRanges()
    }
    if (!frame) frame = requestAnimationFrame(paint)
  }
  function done(cancel = false) {
    releaseSelection()
    target.removeEventListener('lostpointercapture', abort)
    window.removeEventListener('pointermove', update, true)
    window.removeEventListener('pointerup', up, true)
    window.removeEventListener('pointercancel', abort, true)
    window.removeEventListener('keydown', escape, true)
    window.removeEventListener('keydown', option, true)
    window.removeEventListener('keyup', option, true)
    window.removeEventListener('blur', abort)
    cancelAnimationFrame(frame)
    document.body.classList.remove('moving')
    if (started && !cancel) paint()
    if (started) {
      // WebKit can synthesize a click on the old sidebar item even after
      // Escape releases pointer capture. Guard through that physical release,
      // never through the next press or keyboard activation.
      function clear() {
        window.removeEventListener('click', swallow, true)
        window.removeEventListener('pointerup', release, true)
        window.removeEventListener('pointerdown', clear, true)
      }
      function swallow(ev: MouseEvent) {
        if (!ev.detail) return
        clear()
        ev.preventDefault()
        ev.stopImmediatePropagation()
      }
      function release() {
        setTimeout(clear, 0)
      }
      window.addEventListener('click', swallow, true)
      window.addEventListener('pointerdown', clear, true)
      if (cancel) window.addEventListener('pointerup', release, { capture: true, once: true })
      else release()
    }
    finish(cancel || !started)
    if (target.hasPointerCapture(id)) target.releasePointerCapture(id)
  }
  function up(ev: PointerEvent) {
    if (ev.pointerId === id) {
      x = ev.clientX
      y = ev.clientY
      free = ev.altKey
      done()
    }
  }
  function abort() {
    done(true)
  }
  function escape(ev: KeyboardEvent) {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopImmediatePropagation()
      abort()
    }
  }
  function option(ev: KeyboardEvent) {
    if (ev.key !== 'Alt' || ev.repeat) return
    free = ev.type === 'keydown'
    if (started && !frame) frame = requestAnimationFrame(paint)
  }
  window.addEventListener('keydown', option, true)
  window.addEventListener('keyup', option, true)
  window.addEventListener('pointermove', update, true)
  target.addEventListener('lostpointercapture', abort)
  window.addEventListener('pointerup', up, true)
  window.addEventListener('pointercancel', abort, true)
  window.addEventListener('keydown', escape, true)
  window.addEventListener('blur', abort)
}
// Flush the latest dimensions at release even if a coalesced live fit is pending.
export function fitAfterLayout() {
  requestAnimationFrame(() => window.dispatchEvent(new Event('panetide:fit')))
}

export function useDrag(m: Model) {
  const shadow = useRef<HTMLDivElement>(null)
  const current = useRef(m)
  current.current = m
  const chatDrag = (e: ReactPointer, id: string, create?: string | null) => {
    if (m.view || m.home || m.popup || e.button !== 0 || !m.tree) return
    const original = m.tree
    let project: HTMLElement | null = null
    let plan: ReturnType<typeof planDock> | undefined
    let frame: DOMRect
    let drop: Proposal | undefined
    pointer(
      e,
      (x, y) => {
        const preview = shadow.current
        if (!preview) return
        if (!plan) {
          const board = document.querySelector<HTMLElement>('.board')!
          frame = board.getBoundingClientRect()
          plan = planDock(m.visibleTree!, id, board.clientWidth, board.clientHeight, {
            locked: m.locked,
            windowControls: !m.saved.sidebar,
            scrollX: board.scrollLeft,
            scrollY: board.scrollTop,
          })
        }
        const target =
          document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-project],[data-recent]') || null
        const next = target ? undefined : plan(x - frame.left, y - frame.top)
        const chat = target && m.profile.chats.find((h) => h.id === id)
        const destination = target?.dataset.project
        const item = destination ? m.profile.projects.find((p) => p.id === destination) : null
        const row = chat && item !== undefined && m.canMove(chat, item) ? target : null
        if (project !== row) {
          project?.classList.remove('accept-chat')
          project = row
          project?.classList.add('accept-chat')
        }
        if (next === drop) return
        drop = next
        if (!drop) {
          preview.hidden = true
          return
        }
        const box = drop.box
        const l = Math.max(frame.left, frame.left + box.x),
          r = Math.min(frame.right, frame.left + box.x + box.w)
        const t = Math.max(frame.top, frame.top + box.y),
          b = Math.min(frame.bottom, frame.top + box.y + box.h)
        Object.assign(preview.style, {
          left: l + 4 + 'px',
          top: t + 4 + 'px',
          width: Math.max(0, r - l - 8) + 'px',
          height: Math.max(0, b - t - 8) + 'px',
        })
        preview.textContent = drop.label
        preview.hidden = false
      },
      (cancel) => {
        if (shadow.current) shadow.current.hidden = true
        project?.classList.remove('accept-chat')
        const latest = current.current
        if (
          cancel ||
          latest.tree !== original ||
          latest.home ||
          latest.popup ||
          latest.view ||
          latest.zoom !== m.zoom
        )
          return
        if (project) void latest.move(id, project.dataset.project ?? null)
        else if (drop) latest.place(id, drop.tree, drop.scroll, create)
      },
      4,
    )
  }
  function sideDrag(e: ReactPointer) {
    if (!e.isPrimary || e.button !== 0) return
    const shell = document.querySelector<HTMLElement>('.app')!
    const origin = e.clientX
    const start = m.saved.width
    let width = start
    document.body.classList.add('resizing')
    pointer(
      e,
      (x) => {
        width = Math.round(clamp(start + x - origin, 190, Math.min(418, window.innerWidth * 0.45)))
        shell.style.setProperty('--rail', width + 'px')
      },
      (cancel) => {
        document.body.classList.remove('resizing')
        m.patch({ width: cancel ? start : width })
        shell.style.setProperty('--rail', (cancel ? start : width) + 'px')
        fitAfterLayout()
      },
    )
  }
  // Preview with an unused ID. A click, cancelled gesture or invalid drop
  // must not create a draft or touch any existing project draft.
  function newDrag(e: ReactPointer, project: string | null = null) {
    if (e.button === 0 && e.isPrimary && !e.ctrlKey) chatDrag(e, 'new-' + crypto.randomUUID(), project)
  }
  return { chatDrag, newDrag, shadow, sideDrag }
}
export type Drag = ReturnType<typeof useDrag>
