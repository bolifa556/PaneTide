import { ChevronRight } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import './disclosure.css'

export function Arrow({ open, className = '' }: { open: boolean; className?: string }) {
  return <ChevronRight aria-hidden="true" className={'fold-arrow ' + className} data-open={open} />
}

// Keep a zero-height track so a rapid reversal starts from the current height.
// The subtree is inert as soon as it closes and released after the transition.
export function Reveal({ open, children }: { open: boolean; children: ReactNode }) {
  const [retain, setRetain] = useState(open)
  useEffect(() => {
    if (open) {
      setRetain(true)
      return
    }
    if (!retain) return
    if (
      document.documentElement.dataset.motion !== 'true' ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setRetain(false)
      return
    }
    // A zero height panel or a window hidden mid-transition may not emit transitionend.
    const timer = window.setTimeout(() => setRetain(false), 235)
    return () => clearTimeout(timer)
  }, [open, retain])
  return (
    <div
      className="fold-region"
      inert={!open}
      data-open={open}
      onTransitionEnd={(e) => {
        if (!open && e.target === e.currentTarget && e.propertyName === 'grid-template-rows')
          setRetain(false)
      }}
    >
      <div>{(open || retain) && children}</div>
    </div>
  )
}

// Header and details share one paint surface, including the pressed state.
// Only the details unmount. Independent actions in the header remain focusable.
export function FoldPanel({
  open,
  header,
  children,
  className = '',
}: {
  open: boolean
  header: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <div className={'fold-panel ' + className} data-open={open}>
      {header}
      <Reveal open={open}>{children}</Reveal>
    </div>
  )
}

export function Disclosure({
  title,
  defaultOpen = false,
  children,
  className,
}: {
  title: string
  defaultOpen?: boolean
  children: ReactNode
  className?: string
}) {
  const [open, toggle] = useState(defaultOpen)
  return (
    <div className={className}>
      <button type="button" className="fold-label" aria-expanded={open} onClick={() => toggle(!open)}>
        <Arrow open={open} />
        {title}
      </button>
      <Reveal open={open}>{children}</Reveal>
    </div>
  )
}
