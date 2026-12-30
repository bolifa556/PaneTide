import { useRef, useState, type PointerEvent } from 'react'
import { Undo2, Redo2, Trash2 } from 'lucide-react'
import { annotationSize, badge, type Annotation } from './annotations'

type Point = { x: number; y: number }
const clamp = (n: number) => Math.min(1, Math.max(0, n))
function point(e: PointerEvent<SVGSVGElement>) {
  const rect = e.currentTarget.getBoundingClientRect()
  return { x: clamp((e.clientX - rect.x) / rect.width), y: clamp((e.clientY - rect.y) / rect.height) }
}
function region(a: Point, b: Point): Annotation {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
    note: '',
  }
}
type History = { past: Annotation[][]; current: Annotation[]; future: Annotation[][] }
export function useAnnotation() {
  const [edits, set] = useState<History>()
  const [selected, select] = useState(0)
  const active = edits?.current[selected]
  const start = (marks: Annotation[]) => {
    select(Math.max(0, marks.length - 1))
    set({ past: [], current: marks, future: [] })
  }
  const commit = (current: Annotation[]) => {
    if (!edits) return
    select(Math.max(0, current.length - 1))
    set({ past: [...edits.past, edits.current], future: [], current })
  }
  function step(redo: boolean) {
    if (!edits) return
    const { past, current, future } = edits
    const next = redo ? future.at(-1) : past.at(-1)
    if (!next) return
    select(Math.max(0, next.length - 1))
    set(
      redo
        ? { past: [...past, current], current: next, future: future.slice(0, -1) }
        : { past: past.slice(0, -1), current: next, future: [...future, current] },
    )
  }
  return {
    start,
    cancel: () => set(undefined),
    marks: edits?.current,
    step,
    controller: edits ? { select, selected, commit } : undefined,
    toolbar: edits && (
      <footer className="pt-mark-tools">
        <button aria-label="撤销标注" disabled={!edits.past.length} onClick={() => step(false)}>
          <Undo2 size={16} />
        </button>
        <button aria-label="恢复标注" disabled={!edits.future.length} onClick={() => step(true)}>
          <Redo2 size={16} />
        </button>
        {active ? (
          <>
            <b>{selected + 1}</b>
            <input
              type="text"
              placeholder="添加简短说明"
              maxLength={180}
              value={active.note}
              autoComplete="off"
              aria-label={'标注 ' + (selected + 1) + ' 的说明'}
              onChange={(e) =>
                set({
                  ...edits,
                  current: edits.current.map((m, i) =>
                    selected === i ? { ...m, note: e.target.value } : m,
                  ),
                  future: [],
                })
              }
            />
            <button
              aria-label="删除标注"
              onClick={() => commit(edits.current.filter((_, i) => i !== selected))}
            >
              <Trash2 size={16} />
            </button>
          </>
        ) : (
          <span>点击标记位置，拖动画框</span>
        )}
      </footer>
    ),
  }
}
export function AnnotationLayer({
  width: w,
  height: h,
  marks,
  controller,
}: {
  width: number
  height: number
  marks: Annotation[]
  controller?: ReturnType<typeof useAnnotation>['controller']
}) {
  const origin = useRef<(Point & { id: number; px: number; py: number }) | null>(null)
  const [draft, draw] = useState<Annotation>()
  const r = annotationSize(w, h)
  if (!w || !h || (!controller && !marks.length)) return null
  const end = () => {
    origin.current = null
    draw(undefined)
  }
  return (
    <svg
      viewBox={'0 0 ' + w + ' ' + h}
      className="pt-annotations"
      data-active={controller ? true : undefined}
      aria-label="图片标注"
      onPointerDown={(e) => {
        if (e.button !== 0 || !controller || origin.current) return
        const pt = point(e)
        const i = marks.findIndex((p) => {
          const [x, y] = badge(p, w, h, r)
          return Math.hypot(x - pt.x * w, y - pt.y * h) < r * 1.22
        })
        if (i >= 0) {
          controller.select(i)
          return
        }
        origin.current = { ...pt, id: e.pointerId, px: e.clientX, py: e.clientY }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (origin.current?.id === e.pointerId) draw(region(origin.current, point(e)))
      }}
      onPointerUp={(e) => {
        const a = origin.current
        if (!controller || a?.id !== e.pointerId) return
        const drawBox = Math.abs(a.px - e.clientX) > 5 && Math.abs(a.py - e.clientY) > 5
        controller.commit([...marks, region(a, drawBox ? point(e) : a)])
        end()
      }}
      onPointerCancel={end}
      onLostPointerCapture={end}
    >
      {(draft ? [...marks, draft] : marks).map((mark, i) => {
        const [x, y] = badge(mark, w, h, r)
        return (
          <g key={i}>
            <title>{i + 1 + ' ' + mark.note}</title>
            {!!mark.w &&
              !!mark.h &&
              ['#fff', '#da364e'].map((color, k) => (
                <rect
                  key={color}
                  x={mark.x * w}
                  y={mark.y * h}
                  width={mark.w * w}
                  height={mark.h * h}
                  stroke={color}
                  strokeWidth={r * (k ? 0.2 : 0.32)}
                  fill="none"
                />
              ))}
            <circle
              cx={x}
              cy={y}
              r={r}
              fill="#da364e"
              stroke="#fff"
              strokeWidth={r * (controller?.selected === i ? 0.22 : 0.1)}
            />
            <text
              x={x}
              y={y}
              dy=".36em"
              fontSize={r * 1.22}
              fill="white"
              textAnchor="middle"
              fontWeight="600"
            >
              {i + 1}
            </text>
          </g>
        )
      })}
    </svg>
  )
}
