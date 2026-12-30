import { invoke } from '@tauri-apps/api/core'
import type { PointerEvent } from 'react'

// A WebKit selection can start on the text crossed by a drag even if the
// handle itself is unselectable. Only protect a gesture that began on chrome.
export function guardSelection() {
  const block = (event: Event) => event.preventDefault()
  document.addEventListener('selectstart', block, true)
  document.addEventListener('dragstart', block, true)
  return () => {
    document.removeEventListener('selectstart', block, true)
    document.removeEventListener('dragstart', block, true)
  }
}

function nativeDrag() {
  const release = guardSelection()
  const events = ['pointerup', 'pointercancel', 'mouseup', 'blur', 'pointerdown'] as const
  function end(event?: Event) {
    // Window captures the editor's blur as the drag begins. Only a real
    // window blur should release selection protection mid-gesture.
    if (event?.type === 'blur' && event.target !== window) return
    release()
    document.body.classList.remove('window-moving')
    for (const name of events) window.removeEventListener(name, end, true)
    window.removeEventListener('pointermove', check, true)
    window.removeEventListener('keydown', escape, true)
  }
  // AppKit can consume mouse-up inside its own drag loop.
  function check(e: globalThis.PointerEvent) {
    if (!(e.buttons & 1)) end()
  }
  function escape(e: KeyboardEvent) {
    if (e.key === 'Escape') end()
  }
  document.body.classList.add('window-moving')
  for (const name of events) window.addEventListener(name, end, true)
  window.addEventListener('pointermove', check, true)
  window.addEventListener('keydown', escape, true)
}

// AppKit should get the original mouse-down, without waiting for a JS drag
// threshold. Keep xterm selection, editors, handles and menus independent.
export function dragWindow(e: PointerEvent) {
  if (
    e.button !== 0 ||
    !e.isPrimary ||
    e.pointerType !== 'mouse' ||
    e.defaultPrevented ||
    e.ctrlKey ||
    e.metaKey ||
    e.shiftKey ||
    e.altKey
  )
    return
  e.preventDefault()
  e.stopPropagation()
  nativeDrag()
  void invoke('drag_window').catch(() => {})
}

export function dragBackground(e: PointerEvent) {
  const target = e.target as HTMLElement
  if (target.hasAttribute('data-tauri-drag-region')) {
    if (e.isPrimary && e.button === 0) nativeDrag()
    return
  }
  // Only exact surfaces are draggable. Never inherit dragging in a portal,
  // a nested control or an unknown interactive element.
  if (
    target.matches(
      '.empty,.screen,.pane,.plane,.board,.settings,.pref,.settings-title,.rail,.nav-scroll,.rail-heading,.rail-heading .spacer,.group .spacer,.pane-bar,.window-area,.nav-actions,.app main',
    )
  )
    dragWindow(e)
}
