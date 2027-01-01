import type { ChangedFile, Entry } from './turnLog'

type Lines = { add: number; remove: number }
export function lineCounts(change: ChangedFile): Lines | undefined {
  if (change.counts) return change.counts
  if (change.truncated || !change.diff) return
  let found = false,
    add = 0,
    remove = 0,
    old = 0,
    next = 0
  for (const line of change.diff.split('\n')) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (header) {
      if (old || next) return
      old = Number(header[1] ?? 1)
      next = Number(header[2] ?? 1)
      found = true
      continue
    }
    if (!old && !next) continue
    if (line.startsWith('\\')) continue
    if (line.startsWith('+')) {
      add++
      next--
    } else if (line.startsWith('-')) {
      remove++
      old--
    } else if (line.startsWith(' ')) {
      old--
      next--
    } else return
    if (old < 0 || next < 0) return
  }
  if (found && !old && !next) return { add, remove }
}
export function changesFor(items: Entry[]) {
  const files = new Map<string, { path: string; changes: ChangedFile[]; lines?: Lines }>()
  let add = 0,
    remove = 0,
    complete = true
  for (const entry of items) {
    if (!['fileChange', 'turnDiff'].includes(entry.kind) || entry.status !== 'completed') continue
    for (const change of entry.changes ?? []) {
      const { path } = change
      if (!path) continue
      let file = files.get(path)
      if (!file) {
        file = { path, changes: [], lines: { add: 0, remove: 0 } }
        files.set(path, file)
      }
      file.changes.push(change)
      const lines = lineCounts(change)
      if (lines && file.lines) {
        file.lines.add += lines.add
        file.lines.remove += lines.remove
        add += lines.add
        remove += lines.remove
      } else {
        file.lines = undefined
        complete = false
      }
    }
  }
  return { files: [...files.values()], lines: complete ? { add, remove } : undefined }
}
