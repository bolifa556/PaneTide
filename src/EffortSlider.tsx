import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type PointerEvent,
  type CSSProperties,
} from 'react'
import type { Speed } from './nativeComposer'
import { Infinity as InfinityIcon } from 'lucide-react'

type Step = { value: string; label: string }
type Gesture = {
  pointer: number
  left: number
  width: number
  origin: number
  // Only the thumb is draggable. A press on the rail previews a discrete stop.
  offset?: number
  fromOrbit?: boolean
  armedAt?: number
  timer?: number
}
const pull = { distance: 80, retreat: 7, hold: 1000, unlock: 15 }
const radius = 13
// The last stop in the ordinary section and the centre of the round button.
const joinDistance = radius + 8 + 14
const clamp = (x: number) => Math.min(1, Math.max(0, x))

const rates = { standard: 0.15, fast: 1 / 1.9, ultrafast: 2 / 1.9 }

// One small canvas per open picker. The fill clips the stream as the thumb
// moves, without reading layout or updating React at animation frequency.
function Flow({ speed, orbit, ticks }: { speed: Speed; orbit: boolean; ticks: number }) {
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
      time = 0,
      travel = 0,
      switched = 0
    let rate = settings().rate,
      mix = Number(settings().orbit),
      lastMode = settings().orbit
    // Seed each stream once. As the two sections meet, the stream widens
    // into concentric, shallow elliptical paths across the entire fill.
    const dots = Array.from({ length: 29 + ticks }, (_, i) => {
      const seed = 2.39996 * i
      return {
        start: (i * 0.618034) % 1,
        seed,
        y: Math.sin(i * 1.309),
        radiusX: 0.73 + 0.228 * Math.cos(i * 4.38),
        radiusY: 8.4 + 2.74 * Math.sin(i * 1.3),
        velocity: 0.924 + 0.31 * Math.sin(i * 1.309),
        size: i >= 29 ? 1.1 : 0.92 + 0.38 * Math.sin(seed * 3.2),
      }
    })
    function paint(now: number) {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0
      last = now
      const target = settings()
      const ease = 1 - Math.exp(-dt * 10)
      rate += (target.rate - rate) * ease
      mix += (Number(target.orbit) - mix) * ease
      if (lastMode !== target.orbit) {
        lastMode = target.orbit
        if (lastMode) switched = now
      }
      const age = switched ? (now - switched) / 1000 : 2
      const speed = rate / rates.standard
      phase = (phase + rate * dt) % 1
      time += dt * Math.min(1.8, speed)
      if (mix > 0.001) travel += dt * speed * (0.82 - 0.28 * clamp((age - 0.75) / 0.54))
      ctx!.clearRect(0, 0, width + 8, height)
      ctx!.fillStyle = '#fff'
      const middle = (width + 8) / 2
      for (let i = 0; i < dots.length; i++) {
        if (i >= 17 && mix < 0.001) break
        const dot = dots[i]
        const angle = dot.seed + travel * dot.velocity
        const drift = width * (1 - ((dot.start + phase) % 1))
        const x = drift * (1 - mix) + middle * (1 + dot.radiusX * Math.cos(angle)) * mix
        const y = height / 2 + 6.6 * dot.y * (1 - mix) + dot.radiusY * Math.sin(angle) * mix
        const wave = target.orbit ? clamp(1 - Math.abs(age - 0.38 * (1 - x / width) - 0.068) / 0.108) : 0
        const size = dot.size * (1 + 0.38 * wave)
        ctx!.globalAlpha =
          clamp(x / 6) *
          (i < 17 ? 1 : mix) *
          clamp(0.64 + 0.27 * Math.sin(dot.seed + time * 2.46) + wave * 0.29)
        ctx!.beginPath()
        ctx!.arc(x - 3.9 * wave, y, size, 0, 2 * Math.PI)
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
      canvas.width = Math.round((width + 8) * scale)
      canvas.height = Math.round(height * scale)
      canvas.style.width = width + 8 + 'px'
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
  }, [ticks])
  return <canvas ref={ref} data-speed={speed} data-orbit={orbit} aria-hidden />
}

// When the dragged thumb touches the infinity stop, draw one outline.
// The two small concave arcs are tangent to both circular ends.
function joinedOutline(distance: number) {
  const left = 16,
    right = 14
  if (distance >= left + right) return
  const neck = Math.min(7, (left + right - distance) * 0.8)
  const a = left + neck,
    b = right + neck
  const mid = (distance * distance + a * a - b * b) / (2 * distance)
  const height = Math.sqrt(a * a - mid * mid)
  const x1 = (left * mid) / a - distance,
    y1 = (left * height) / a
  const x2 = ((mid - distance) * right) / b,
    y2 = (right * height) / b
  return [
    'M',
    x1,
    -y1,
    'A',
    neck,
    neck,
    0,
    0,
    0,
    x2,
    -y2,
    'A',
    right,
    right,
    0,
    1,
    1,
    x2,
    y2,
    'A',
    neck,
    neck,
    0,
    0,
    0,
    x1,
    y1,
    'A',
    left,
    left,
    0,
    1,
    1,
    x1,
    -y1,
    'Z',
  ].join(' ')
}

