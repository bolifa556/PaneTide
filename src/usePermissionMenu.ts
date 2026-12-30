import { useLayoutEffect, useRef, useState } from 'react'
import type { Terminal } from '@xterm/xterm'
import { paste, readFrame, type Frame } from './nativeComposer'

// A click can be undone before SSH has even shown the menu. Only send
// Escape while the terminal demonstrably shows that permission picker.
type Phase = 'idle' | 'opening' | 'live' | 'dismissed' | 'closing' | 'reopen'
export function usePermissionMenu(
  t: Terminal,
  frame: Frame | null,
  active: boolean,
  available: boolean,
  pending: string,
) {
  const trigger = useRef<HTMLButtonElement>(null)
  const cached = useRef<Frame | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const state = useRef<Phase>('idle')
  const ready = useRef(false)
  ready.current = active && available
  const change = (next: Phase) => {
    state.current = next
    setPhase(next)
  }
  const open = phase === 'live' || phase === 'opening' || phase === 'reopen'
  const show = () => {
    if (!ready.current || open) return
    if (state.current === 'closing') return change('reopen')
    if (state.current === 'dismissed') return change('opening')
    if (frame?.kind !== 'input') return
    change('opening')
    if (!ready.current || state.current !== 'opening' || readFrame(t)?.kind !== 'input') {
      if (['opening', 'dismissed'].includes(state.current)) change('idle')
      return
    }
    t.input(paste('/permissions') + '\r')
  }
  const dismiss = () => {
    if (state.current === 'reopen') return change('closing')
    if (!['opening', 'live', 'dismissed'].includes(state.current)) return
    if (pending) return change('closing') // never cancel an already submitted choice
    if (available && readFrame(t)?.kind === 'permissions') {
      change('closing')
      t.input('\x1b')
    } else change('dismissed')
  }

  useLayoutEffect(() => {
    if (frame?.kind === 'permissions') {
      if (frame.choices.length) cached.current = frame
      if (state.current === 'closing' || state.current === 'reopen') return
      if (!ready.current || state.current === 'dismissed') {
        if (!available || state.current === 'idle') change('dismissed')
        if (available) dismiss()
        return
      }
      if (state.current !== 'live') change('live')
      return
    }
    if (frame?.kind !== 'input') {
      if (state.current !== 'idle') change('idle')
      return
    }
    if (state.current === 'reopen') {
      change('idle')
      if (ready.current && readFrame(t)?.kind === 'input') {
        change('opening')
        t.input(paste('/permissions') + '\r')
      }
    } else if (state.current === 'live' || state.current === 'closing') change('idle')
    else if (!ready.current && state.current === 'opening') change('dismissed')
  }, [t, frame, active, available])
  useLayoutEffect(() => {
    if (!open || !ready.current) return
    const button = trigger.current
    button?.focus({ preventScroll: true })
    const screen = button?.closest('.screen')
    function outside(e: PointerEvent) {
      const el = e.target
      if (
        !(el instanceof Element) ||
        button?.contains(el) ||
        screen?.querySelector('.permissions')?.contains(el) ||
        screen?.querySelector('.compose-send')?.contains(el)
      )
        return
      dismiss()
    }
    function key(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopImmediatePropagation()
      dismiss()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [open, active, available, pending, t])
  useLayoutEffect(() => {
    if (!available || !['opening', 'dismissed', 'closing', 'reopen'].includes(phase)) return
    // A command may be unavailable or the connection may have stalled.
    const timer = window.setTimeout(() => {
      const current = readFrame(t)
      if (current?.kind === 'permissions') change('live')
      else change('idle')
    }, 5500)
    return () => clearTimeout(timer)
  }, [phase, t, available])
  useLayoutEffect(
    () => () => {
      ready.current = false
    },
    [],
  )
  const verified = phase === 'live' && frame?.kind === 'permissions' && frame.choices.length > 0
  const menu =
    open && frame && (frame.kind === 'input' || frame.kind === 'permissions')
      ? verified
        ? frame
        : (cached.current ?? { ...frame, kind: 'permissions' as const, choices: [] })
      : null
  return { trigger, open, menu, verified, waiting: phase !== 'idle', dismiss, show }
}
