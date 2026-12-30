// Coordinates are relative to the visually oriented, original attachment.
// Only these small records are saved alongside it. Rendering is deferred
// until transfer, so edits and draft restores never re-encode the source.
export type Annotation = { x: number; y: number; w: number; h: number; note: string }
export function marksOf(value: unknown): Annotation[] | undefined {
  if (!Array.isArray(value)) return
  const rows = value.filter(
    (a) =>
      a &&
      typeof a.note === 'string' &&
      a.note.length <= 180 &&
      [a.x, a.y, a.w, a.h].every((n) => Number.isFinite(n) && n >= 0 && n <= 1),
  )
  return rows.length ? rows : undefined
}
export function annotationSize(w: number, h: number) {
  return Math.min(Math.min(w, h) * 0.12, Math.max(10, Math.max(w, h) / 72))
}
export function badge(p: Annotation, w: number, h: number, r: number) {
  return [Math.max(r, Math.min(w - r, p.x * w)), Math.max(r, Math.min(h - r, p.y * h))]
}
export async function annotatedFile(file: File, marks: Annotation[]) {
  const image = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(
      1,
      Math.sqrt(16_000_000 / (image.width * image.height)),
      8192 / Math.max(image.width, image.height),
    )
    const w = (canvas.width = Math.max(1, Math.round(image.width * scale)))
    const h = (canvas.height = Math.max(1, Math.round(image.height * scale)))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error('无法生成标注图片，请重试')
    ctx.drawImage(image, 0, 0, w, h)
    const r = annotationSize(w, h)
    ctx.font = '600 ' + r * 1.22 + 'px system-ui'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    marks.forEach((p, i) => {
      const [x, y] = badge(p, w, h, r)
      if (p.w && p.h) {
        ctx.lineJoin = 'round'
        ctx.lineWidth = r * 0.32
        ctx.strokeStyle = '#fff'
        ctx.strokeRect(p.x * w, p.y * h, p.w * w, p.h * h)
        ctx.lineWidth = r * 0.2
        ctx.strokeStyle = '#da364e'
        ctx.strokeRect(p.x * w, p.y * h, p.w * w, p.h * h)
      }
      ctx.beginPath()
      ctx.arc(x, y, r, 0, 2 * Math.PI)
      ctx.lineWidth = r * 0.1
      ctx.strokeStyle = '#fff'
      ctx.fillStyle = '#da364e'
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = '#fff'
      ctx.fillText(String(i + 1), x, y + r * 0.04, r * 1.6)
    })
    const encode = (type: string) =>
      new Promise<Blob>((ok, no) =>
        canvas.toBlob((b) => (b ? ok(b) : no(Error('无法生成标注图片'))), type, 0.94),
      )
    let blob = await encode('image/png')
    if (blob.size > 32 * 1024 * 1024) blob = await encode('image/webp')
    if (blob.size > 32 * 1024 * 1024) throw Error('标注图片过大，请缩小图片后再试')
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '-标注.' + blob.type.slice(6), {
      type: blob.type,
    })
  } finally {
    image.close()
    canvas.width = canvas.height = 0
  }
}
export function annotationNotes(files: { image: boolean; marks?: Annotation[] }[]) {
  let n = 0
  const text: string[] = []
  for (const file of files) {
    if (!file.image) continue
    n++
    file.marks?.forEach(({ note }, i) => {
      if (note.trim()) text.push('图 ' + n + ' · 标注 ' + (i + 1) + '　' + note.trim())
    })
  }
  return text
}