// One pointer state machine owns both sections. Persistent is a single
// selectable stop. It cannot be entered by an ordinary track click or wheel.
type Pointer = PointerEvent<HTMLInputElement | HTMLButtonElement>
export function EffortSlider({
  steps,
  speed,
  index,
  current,
  persistent,
  reselect,
  preview,
  commit,
}: {
  steps: Step[]
  speed: Speed
  index: number
  current?: string
  persistent?: Step
  reselect: () => string
  preview: (value?: string) => void
  commit: (value: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const thumb = useRef<HTMLSpanElement>(null)
  const gesture = useRef<Gesture | null>(null)
  const moved = useRef(false)
  const [hold, arm] = useState<'idle' | 'waiting' | 'ready'>('idle')
  const [fraction, move] = useState<number>()
  const [nudge, setNudge] = useState(0)
  const [over, hover] = useState<number | 'thumb'>()
  const end = steps.length - 1
  const joined = !!persistent && index === steps.length
  const ratio = fraction ?? (joined ? 1 : index / Math.max(1, end))
  const step = (t: number) => Math.round(clamp(t) * end)
  const shown = joined ? persistent : steps[index]
  function geometry() {
    const box = input.current!.getBoundingClientRect()
    return { left: box.left + radius, width: Math.max(1, box.width - 2 * radius) }
  }
  function select(i: number) {
    preview()
    if (steps[i] && steps[i].value !== current) commit(steps[i].value)
  }
  function reset() {
    clearTimeout(gesture.current?.timer)
    gesture.current = null
    arm('idle')
    setNudge(0)
    move(undefined)
    preview()
  }
  function cancel() {
    if (!gesture.current) return
    moved.current = true
    hover(undefined)
    reset()
  }
  function drag(e: Pointer, finish = false) {
    const start = gesture.current
    if (!start || e.pointerId !== start.pointer) return
    const delta = e.clientX - start.origin
    if (Math.abs(delta) > 4) moved.current = true
    if (start.fromOrbit) {
      if (delta > -pull.unlock) {
        if (finish) reset()
        else setNudge(-5.78 * clamp(-delta / pull.unlock))
        return
      }
      start.fromOrbit = false
      setNudge(0)
    }
    const { offset } = start
    const rail = offset == null
    // A press off the thumb targets the initial tick, even if the pointer
    // slips onto the next tick before release.
    const x = (rail ? start.origin : e.clientX - offset) - start.left
    const stop = step(x / start.width)
    const beyond = x - start.width
    const progress = clamp(beyond / pull.distance)
    if (!rail && persistent && current !== persistent.value) {
      if (beyond >= pull.distance && start.armedAt == null) {
        start.armedAt = performance.now()
        arm('waiting')
        start.timer = window.setTimeout(() => {
          if (start !== gesture.current || start.armedAt == null) return
          arm('ready')
          preview(persistent.value)
        }, pull.hold)
      } else if (beyond <= pull.distance - pull.retreat && start.armedAt != null) {
        clearTimeout(start.timer)
        start.armedAt = undefined
        arm('idle')
      }
    }
    const ready = start.armedAt != null && performance.now() - start.armedAt >= pull.hold
    if (!finish) {
      if (!rail) {
        move(clamp(x / start.width))
        if (persistent)
          setNudge(
            beyond > 0 && current !== persistent.value ? 26 * progress * (1 - 0.44 * progress) : 0,
          )
      }
      preview(ready ? persistent?.value : steps[stop].value)
      return
    }
    reset()
    if (ready && persistent) {
      commit(persistent.value)
      return
    }
    const rect = input.current!.getBoundingClientRect()
    hover(
      !rail &&
        Math.abs(e.clientX - (start.left + (start.width * stop) / Math.max(1, end))) <= 14 &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom
        ? 'thumb'
        : undefined,
    )
    select(stop)
  }
  function down(e: Pointer, fromOrbit = false) {
    if (e.button !== 0 || !e.isPrimary || gesture.current) return
    moved.current = false
    if (fromOrbit && !joined) return
    e.preventDefault()
    const { left, width } = geometry()
    const knob = thumb.current?.getBoundingClientRect()
    const center = fromOrbit ? left + width + joinDistance : knob && knob.left + knob.width / 2
    const distance = center != null ? e.clientX - center : Infinity
    const offset = fromOrbit || Math.abs(distance) <= (knob?.width ?? 0) / 2 ? distance : undefined
    gesture.current = { left, width, offset, pointer: e.pointerId, origin: e.clientX, fromOrbit }
    e.currentTarget.setPointerCapture(e.pointerId)
    e.currentTarget.focus({ preventScroll: true })
    hover(undefined)
    drag(e)
  }
  const cancelOnBlur = useEffectEvent(cancel)
  const wheel = useEffectEvent((delta: number) => {
    const next = index + delta
    if (gesture.current || next < 0 || next > end) return false
    select(next)
    return true
  })
  useEffect(() => {
    const element = input.current!.closest<HTMLElement>('.effort-row')!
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
      const direction = Math.sign(total)
      total = wheel(direction) ? total - 30 * direction : 0
    }
    const abort = () => cancelOnBlur()
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && gesture.current) {
        e.preventDefault()
        e.stopPropagation()
        abort()
      }
    }
    element.addEventListener('wheel', roll, { passive: false })
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', abort)
    document.addEventListener('visibilitychange', abort)
    return () => {
      clearTimeout(gesture.current?.timer)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', abort)
      document.removeEventListener('visibilitychange', abort)
      element.removeEventListener('wheel', roll)
    }
  }, [])
  const grab = {
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onPointerUp: (e: Pointer) => drag(e, true),
  }
  const outline = !joined && nudge > 0 && joinedOutline(joinDistance - nudge)
  const center = joined
    ? 'calc(100% + ' + (joinDistance - radius + Math.min(0, nudge)) + 'px)'
    : 'calc(' + ratio * 100 + '% + ' + (radius * (1 - 2 * ratio) + nudge) + 'px)'
  return (
    <div
      className="effort-row"
      data-joined={joined || undefined}
      data-joining={outline ? true : undefined}
      style={{ '--orbit-nudge': (joined ? Math.min(0, nudge) : 0) + 'px' } as CSSProperties}
    >
      <div
        className="effort-slider"
        data-pulling={hold !== 'idle' || undefined}
        data-handle={over === 'thumb' || undefined}
        data-highlight={shown?.value === 'ultra' || undefined}
        data-dragging={fraction !== undefined || undefined}
        style={{ '--effort-center': center } as CSSProperties}
      >
        <div className="effort-track" aria-hidden>
          <div>
            <Flow speed={speed} orbit={joined} ticks={steps.length} />
          </div>
          {steps.map((v, i) => (
            <i
              key={v.value}
              className={i <= ratio * end ? 'lit' : ''}
              data-hovered={over === i || undefined}
            />
          ))}
        </div>
        {!joined && <span ref={thumb} className="effort-handle" aria-hidden />}
        {outline && (
          <svg aria-hidden className="effort-join" viewBox="-50 -22 72 44">
            <path d={outline} />
          </svg>
        )}
        <input
          ref={input}
          type="range"
          aria-label="思考强度"
          min="0"
          max={joined ? end + 1 : end}
          step="1"
          value={index}
          aria-valuetext={shown?.label}
          {...grab}
          onPointerDown={(e) => down(e)}
          onPointerMove={(e) => {
            if (gesture.current) return drag(e)
            if (e.buttons || e.pointerType === 'touch') return
            const { left, width } = geometry()
            const knob = thumb.current?.getBoundingClientRect()
            hover(
              knob && e.clientX >= knob.left && e.clientX <= knob.right
                ? 'thumb'
                : step((e.clientX - left) / width),
            )
          }}
          onPointerLeave={() => hover(undefined)}
          onKeyDown={(e) => {
            const key = e.key
            const pos =
              key === 'Home'
                ? 0
                : key === 'End'
                  ? end
                  : ['ArrowRight', 'ArrowUp', 'PageUp'].includes(key)
                    ? Math.min(end + (joined ? 1 : 0), index + 1)
                    : ['ArrowLeft', 'ArrowDown', 'PageDown'].includes(key)
                      ? Math.max(0, index - 1)
                      : null
            if (pos !== null) {
              e.preventDefault()
              if (!gesture.current && pos !== index) select(pos)
            }
          }}
          onChange={(e) => {
            if (!gesture.current) select(Number(e.currentTarget.value))
          }}
        />
      </div>
      {persistent && (
        <button
          type="button"
          className="persistent"
          data-hint="持续工作模式"
          aria-label="持续工作模式"
          aria-pressed={joined}
          data-holding={hold === 'waiting' || undefined}
          {...grab}
          onPointerDown={(e) => down(e, true)}
          onPointerMove={(e) => drag(e)}
          onClick={(e) => {
            if (e.detail !== 0 && moved.current) return
            commit(joined ? reselect() : persistent.value)
          }}
        >
          <InfinityIcon size={16} />
        </button>
      )}
    </div>
  )
}
