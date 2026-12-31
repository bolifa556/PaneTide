import { InlineError } from '../Feedback'
import { useRef, useState } from 'react'
import { Dialog } from 'radix-ui'
import { Eraser, Redo2, Trash2, Undo2, X } from 'lucide-react'
import './sketch.css'
type Point = [number, number]
type Stroke = { color: string; points: Point[] }
const colors = [
  ['墨黑', '#202128'],
  ['蓝色', '#1964df'],
  ['绿色', '#03866b'],
  ['橙色', '#db6217'],
  ['红色', '#da3556'],
]
const paper = '#ffffff'
const width = 1600,
  height = 1000
function render(ctx: CanvasRenderingContext2D, stroke: Stroke, from = 0) {
  const { points, color } = stroke
  ctx.lineWidth = color === paper ? 46 : 5
  ctx.lineJoin = ctx.lineCap = 'round'
  ctx.strokeStyle = color
  ctx.beginPath()
  ctx.moveTo(...points[from])
  for (let i = from + 1; i < points.length; i++) ctx.lineTo(...points[i])
  if (points.length === 1) ctx.lineTo(points[0][0] + 0.01, points[0][1])
  ctx.stroke()
}
export default function Sketch({ add, close }: { add: (f: File) => void; close: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [color, ink] = useState(colors[0][1])
  const [past, save] = useState<Stroke[]>([])
  const [future, restore] = useState<Stroke[]>([])
  const active = useRef<{ id: number; stroke: Stroke } | undefined>(undefined)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  function redraw(list: Stroke[]) {
    const ctx = canvas.current!.getContext('2d')!
    ctx.clearRect(0, 0, width, height)
    for (const stroke of list) render(ctx, stroke)
    save(list)
  }
  function undo() {
    if (!past.length || active.current || busy) return
    restore([...future, past.at(-1)!])
    redraw(past.slice(0, -1))
  }
  function redo() {
    if (!future.length || active.current || busy) return
    redraw([...past, future.at(-1)!])
    restore(future.slice(0, -1))
  }
  const point = (x: number, y: number): Point => {
    const b = canvas.current!.getBoundingClientRect()
    return [((x - b.x) * width) / b.width, ((y - b.y) * height) / b.height]
  }
  function finish(id: number) {
    if (active.current?.id !== id) return
    save([...past, active.current.stroke])
    restore([])
    active.current = undefined
  }
  function send() {
    const el = canvas.current!
    const ctx = el.getContext('2d')!
    ctx.save()
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = paper
    ctx.fillRect(0, 0, width, height)
    ctx.restore()
    lock(true)
    el.toBlob((blob) => {
      if (canvas.current !== el) return
      if (!blob) {
        fail('草图导出失败，请重试')
        lock(false)
        return
      }
      add(new File([blob], '草图.png', { type: 'image/png' }))
      close()
    }, 'image/png')
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim pt-sketch-overlay" />
        <Dialog.Content
          className="pt-sketch"
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
              e.preventDefault()
              e.shiftKey ? redo() : undo()
            }
          }}
        >
          <header>
            <Dialog.Title>绘图</Dialog.Title>
            <button className="icon" aria-label="关闭绘图" onClick={close}>
              <X />
            </button>
          </header>
          <canvas
            ref={canvas}
            width={width}
            height={height}
            aria-label="绘图区"
            onPointerDown={(e) => {
              if (busy || active.current || e.button !== 0) return
              e.currentTarget.setPointerCapture(e.pointerId)
              const stroke = { color, points: [point(e.clientX, e.clientY)] }
              active.current = { id: e.pointerId, stroke }
              render(e.currentTarget.getContext('2d')!, stroke)
            }}
            onPointerMove={(e) => {
              if (active.current?.id !== e.pointerId) return
              const { stroke } = active.current
              const start = stroke.points.length - 1
              const samples = e.nativeEvent.getCoalescedEvents?.()
              for (const p of samples?.length ? samples : [e])
                stroke.points.push(point(p.clientX, p.clientY))
              render(e.currentTarget.getContext('2d')!, stroke, start)
            }}
            onLostPointerCapture={(e) => finish(e.pointerId)}
            onPointerUp={(e) => finish(e.pointerId)}
            onPointerCancel={(e) => finish(e.pointerId)}
          />
          {error && <InlineError message={error} />}
          <footer>
            {colors.map(([label, c]) => (
              <button
                type="button"
                key={c}
                aria-label={label}
                aria-pressed={c === color}
                className="pt-ink"
                onClick={() => ink(c)}
              >
                <i style={{ background: c }} />
              </button>
            ))}
            <button
              type="button"
              className="icon"
              aria-label="橡皮擦"
              aria-pressed={color === paper}
              onClick={() => ink(paper)}
            >
              <Eraser />
            </button>
            <span className="spacer" />
            <button
              type="button"
              className="icon"
              aria-label="撤销"
              disabled={!past.length}
              onClick={undo}
            >
              <Undo2 />
            </button>
            <button
              type="button"
              className="icon"
              aria-label="重做"
              disabled={!future.length}
              onClick={redo}
            >
              <Redo2 />
            </button>
            <button
              type="button"
              className="icon"
              aria-label="清空"
              disabled={!past.length}
              onClick={() => {
                redraw([])
                restore([])
              }}
            >
              <Trash2 />
            </button>
            <button type="button" className="primary" disabled={!past.length || busy} onClick={send}>
              添加
            </button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
