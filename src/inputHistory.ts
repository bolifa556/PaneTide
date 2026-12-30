// One instance per live terminal. Codex writes history.jsonl. A lazy read
// fills the older end of this in-memory list when the first ↑ needs it.
export function inputHistory(read: () => Promise<string[]>) {
  let entries: string[] = []
  let position = -1
  let original = ''
  let generation = 0
  let loaded = false
  let loading: Promise<void> | undefined
  const edits = new Map<number, string>()

  function cancel() {
    generation++
  }

  function sent(text: string) {
    cancel()
    edits.clear()
    original = ''
    position = -1
    if (text.trim()) entries = [text, ...entries].slice(0, 64)
  }

  async function step(older: boolean, text: string, display: (text: string) => void) {
    const ticket = ++generation
    if (position < 0) original = text
    else edits.set(position, text)
    if (older && position + 1 >= entries.length && !loaded && entries.length < 64) {
      loading ??= read()
        .then((native) => {
          // A just-submitted entry may or may not have reached the native log.
          // Match the suffix of this session against the head of the log.
          let overlap = Math.min(entries.length, native.length)
          while (overlap && !entries.slice(-overlap).every((v, i) => native[i] === v)) overlap--
          entries = entries.concat(native.slice(overlap)).slice(0, 64)
          loaded = true
        })
        .finally(() => {
          loading = undefined
        })
      try {
        await loading
      } catch {
        return // Keep the draft. A later ↑ may retry after a transient disconnect.
      }
    }
    if (generation !== ticket) return
    const next = position + (older ? 1 : -1)
    if (next < -1 || next >= entries.length) return
    position = next
    display(next < 0 ? original : (edits.get(next) ?? entries[next]))
    if (next < 0) edits.clear()
  }
  return { cancel, sent, step }
}

// Preserve ordinary caret navigation, including wrapped lines, selections
// and IME modifiers. The native textarea handles all non-boundary movement.
export function atHistoryEdge(area: HTMLTextAreaElement, older: boolean) {
  const { selectionStart: at, selectionEnd, value } = area
  if (at !== selectionEnd) return false
  if (at === (older ? 0 : value.length)) return true
  const lines = value.split('\n')
  const lineHeight = parseFloat(getComputedStyle(area).lineHeight)
  // During a shrink animation the viewport can still be taller than the
  // text. useEditorSize has already measured the destination height.
  const height = area.scrollHeight
  const target = parseFloat(area.style.height)
  const content = height <= area.clientHeight && target < height ? target : height
  if (content > (lines.length + 0.5) * lineHeight) return false
  return older ? at <= lines[0].length : at > value.lastIndexOf('\n')
}
