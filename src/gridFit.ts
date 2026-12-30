// Fit is a read followed by a write. Measure every visible PTY first so a
// 3×3 board doesn't force nine independent layouts in the same display frame.
type Measure = () => (() => void) | undefined
const queued = new Set<Measure>()
let frame = 0
function run() {
  frame = 0
  const batch = Array.from(queued)
  queued.clear()
  const changes = batch.map((measure) => measure())
  for (const apply of changes) apply?.()
}

// Pixels follow the pointer on every frame. A PTY only understands whole
// cells. Coalesce changing sizes, with at most one IPC in flight per PTY.
export function gridFit(
  dimensions: () => { cols: number; rows: number } | undefined,
  apply: (cols: number, rows: number) => Promise<void> | void,
) {
  let alive = true,
    busy = false,
    dirty = false,
    urgent = false
  let settling = 0,
    timer = 0,
    next = 0,
    last = ''
  function schedule() {
    if (!alive || busy || !dirty || settling) return
    const delay = urgent ? 0 : next - performance.now()
    if (delay > 0) {
      if (!timer)
        timer = window.setTimeout(() => {
          timer = 0
          schedule()
        }, Math.ceil(delay))
      return
    }
    clearTimeout(timer)
    timer = 0
    queued.add(measure)
    if (!frame) frame = requestAnimationFrame(run)
  }
  function measure() {
    if (!alive || busy || settling) return
    dirty = urgent = false
    const size = dimensions()
    if (!size || !Number.isFinite(size.rows) || !Number.isFinite(size.cols)) return
    const cols = Math.max(16, Math.min(size.cols, 800))
    const rows = Math.max(4, Math.min(size.rows, 400))
    const key = cols + 'x' + rows
    if (last === key) return
    return () => {
      if (!alive) return
      last = key
      next = performance.now() + 58
      const writing = apply(cols, rows)
      if (writing) {
        busy = true
        void writing
          .catch(() => {
            last = ''
          })
          .finally(() => {
            busy = false
            schedule()
          })
      }
    }
  }
  const flush = () => {
    if (!alive) return
    clearTimeout(settling)
    settling = 0
    dirty = urgent = true
    schedule()
  }
  return {
    initial() {
      // The very first dimensions travel with attach itself.
      clearTimeout(settling)
      settling = 0
      measure()?.()
      next = 0
    },
    resize() {
      dirty = true
      // A captured divider drag always flushes on release or cancellation.
      // Do not reflow xterm against the previous remote grid mid-gesture.
      if (document.body.classList.contains('resizing')) return
      // Keep the viewport moving in CSS. Avoid alternating between local
      // reflow and stale tmux paints while the window edge is still moving.
      if (document.body.classList.contains('window-sizing')) {
        clearTimeout(settling)
        settling = window.setTimeout(flush, 145)
        return
      }
      schedule()
    },
    flush,
    dispose() {
      alive = false
      clearTimeout(settling)
      clearTimeout(timer)
      queued.delete(measure)
    },
  }
}
