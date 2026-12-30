// Native trackpad scrolling already carries momentum on macOS. Interpolate
// discrete wheel notches only, in elapsed time, never in fixed frame counts.
const reduced = '(prefers-reduced-motion: reduce)'
export function motionEnabled(preference?: MediaQueryList) {
  return (
    document.documentElement.dataset.motion === 'true' && !(preference ?? matchMedia(reduced)).matches
  )
}

export function scrollMotion(
  element: HTMLElement,
  source: 'list' | 'transcript' | 'chat' = 'list',
  leaveTail?: () => void,
) {
  // WebKit updates an existing MediaQueryList on its next paint. Get the
  // live value for a new gesture; reuse this one only for ongoing frames.
  const frameMotion = matchMedia(reduced)
  let frame = 0,
    position = 0,
    target = 0,
    last = 0,
    fraction = 0,
    previousDelta = 0,
    previousTime = -Infinity
  let precise = -Infinity
  function stepped(e: WheelEvent) {
    if (e.deltaMode) return true
    const time = performance.now()
    if (Math.abs(e.deltaY) < 36 || !Number.isInteger(e.deltaY)) precise = time
    return time - precise > 150
  }
  function cancel() {
    cancelAnimationFrame(frame)
    frame = 0
    fraction = 0
    previousDelta = 0
  }
  // Retarget a running glide instead of restarting a new animation for each
  // event. A burst arriving just before rAF must still advance on that frame.
  function tick(time: number) {
    const dt = Math.max(0, time - last)
    last = Math.max(time, last)
    position += (target - position) * -Math.expm1(-dt / 39)
    if (!motionEnabled(frameMotion) || Math.abs(target - position) < 0.6) position = target
    element.scrollTop = position
    frame = position === target ? 0 : requestAnimationFrame(tick)
  }
  function move(delta: number, smooth: boolean) {
    if (!smooth || !motionEnabled()) {
      const origin = frame && (target - position) * delta > 0 ? target : element.scrollTop
      // Quantize at the viewport, retaining the remainder. A subpixel
      // first movement should be visible even on integer scrollTop engines.
      const now = performance.now()
      const start = delta * previousDelta <= 0 || now - previousTime > 150
      const total = delta + (start ? 0 : fraction)
      cancel()
      const whole =
        start && Math.abs(total) < 1
          ? Math.sign(total)
          : Math.sign(delta) * Math.max(0, Math.round(total * Math.sign(delta)))
      fraction = total - whole
      previousDelta = delta
      previousTime = now
      element.scrollTop = origin + whole
      return
    }
    fraction = previousDelta = 0
    glide(delta)
  }
  function glide(delta: number) {
    if (!frame) {
      position = target = element.scrollTop
      last = performance.now()
    }
    if ((target - position) * delta < 0) target = position
    target = Math.max(
      0,
      Math.min(element.scrollHeight - element.clientHeight, Math.round(target + delta)),
    )
    if (!frame && position !== target) {
      // Start a discrete terminal notch immediately. The remaining distance
      // glides at the display cadence without a one-frame pause at entry.
      if (source !== 'list') {
        const gap = target - position
        position += Math.sign(gap) * Math.max(1, Math.round(Math.abs(gap) * 0.16))
        element.scrollTop = position
      }
      if (position !== target) frame = requestAnimationFrame(tick)
    }
  }
  function wheel(e: WheelEvent) {
    if (source === 'chat') {
      if (
        e.ctrlKey ||
        e.shiftKey ||
        e.defaultPrevented ||
        !e.deltaY ||
        Math.abs(e.deltaX) > Math.abs(e.deltaY)
      )
        return
      const nested =
        e.target instanceof Element &&
        e.target.closest<HTMLElement>('pre,textarea,.pt-text-preview,.pt-table,.pt-shell,.pt-diff')
      if (
        nested &&
        (e.deltaY < 0
          ? nested.scrollTop > 0
          : nested.scrollTop + nested.clientHeight < nested.scrollHeight - 1)
      ) {
        cancel()
        return
      }
      if (e.deltaY < 0 && element.scrollTop > 0) leaveTail?.()
    }
    if (
      !e.deltaY ||
      e.defaultPrevented ||
      !e.cancelable ||
      e.ctrlKey ||
      e.shiftKey ||
      Math.abs(e.deltaX) > Math.abs(e.deltaY) ||
      (e.target instanceof Element && e.target.closest('textarea,select,[contenteditable=true]')) ||
      !stepped(e) ||
      !motionEnabled()
    ) {
      cancel()
      return
    }
    e.preventDefault()
    glide(e.deltaY * (e.deltaMode === 1 ? 22 : e.deltaMode === 2 ? element.clientHeight : 1))
  }
  if (source !== 'transcript') element.addEventListener('wheel', wheel, { passive: false })
  element.addEventListener('pointerdown', cancel, true)
  element.addEventListener('keydown', cancel, true)
  function dispose() {
    cancel()
    element.removeEventListener('wheel', wheel)
    element.removeEventListener('pointerdown', cancel, true)
    element.removeEventListener('keydown', cancel, true)
  }
  return { move, dispose, cancel }
}
// React 19 callback refs dispose listeners and cancel unfinished momentum.
export function smoothList(node: HTMLElement | null) {
  if (node) return scrollMotion(node).dispose
}
