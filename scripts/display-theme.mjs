// Node 24 reads this TypeScript module directly during a portable build.
import { themes, displayPalette } from '../src/appearance.ts'
for (const theme of themes) {
  const { panel, fg, sub, accent, 'on-accent': onAccent, danger } = displayPalette(theme)
  console.log([panel, fg, sub, accent, onAccent, danger].join(' '))
}
