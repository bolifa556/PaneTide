// The local OS owns keyboard conventions, independent of the SSH host.
type Key = Pick<
  KeyboardEvent,
  'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing'
>

export function shortcutsFor(platform: string) {
  const mac = platform === 'macos'
  const label = (key: string) => (mac ? '⌘' : 'Ctrl+Shift+') + key
  const hint = (key: string) => (mac ? '⌘' : 'Ctrl⇧') + key
  const held = (e: Key) =>
    !e.isComposing &&
    !e.altKey &&
    (mac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey)
  const match = (e: Key) => {
    if (!e.isComposing && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
      if (!e.altKey && e.shiftKey && e.code === 'KeyJ') return 'attention'
      if (e.altKey && !e.shiftKey) {
        if (e.code === 'Digit1') return 'focus-main'
        if (e.code === 'Digit2') return 'focus-side'
      }
    }
    if (!held(e)) return ''
    // Shift can turn digits and punctuation into symbols in non-Mac webviews.
    const key = /^Digit[1-9]$/.test(e.code)
      ? e.code.slice(-1)
      : e.code === 'Comma'
        ? ','
        : e.key.toLowerCase()
    return key === 'enter' || /^[1-9nkbw,]$/.test(key) ? key : ''
  }
  return { mac, label, hint, held, match }
}

// macOS may skip every button when tabbing out of a programmatically focused
// popover. Follow its controls in DOM order and leave both ends open.
export function tabInPopover(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== 'Tab' || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
  const controls = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input[type=range]:enabled'),
  ).filter((el) => el.tabIndex >= 0 && !el.closest('[inert]') && el.getClientRects().length)
  const index = controls.indexOf(e.target as HTMLElement)
  const next = controls[e.shiftKey ? (index < 0 ? controls.length - 1 : index - 1) : index + 1]
  if (!next) return
  e.preventDefault()
  next.focus()
}

// Keep modifier feedback local to the rail. Holding Command should never
// re-render the conversation list, move focus, or start a terminal.
export function watchHints(rail: HTMLElement, keys: ReturnType<typeof shortcutsFor>) {
  let timer = 0
  // Split commands use Command/Control + Alt, independent of rail shortcuts.
  const showSplit = (e?: KeyboardEvent) => {
    document.documentElement.toggleAttribute(
      'data-split-hints',
      !!e && !e.isComposing && (keys.mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey),
    )
  }
  const hide = () => {
    clearTimeout(timer)
    timer = 0
    rail.removeAttribute('data-hints')
    document.documentElement.removeAttribute('data-menu-hints')
  }
  const down = (e: KeyboardEvent) => {
    showSplit(e)
    if (!keys.held(e)) return hide()
    if (!['Meta', 'Control', 'Shift'].includes(e.key)) {
      if (timer) hide()
      return
    }
    if (timer || rail.hasAttribute('data-hints')) return
    timer = window.setTimeout(() => {
      timer = 0
      rail.toggleAttribute('data-hints', true)
      document.documentElement.setAttribute('data-menu-hints', '')
    }, 160)
  }
  const up = (e: KeyboardEvent) => {
    showSplit(e)
    if (!keys.held(e) || e.key === 'Meta' || (!keys.mac && (e.key === 'Control' || e.key === 'Shift')))
      hide()
  }
  const clear = () => {
    showSplit()
    hide()
  }
  window.addEventListener('keydown', down, true)
  window.addEventListener('keyup', up, true)
  window.addEventListener('blur', clear)
  document.addEventListener('visibilitychange', clear)
  return () => {
    clear()
    window.removeEventListener('keydown', down, true)
    window.removeEventListener('keyup', up, true)
    window.removeEventListener('blur', clear)
    document.removeEventListener('visibilitychange', clear)
  }
}
