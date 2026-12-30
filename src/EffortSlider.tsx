import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type PointerEvent,
  type CSSProperties,
} from 'react'
import type { Speed } from './nativeComposer'

type Step = { value: string; label: string }
type Gesture = { pointer: number; offset: number; left: number; width: number }
const radius = 14
const clamp = (x: number) => Math.min(1, Math.max(0, x))

const rates = { standard: 0.15, fast: 1 / 1.9, ultrafast: 2 / 1.9 }

// One small canvas per open picker. The fill clips the stream as the thumb
// moves, without reading layout or updating React at animation frequency.
function Flow({ speed, orbit }: { speed: Speed; orbit: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const settings = useEffectEvent(() => ({ rate: rates[speed], orbit }))
  useEffect(() => {
    const canvas = ref.current!
    const track = canvas.parentElement!.parentElement!
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const app = document.querySelector('.app')
    let width = 0,
      height = 0,
      frame = 0,
      last = 0,
      phase = 0,
      time = 0
    let rate = settings().rate,
      mix = Number(settings().orbit)
    function paint(now: number) {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0
      last = now
      const target = settings()
      const ease = 1 - Math.exp(-dt * 10)
      rate += (target.rate - rate) * ease
      mix += (Number(target.orbit) - mix) * ease
      phase = (phase + rate * dt) % 1
      time += dt
      ctx!.clearRect(0, 0, width, height)
      ctx!.fillStyle = '#fff'
      for (let i = 0; i < 17; i++) {
        const seed = i * 2.39996
        const drift = width * (1 - ((i * 0.618034 + phase) % 1))
        const angle = seed + time * (0.87 + 0.19 * Math.cos(seed))
        const x = drift * (1 - mix) + (width - 2 * radius) * (0.5 + 0.46 * Math.cos(angle)) * mix
        const y = height / 2 + 6.6 * Math.sin(i * 1.309) * (1 - mix) + 8 * Math.sin(angle) * mix
        ctx!.globalAlpha = clamp(x / 6) * (0.64 + 0.27 * Math.sin(seed + time * 2.46))
        ctx!.beginPath()
        ctx!.arc(x, y, 0.94 + 0.36 * Math.sin(seed * 3.2), 0, 2 * Math.PI)
        ctx!.fill()
      }
      frame = requestAnimationFrame(paint)
    }
    function sync() {
      cancelAnimationFrame(frame)
      last = 0
      const moving = !reduced.matches && document.documentElement.dataset.motion !== 'false'
      canvas.hidden = !moving
      if (
        moving &&
        !document.hidden &&
        !app?.hasAttribute('data-parked-window') &&
        width > 2 * radius &&
        height
      )
        frame = requestAnimationFrame(paint)
    }
    const size = new ResizeObserver(([{ contentRect }]) => {
      width = track.clientWidth
      height = contentRect.height
      const scale = Math.min(devicePixelRatio, 2)
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      canvas.style.width = width + 'px'
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      sync()
    })
    size.observe(track, { box: 'border-box' })
    const motion = new MutationObserver(sync)
    motion.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] })
    if (app) motion.observe(app, { attributes: true, attributeFilter: ['data-parked-window'] })
    reduced.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      cancelAnimationFrame(frame)
      size.disconnect()
      motion.disconnect()
      reduced.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])
  return <canvas ref={ref} data-speed={speed} data-orbit={orbit} aria-hidden />
}

