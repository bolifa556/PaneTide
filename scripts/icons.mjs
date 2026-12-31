import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const mark = readFileSync(resolve(root, 'public/panetide.svg'), 'utf8').match(
  /<defs>[\s\S]+(?=<\/svg>)/,
)[0]
const icon = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <title>PaneTide</title>
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2=".35" y2="1">
      <stop stop-color="#ffffff"/><stop offset="1" stop-color="#f7f8fb"/>
    </linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop stop-color="#ffffff"/><stop offset="1" stop-color="#dce0e7"/>
    </linearGradient>
  </defs>
  <path fill="url(#tile)" stroke="url(#rim)" stroke-width="5" d="M383 99H641C744 99 800 99 855 148Q925 205 925 383V641C925 744 925 800 876 855Q819 925 641 925H383C280 925 224 925 169 876Q99 819 99 641V383C99 280 99 224 148 169Q205 99 383 99Z"/>
  <g transform="translate(300 244) scale(1.27)">
    ${mark}</g>
</svg>
`
const path = resolve(root, 'src-tauri/icons/panetide.svg')
writeFileSync(path, icon)
execFileSync(resolve(root, 'node_modules/.bin/tauri'), ['icon', path, '-o', process.argv[2]], {
  cwd: root,
})
// Keep the macOS tile in the ICNS. Use the full canvas for taskbar icons.
const out = resolve(process.argv[2])
const glyph = resolve(out, 'glyph.svg')
const sizes = [16, 20, 24, 32, 40, 48, 64, 256, 512]
const header = Buffer.alloc(6 + (sizes.length - 1) * 16)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length - 1, 4)
const chunks = [header]
let offset = header.length
for (const [index, size] of sizes.entries()) {
  const shape = size <= 24 ? mark.replace('140V373', '151V363').replace('323 250', '334 248') : mark
  writeFileSync(
    glyph,
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-38 -19 467 467">' +
      shape +
      '</svg>',
  )
  execFileSync(
    resolve(root, 'node_modules/.bin/tauri'),
    ['icon', glyph, '-o', out, '-p', String(size)],
    { cwd: root },
  )
  const png = readFileSync(resolve(out, size + 'x' + size + '.png'))
  if (size === 32) writeFileSync(resolve(out, 'tray-color.png'), png)
  if (size === 512) {
    writeFileSync(resolve(out, 'icon.png'), png)
    break
  }
  const i = 6 + index * 16
  header[i] = header[i + 1] = size % 256
  header.writeUInt16LE(1, i + 4)
  header.writeUInt16LE(32, i + 6)
  header.writeUInt32LE(png.length, i + 8)
  header.writeUInt32LE(offset, i + 12)
  offset += png.length
  chunks.push(png)
}
writeFileSync(resolve(out, 'icon.ico'), Buffer.concat(chunks))
