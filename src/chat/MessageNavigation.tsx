import { ArrowDown, Bookmark } from 'lucide-react'
import { memo, useEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react'
import type { Room } from './room'
import type { ChatView } from './viewState'

type Props = {
  room: Room
  memory: ChatView
  log: RefObject<HTMLDivElement | null>
  ids: string[]
  editing?: string
}
const plain = (v: string) =>
  v
    .slice(0, 400)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(^|\n)\s*#{1,6}\s/g, ' ')
    .replace(/\*\*|__|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim()
// Sticky inside the scrollport so the same native wheel gesture works over
// the marks, the transcript and the preview. No per-row listener or timer.
export const MessageNavigation = memo(function MessageNavigation({
  room,
  memory,
  log,
  ids,
  editing,
}: Props) {
  const [size, resize] = useState(0)
  const [rail, display] = useState(false)
  const [current, highlight] = useState(0)
  const [hover, show] = useState<number>()
  const [away, scrolled] = useState(false)
  const [revision, refresh] = useReducer((v) => v + 1, 0)
  const elements = useRef<HTMLElement[]>([])
  const track = useRef<HTMLDivElement>(null)
  const target = Math.min(ids.length - 1, hover ?? current)
  const marks = useMemo(() => {
    const marked = new Set<number>()
    ids.forEach((id, i) => {
      if (memory.marked(room.key, id)) marked.add(i)
    })
    return marked
  }, [ids, memory, room.key, revision])
  useEffect(() => {
    const el = log.current
    if (!el) return
    const column = el.querySelector<HTMLElement>('.thread-column')
    if (!column) return
    let frame = 0,
      dirty = true,
      canShow = false
    let lastIndex = -1,
      lastHeight = -1,
      wasAway: boolean | undefined
    // Geometry changes invalidate offsets, not ordinary scrolling. Resolve only
    // the markers reached by the binary search in this layout.
    const offsets = new Map<number, number>()
    function measure() {
      frame = 0
      const h = el!.clientHeight
      if (!h) return
      const scroll = el!.scrollTop
      const height = el!.scrollHeight
      if (dirty) {
        dirty = false
        offsets.clear()
        const rect = el!.getBoundingClientRect()
        const scale = rect.width / el!.offsetWidth || 1
        const showRail =
          ids.length > 1 &&
          (column!.getBoundingClientRect().left - rect.left) / scale >= 48 &&
          height > h + 2
        if (showRail !== canShow || lastHeight === -1) {
          display(showRail)
          if (!showRail) show(undefined)
          canShow = showRail
        }
        if (showRail && elements.current.length === 0)
          elements.current = Array.from(el!.querySelectorAll<HTMLElement>('.pt-user[data-message]'))
        const size = height > h + 2 ? h : 0
        if (size !== lastHeight) {
          resize(size)
          lastHeight = size
        }
      }
      const nextAway = height - scroll - h > 2
      const edges = (scroll > 2 ? 't' : '') + (nextAway ? 'b' : '')
      if (el!.dataset.edges !== edges) el!.dataset.edges = edges
      if (wasAway !== nextAway) {
        scrolled(nextAway)
        wasAway = nextAway
      }
      if (!canShow) return
      const nodes = elements.current
      let left = 0,
        right = nodes.length
      if (nextAway) {
        const limit = scroll + Math.min(75, h * 0.23)
        let origin: number | undefined
        while (left < right) {
          const mid = (left + right) >> 1
          let top = offsets.get(mid)
          if (top == null) {
            origin ??= el!.getBoundingClientRect().top
            top = nodes[mid].getBoundingClientRect().top - origin + scroll
            offsets.set(mid, top)
          }
          if (top > limit) right = mid
          else left = mid + 1
        }
      } else left = right
      if (lastIndex !== left) {
        lastIndex = left
        highlight(Math.max(0, left - 1))
      }
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    const observer = new ResizeObserver(() => {
      dirty = true
      schedule()
    })
    observer.observe(el)
    observer.observe(column)
    el.addEventListener('scroll', schedule, { passive: true })
    schedule()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      elements.current = []
      el.removeEventListener('scroll', schedule)
    }
  }, [log, ids, room, editing])
  const height = Math.min(size - 40, ids.length * 10)
  const count = ids.length
  // Bound the number of painted ticks, not the number of navigable requests.
  const ticks = useMemo(() => {
    const step = Math.max(1, Math.ceil((count * 5) / Math.max(1, height)))
    const indexes = new Set(marks)
    if (hover !== undefined) for (let i = 0; i < count; i += step) indexes.add(i)
    indexes.add(current)
    if (hover !== undefined) indexes.add(hover)
    return [...indexes].filter((i) => i < count)
  }, [count, height, current, hover, marks])
  const pos = (i: number) => ((i + 0.5) / count) * height
  const go = (i: number) => {
    const el = log.current,
      node = elements.current[i]
    if (!el || !node) return
    const y = node.getBoundingClientRect().top - el.getBoundingClientRect().top
    room.jump?.(el.scrollTop + y - 8)
    show(undefined)
  }
  const item = hover === undefined ? undefined : room.transcript.preview(ids[hover])
  return (
    <div className="pt-nav-layer">
      {rail && size > 90 && count > 1 && (
        <nav
          className="pt-nav"
          aria-label="用户消息导航"
          onMouseLeave={() => show(undefined)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) show(undefined)
          }}
          style={{ top: (size - height) / 2, height }}
        >
          <div
            role="slider"
            aria-label="定位用户消息"
            aria-valuemin={1}
            aria-valuemax={count}
            aria-valuenow={target + 1}
            aria-valuetext={item ? plain(item.prompt).slice(0, 65) : undefined}
            aria-orientation="vertical"
            tabIndex={0}
            ref={track}
            className="pt-nav-track"
            data-rest={hover === undefined || undefined}
            style={{ backgroundSize: '6px ' + Math.max(6, Math.round(height / count)) + 'px' }}
            onMouseMove={(e) =>
              show(
                Math.min(
                  count - 1,
                  Math.max(
                    0,
                    Math.floor(
                      ((e.clientY - e.currentTarget.getBoundingClientRect().top) / height) * count,
                    ),
                  ),
                ),
              )
            }
            onFocus={() => show((v) => v ?? current)}
            onClick={(e) =>
              go(
                e.detail
                  ? Math.min(
                      count - 1,
                      Math.max(
                        0,
                        Math.floor(
                          ((e.clientY - e.currentTarget.getBoundingClientRect().top) / height) * count,
                        ),
                      ),
                    )
                  : target,
              )
            }
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                show(undefined)
                track.current?.blur()
              } else if (e.key === 'Enter' || e.key === ' ') go(target)
              else if (e.key === 'ArrowDown') show(Math.min(count - 1, target + 1))
              else if (e.key === 'ArrowUp') show(Math.max(0, target - 1))
              else if (e.key === 'Home') show(0)
              else if (e.key === 'End') show(count - 1)
              else return
              e.preventDefault()
              e.stopPropagation()
            }}
          >
            {ticks.map((i) => {
              const delta = i - target
              const d = Math.abs(delta)
              const pitch = height / count
              const spread =
                hover === undefined || !d
                  ? 0
                  : Math.sign(delta) *
                    Math.min(14, Math.max(0, 10 - pitch) * d) *
                    Math.max(0, 1 - (d * pitch) / 58)
              return (
                <i
                  key={ids[i]}
                  data-active={i === target || undefined}
                  data-marked={marks.has(i) || undefined}
                  aria-hidden
                  style={{
                    top: Math.max(1, Math.min(height - 2, pos(i) + spread)),
                    width: d < 4 && hover !== undefined ? [26, 20, 14, 10][d] : i === current ? 13 : 6,
                  }}
                />
              )
            })}
          </div>
          {item && hover !== undefined && (
            <div
              className="pt-nav-card"
              style={{
                top: Math.min((size + height) / 2 - 60, Math.max((height - size) / 2 + 60, pos(hover))),
              }}
            >
              <button className="pt-nav-preview" onClick={() => go(hover)}>
                <strong>{plain(item.prompt)}</strong>
                {item.reply && <span>{plain(item.reply)}</span>}
              </button>
              <button
                aria-pressed={marks.has(hover)}
                className="pt-nav-bookmark"
                aria-label={marks.has(hover) ? '取消收藏消息' : '收藏消息'}
                onClick={() => {
                  memory.bookmark(room.key, ids[hover])
                  refresh()
                }}
              >
                <Bookmark size={15} fill={marks.has(hover) ? 'currentColor' : 'none'} />
              </button>
            </div>
          )}
        </nav>
      )}
      {away && size > 90 && (
        <button
          className="pt-latest"
          aria-label="回到最新消息"
          data-hint="回到最新消息"
          style={{ top: size - 43 }}
          onClick={() => {
            if (log.current) {
              room.jump?.()
            }
          }}
        >
          <span className="pt-latest-dots" aria-hidden>
            <i />
            <i />
            <i />
          </span>
          <ArrowDown size={17} />
        </button>
      )}
    </div>
  )
})
