// The file submitted to the terminal never changes. Release the source
// decoder after drawing a small, high-DPI preview. Serialize large decodes
// to avoid holding a whole batch of photos uncompressed at once.
let next = Promise.resolve()
export function previewImage(file: Blob, wallpaper: boolean, current: () => boolean, contain = false) {
  const build = async () => {
    if (!current()) return
    // Release the bitmap explicitly. Detached HTML images may otherwise keep
    // a full decoder in the browser image cache long after their URL is gone.
    const bitmap =
      contain && typeof createImageBitmap === 'function'
        ? await createImageBitmap(file).catch(() => null)
        : null
    let source: string | undefined
    try {
      if (!current()) return
      const img = bitmap || new Image()
      if (img instanceof HTMLImageElement) {
        source = URL.createObjectURL(file)
        img.decoding = 'async'
        img.src = source
        await img.decode()
      }
      if (!current()) return
      const w = img.width,
        h = img.height
      const pixels = w * h
      if (!pixels || (wallpaper && pixels > 34_000_000)) throw Error('图片尺寸无效')
      // Keep at least a 4K canvas for wallpapers and the current display's
      // native pixel count on larger displays. Avoid upscaling an original.
      const budget = wallpaper
        ? Math.max(3840 * 2160, screen.width * screen.height * devicePixelRatio ** 2)
        : 320 * 320
      if (pixels <= budget) return file
      const canvas = document.createElement('canvas')
      const scale = wallpaper ? Math.sqrt(budget / pixels) : contain ? Math.min(1, 432 / w, 360 / h) : 1
      canvas.width = wallpaper || contain ? Math.max(1, Math.round(w * scale)) : 320
      canvas.height = wallpaper || contain ? Math.max(1, Math.round(h * scale)) : 320
      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: contain })
        if (!ctx) return file
        ctx.imageSmoothingQuality = 'high'
        const sw = wallpaper || contain ? w : Math.min(w, h),
          sh = wallpaper || contain ? h : sw
        ctx.drawImage(img, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height)
        if (img instanceof HTMLImageElement) img.removeAttribute('src')
        const thumb = await new Promise<Blob | null>((done) =>
          canvas.toBlob(done, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.94),
        )
        return thumb ?? file
      } finally {
        canvas.width = canvas.height = 0
      }
    } finally {
      bitmap?.close()
      if (source) URL.revokeObjectURL(source)
    }
  }
  const result = next.then(build)
  next = result.then(
    () => {},
    () => {},
  )
  return result
}
