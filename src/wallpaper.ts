import { nativeStore, put, get, pack, unpack } from './desktopStore'
import { useEffect, useState } from 'react'
import { previewImage } from './previewImage'

// One device-local wallpaper, shared by all connections.
async function imageDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('panetide-images', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('walls')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
async function wallpaper(key: string, update?: Blob | null): Promise<Blob | undefined> {
  const bytes = update ? await update.arrayBuffer() : null
  if (nativeStore()) {
    if (update !== undefined) {
      await put('w:' + key, update && bytes ? await pack([{ mime: update.type, bytes }]) : undefined)
      return
    }
    const [item] = unpack(await get('w:' + key))
    return item ? new Blob([item.bytes], { type: String(item.mime) }) : undefined
  }
  const db = await imageDB()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('walls', update === undefined ? 'readonly' : 'readwrite')
      const walls = tx.objectStore('walls')
      const request =
        update === undefined
          ? walls.get(key)
          : update
            ? walls.put({ mime: update.type, bytes }, key)
            : walls.delete(key)
      tx.oncomplete = () => {
        const rec = request.result
        resolve(rec?.bytes ? new Blob([rec.bytes], { type: rec.mime }) : undefined)
      }
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
export function useWallpaper(key: string, initial: boolean) {
  const [needed, setNeeded] = useState(initial)
  const [image, setImage] = useState({ key, url: '' })
  const [error, showError] = useState('')
  const [version, setVersion] = useState(0)
  useEffect(() => {
    showError('')
    if (!key || !needed) {
      setImage({ key, url: '' })
      return
    }
    let active = true,
      objectUrl = ''
    wallpaper(key)
      .then((blob) => (blob ? previewImage(blob, true, () => active) : undefined))
      .then((blob) => {
        if (active) {
          if (blob) objectUrl = URL.createObjectURL(blob)
          setImage({ key, url: objectUrl })
        }
      })
      .catch(() => {
        if (active) showError('无法读取本机壁纸')
      })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [key, version, needed])
  async function choose(file: File | null) {
    if (
      file &&
      (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 12 * 1024 * 1024)
    ) {
      showError('仅支持 12 MiB 以内的 PNG、JPEG 或 WebP 图片')
      return false
    }
    showError('')
    try {
      if (file) {
        const img = new Image()
        img.src = URL.createObjectURL(file)
        try {
          await img.decode()
          if (img.naturalWidth * img.naturalHeight > 34_000_000) throw Error()
        } finally {
          URL.revokeObjectURL(img.src)
        }
      }
      await wallpaper(key, file ? new Blob([file], { type: file.type }) : null)
      setVersion((n) => n + 1)
      return true
    } catch (e) {
      console.warn('Wallpaper import', e)
      showError('无法加载图片，请尝试较小的本地图片')
      return false
    }
  }
  return { key, url: needed && image.key === key ? image.url : '', choose, error, setNeeded }
}
