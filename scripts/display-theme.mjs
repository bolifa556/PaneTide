// Node 24 reads this TypeScript module directly during a portable build.
import { themes, displayPalette } from '../src/appearance.ts'
const tray = process.argv.includes('--tray')
if (tray) console.log('static const COLORREF colors[][3] = {')
for (const theme of themes) {
  const { panel, fg, sub, accent, 'on-accent': onAccent, danger } = displayPalette(theme)
  if (tray) {
    const rgb = (color) =>
      color
        .slice(1)
        .match(/../g)
        .map((hex) => parseInt(hex, 16))
    const bg = rgb(panel)
    const hover = bg.map((v) => Math.round(v * 0.9 + (theme.light ? 0 : 25.5)))
    console.log('{' + [bg, rgb(fg), hover].map((c) => 'RGB(' + c.join(',') + ')').join(',') + '},')
    continue
  }
  console.log([panel, fg, sub, accent, onAccent, danger].join(' '))
}
if (tray) console.log('};')
