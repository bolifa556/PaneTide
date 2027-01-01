import { useLayoutEffect, useRef, type RefObject } from 'react'
import { scrollMotion, motionEnabled } from '../wheel'
import { alignPlace, readingPlace, restorePlace, type Place, type ChatView } from './viewState'
import type { Room } from './room'

// The only owner of automatic positioning. Native trackpad momentum, text
// selection, navigation and ordinary scrolling always take precedence.
export function useReading(
  log: RefObject<HTMLElement | null>,
  room: Room,
  memory: ChatView,
  visible: boolean,
) {
  const resume = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const el = log.current!
    const column = el.querySelector<HTMLElement>('.thread-column')!
    const space = el.querySelector<HTMLElement>('.pt-response-space')!
    let anchor: Place | undefined, stop: (() => void) | undefined
    let placed = false,
      timer = 0,
      seeking = false,
      followingLatest = false,
      frame = 0,
      spacing = false
    let lastWidth = 0,
      lastHeight = 0,
      lastViewport = 0
    const selected = () => {
      const s = getSelection()
      return s && !s.isCollapsed && el.contains(s.anchorNode)
    }
    function releaseSpace(animate = false) {
      if (!spacing) return
      spacing = false
      space.dataset.settle = String(animate)
      space.style.height = '0px'
    }
    function stopSeeking() {
      stop?.()
      stop = undefined
      if (seeking) el.scrollTo({ top: el.scrollTop, behavior: 'instant' })
      seeking = followingLatest = false
      delete el.dataset.jumping
      anchor = undefined
    }
    const intent = () => {
      stopSeeking()
      if (el.scrollTop > 0) room.follow = false
    }
    const motion = scrollMotion(el, 'chat', intent)
    const onWheel = (e: WheelEvent) => {
      if (seeking && !e.ctrlKey) stopSeeking()
    }
    const onKey = (e: KeyboardEvent) => {
      if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) intent()
    }
    const pointer = () => {
      stopSeeking()
      motion.cancel()
    }
    room.jump = (top) => {
      pointer()
      room.follow = false
      followingLatest = top === undefined
      if (followingLatest) el.dataset.jumping = 'true'
      seeking = true
      const dest = top ?? el.scrollHeight
      el.scrollTo({ top: dest, behavior: motionEnabled() ? 'smooth' : 'instant' })
      schedule()
    }
    const record = () => {
      if (!placed || !el.clientHeight) return
      if (seeking) {
        const resume = followingLatest
        seeking = followingLatest = false
        delete el.dataset.jumping
        if (resume) {
          room.follow = true
          el.scrollTop = el.scrollHeight
          memory.position(room.key)
          return
        }
      }
      if (!room.follow) {
        anchor = readingPlace(el)
        memory.position(room.key, anchor)
      }
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = window.setTimeout(record, 145)
    }
    const scrolled = () => {
      if (!el.clientHeight || !placed) return
      const top = el.scrollTop
      const gap = el.scrollHeight - top - el.clientHeight
      const previous = room.follow
      room.scroll = top
      room.follow = !seeking && gap <= 1
      const delayed = room.awayFromTail
      room.awayFromTail = gap > el.clientHeight
      if (delayed && !room.awayFromTail) room.repaint?.()
      if (room.follow) {
        anchor = undefined
        if (!previous) memory.position(room.key)
      } else {
        if (anchor && Math.abs(top - anchor.top) > 1) anchor = undefined
        schedule()
      }
    }
    function sync() {
      const h = el.clientHeight
      if (!h || !room.log) return
      if (!placed) {
        if (!room.loaded && !room.launch && !room.previewOnly && !room.transcript.size) return
        placed = true
        anchor = memory.read(room.key)
        if (anchor) {
          room.follow = false
          stop = restorePlace(el, anchor)
        } else el.scrollTop = room.follow ? el.scrollHeight : room.scroll
      }
      if (room.before) {
        el.scrollTop = el.scrollHeight - room.before
        room.before = 0
        anchor = undefined
        return
      }
      if (
        room.placePrompt &&
        !room.sending &&
        !room.busy &&
        !room.delivery.pending &&
        !room.delivery.rows.length
      )
        room.placePrompt = false
      if (room.placePrompt && (room.launch || room.sending || room.busy)) {
        stopSeeking()
        motion.cancel()
        spacing = true
        room.placePrompt = false
      }
      if (spacing && !room.launch && !room.busy && !room.sending && !room.delivery.pending)
        releaseSpace(true)
      if (spacing) {
        const id = room.transcript.questions.at(-1)
        const question =
          column.querySelector<HTMLElement>(':scope > .pt-pending') ??
          (id && column.querySelector<HTMLElement>('.pt-user[data-message="' + CSS.escape(id) + '"]'))
        if (question) {
          // Reserve space from the top of the prompt, including the message
          // and the live status. Exchanging the preview for real content must
          // not move a short conversation or push the question off screen.
          const below = column.getBoundingClientRect().bottom - question.getBoundingClientRect().top
          const needed = Math.max(0, h * 0.6 - below)
          space.dataset.settle = 'false'
          space.style.height = Math.floor(needed) + 'px'
        }
      }
      if (seeking || selected()) return
      if (room.follow) {
        if (el.scrollHeight - el.scrollTop > h + 0.5) el.scrollTop = el.scrollHeight
      } else if (anchor) {
        alignPlace(el, anchor)
        anchor.top = el.scrollTop
      }
    }
    resume.current = sync
    const observer = new ResizeObserver(() => {
      const w = el.clientWidth,
        h = el.clientHeight,
        c = column.offsetHeight
      if (!h || (w === lastWidth && h === lastViewport && c === lastHeight)) return
      lastWidth = w
      lastViewport = h
      lastHeight = c
      sync()
    })
    observer.observe(el)
    observer.observe(column)
    el.addEventListener('scroll', scrolled, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('pointerdown', pointer, { passive: true })
    el.addEventListener('touchstart', intent, { passive: true })
    el.addEventListener('keydown', onKey)
    frame = requestAnimationFrame(sync)
    return () => {
      if (placed && !room.follow && el.clientHeight) memory.position(room.key, readingPlace(el))
      stop?.()
      motion.dispose()
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      observer.disconnect()
      delete el.dataset.jumping
      room.jump = undefined
      resume.current = () => {}
      el.removeEventListener('scroll', scrolled)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', pointer)
      el.removeEventListener('touchstart', intent)
      el.removeEventListener('keydown', onKey)
    }
  }, [log, room, memory])
  useLayoutEffect(() => {
    if (visible) resume.current()
  }, [room, visible, room.loaded, room.before, room.previewOnly, room.sending, room.busy, !!room.launch])
}