// The range is the accessible keyboard control and the pointer capture surface.
// Thumb, fill and ticks all share the interval between the end-stop centres.
export function EffortSlider({
  steps,
  speed,
  index,
  current,
  preview,
  commit,
}: {
  steps: Step[]
  speed: Speed
  index: number
  current?: string
  preview: (value?: string) => void
  commit: (value: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const gesture = useRef<Gesture | null>(null)
  const [fraction, move] = useState<number>()
  const [over, hover] = useState<number | 'thumb'>()
  const end = steps.length - 1
  const persistent = current === 'persistent' && fraction == null
  const ratio = fraction ?? (persistent ? 1 : index / end)
  const step = (t: number) => Math.round(clamp(t) * end)
  function geometry(el: HTMLInputElement) {
    const box = el.getBoundingClientRect()
    return { left: box.left + radius, width: Math.max(1, box.width - 2 * radius) }
  }
  function select(i: number) {
    const target = steps[i]
    preview()
    if (target && target.value !== current) commit(target.value)
  }
  function drag(e: PointerEvent<HTMLInputElement>, finish = false) {
    const start = gesture.current
    if (!start || e.pointerId !== start.pointer) return
    const t = clamp((e.clientX - start.offset - start.left) / start.width)
    const i = step(t)
    if (!finish) {
      move(t)
      preview(steps[i].value)
      return
    }
    gesture.current = null
    move(undefined)
    const rect = e.currentTarget.getBoundingClientRect()
    hover(
      Math.abs(e.clientX - (start.left + (start.width * i) / end)) <= radius &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom
        ? 'thumb'
        : undefined,
    )
    select(i)
  }
  function cancel() {
    if (!gesture.current) return
    gesture.current = null
    hover(undefined)
    move(undefined)
    preview()
  }
  const cancelOnBlur = useEffectEvent(cancel)
  const wheel = useEffectEvent((delta: number) => {
    if (!gesture.current) select(Math.max(0, Math.min(end, index + delta)))
  })
  useEffect(() => {
    const element = input.current!
    let last = 0,
      total = 0
    const roll = (e: WheelEvent) => {
      if (e.ctrlKey || e.defaultPrevented || gesture.current) return
      const axis = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY
      if (!axis) return
      e.preventDefault()
      e.stopPropagation()
      const inverted = 'webkitDirectionInvertedFromDevice' in e && e.webkitDirectionInvertedFromDevice
      const delta = (inverted ? -1 : 1) * (e.deltaMode === 0 ? axis : Math.sign(axis) * 30)
      if (e.timeStamp - last > 160 || Math.sign(total) !== Math.sign(delta)) total = 0
      last = e.timeStamp
      total += delta
      if (Math.abs(total) < 30) return
      wheel(Math.sign(total))
      total %= 30
    }
    const abort = () => cancelOnBlur()
    element.addEventListener('wheel', roll, { passive: false })
    window.addEventListener('blur', abort)
    return () => {
      window.removeEventListener('blur', abort)
      element.removeEventListener('wheel', roll)
    }
  }, [])
  return (
    <div
      className="effort-slider"
      data-handle={over === 'thumb' || undefined}
      data-dragging={fraction !== undefined || undefined}
      style={
        {
          '--effort-center': 'calc(' + ratio * 100 + '% + ' + radius * (1 - 2 * ratio) + 'px)',
        } as CSSProperties
      }
    >
      <div className="effort-track" aria-hidden>
        <div>
          <Flow speed={speed} orbit={persistent} />
        </div>
        {steps.map((v, i) => (
          <i
            key={v.value}
            className={i / end <= ratio ? 'lit' : ''}
            data-hovered={over === i || undefined}
          />
        ))}
      </div>
      <span className="effort-handle" aria-hidden />
      <input
        ref={input}
        type="range"
        aria-label="思考强度"
        min="0"
        max={end}
        step="1"
        value={index}
        aria-valuetext={steps[index]?.label}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary || gesture.current) return
          e.preventDefault()
          const el = e.currentTarget
          const { left, width } = geometry(el)
          const distance = e.clientX - left - width * ratio
          const offset = Math.abs(distance) <= radius ? distance : 0
          gesture.current = { left, width, offset, pointer: e.pointerId }
          el.setPointerCapture(e.pointerId)
          el.focus({ preventScroll: true })
          hover(undefined)
          drag(e)
        }}
        onPointerMove={(e) => {
          if (gesture.current) return drag(e)
          if (e.buttons || e.pointerType === 'touch') return
          const { left, width } = geometry(e.currentTarget)
          const x = e.clientX - left
          hover(Math.abs(x - width * ratio) <= radius ? 'thumb' : step(x / width))
        }}
        onPointerLeave={() => hover(undefined)}
        onPointerCancel={() => cancel()}
        onLostPointerCapture={() => cancel()}
        onPointerUp={(e) => drag(e, true)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && gesture.current) {
            e.stopPropagation()
            e.preventDefault()
            cancel()
            return
          }
          const key = e.key
          const pos =
            key === 'Home'
              ? 0
              : key === 'End'
                ? end
                : ['ArrowRight', 'ArrowUp', 'PageUp'].includes(key)
                  ? Math.min(end, index + 1)
                  : ['ArrowLeft', 'ArrowDown', 'PageDown'].includes(key)
                    ? Math.max(0, index - 1)
                    : null
          if (pos !== null) {
            e.preventDefault()
            if (!gesture.current) select(pos)
          }
        }}
        onChange={(e) => {
          if (!gesture.current) select(Number(e.currentTarget.value))
        }}
      />
    </div>
  )
}
