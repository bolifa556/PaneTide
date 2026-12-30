import { fitAfterLayout } from './drag'

export function boardMotionEnabled() {
  return (
    document.documentElement.dataset.motion === 'true' &&
    !matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

const moving = new Map<HTMLElement, Animation>()
export function finishBoardMotion() {
  for (const a of moving.values()) a.cancel()
  moving.clear()
}

function box(el: HTMLElement, plane: DOMRect) {
  const r = el.getBoundingClientRect()
  return {
    left: r.left - plane.left + 'px',
    top: r.top - plane.top + 'px',
    width: r.width + 'px',
    height: r.height + 'px',
  }
}

// The material is painted once by the board. Crop the moving pane out of
// each sibling so translucent themes never show two terminals superimposed.
function exclude(area: ReturnType<typeof box>, element: DOMRect, parent: DOMRect) {
  const l = Math.round(parseFloat(area.left) + parent.left - element.left)
  const t = Math.round(parseFloat(area.top) + parent.top - element.top)
  const r = l + parseFloat(area.width)
  const b = t + parseFloat(area.height)
  return {
    clipPath:
      'polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ' +
      l +
      'px ' +
      t +
      'px, ' +
      r +
      'px ' +
      t +
      'px, ' +
      r +
      'px ' +
      b +
      'px, ' +
      l +
      'px ' +
      b +
      'px, ' +
      l +
      'px ' +
      t +
      'px)',
  }
}

// Capture the *presented* rects, including an in-flight animation. The layout
// effect installs final bounds first, then animates only the changed boxes.
// No transformed glyphs, detached terminals, screenshots or duplicate views.
export function captureBoard(focus?: string) {
  const plane = document.querySelector<HTMLElement>('.board:not([hidden]) .plane')
  if (!plane || !boardMotionEnabled()) return null
  const parent = plane.parentElement!.getBoundingClientRect()
  const old = new Map<HTMLElement, ReturnType<typeof box>>()
  for (const el of plane.querySelectorAll<HTMLElement>('.pane:not([data-parked]),.sash')) {
    if (focus && el.dataset.id !== focus) continue
    old.set(el, box(el, parent))
  }
  finishBoardMotion()
  return (next: HTMLElement) => {
    if (next !== plane || !boardMotionEnabled()) return
    const rect = next.getBoundingClientRect()
    const changes: { el: HTMLElement; frames: Keyframe[] }[] = []
    for (const [el, presented] of old) {
      const from = {
        ...presented,
        left: parseFloat(presented.left) + parent.left - rect.left + 'px',
        top: parseFloat(presented.top) + parent.top - rect.top + 'px',
      }
      if (!el.isConnected || el.hidden || el.hasAttribute('data-parked')) continue
      const to = box(el, rect)
      if (
        from.left === to.left &&
        from.top === to.top &&
        from.width === to.width &&
        from.height === to.height
      )
        continue
      if (focus) {
        for (const sibling of next.querySelectorAll<HTMLElement>('.pane,.sash')) {
          if (sibling === el) continue
          const r = sibling.getBoundingClientRect()
          changes.push({ el: sibling, frames: [exclude(from, r, rect), exclude(to, r, rect)] })
        }
      }
      // Give the moving pane a subtle edge only in transit. The text keeps
      // its real pixel size and the first and last frames stay flush.
      const frames: Keyframe[] = [from, to]
      if (focus) {
        for (const frame of frames) {
          frame.zIndex = '4'
          frame.borderRadius = '0px'
          frame.boxShadow = '0 0 0 0 transparent,0 0 0 0 transparent'
        }
        frames.splice(1, 0, {
          offset: 0.53,
          borderRadius: '12px',
          boxShadow: '0 0 0 1px color-mix(in srgb, var(--fg) 12%, transparent), 0 6px 16px 0 #0002',
        })
      }
      changes.push({ el, frames })
    }
    for (const { el, frames } of changes) {
      const animation = el.animate(frames, {
        duration: focus ? 245 : 195,
        easing: 'cubic-bezier(.2,.78,.24,1)',
      })
      moving.set(el, animation)
      animation.onfinish = () => {
        if (moving.get(el) !== animation) return
        moving.delete(el)
        if (!moving.size) fitAfterLayout()
      }
    }
  }
}
