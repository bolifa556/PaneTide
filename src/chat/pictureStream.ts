import { publishHistory, savedImage, storeFile } from './library'
import { previewImage } from '../previewImage'
import { pictures, type PictureJob, type Priority } from './imagePool'
export type Picture = { id: string; name: string; width?: number; height?: number }
export type ImagePacket = {
  request?: string
  failed?: boolean
  data?: string
  mime?: string
  done?: boolean
}
type Sender = (request: string, id: string, priority: boolean, cancel?: boolean) => Promise<void>
type Transfer = { promise: Promise<File>; job: PictureJob; consumers: number }
function decode(encoded: string) {
  const typed = Uint8Array as typeof Uint8Array & { fromBase64?: (v: string) => Uint8Array<ArrayBuffer> }
  if (typed.fromBase64) return typed.fromBase64(encoded)
  const raw = atob(encoded),
    bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}
export function imageStream(device?: string, chat?: string) {
  let send: Sender | undefined
  const owner = { visible: true, device }
  const loading = new Map<string, Transfer>()
  const active = new Map<string, (p: ImagePacket) => void>()
  const watchers = new Set<(v: boolean) => void>()
  function create(pic: Picture, priority: Priority) {
    const request = crypto.randomUUID()
    let resolve!: (file: File) => void, reject!: () => void
    const promise = new Promise<File>((ok, no) => {
      resolve = ok
      reject = () => no(Error('图片读取已取消或不可用'))
    })
    let timeout: ReturnType<typeof setTimeout> | undefined
    let release: (() => void) | undefined
    const finish = (file?: File) => {
      if (loading.get(pic.id)?.job !== job) return
      loading.delete(pic.id)
      active.delete(request)
      clearTimeout(timeout)
      if (file) {
        pictures.put(owner, pic.id, file)
        resolve(file)
      } else reject()
      release?.()
    }
    const job: PictureJob = {
      owner,
      priority,
      cancel: () => {
        if (release && send) void send(request, pic.id, false, true).catch(() => {})
        finish()
      },
      start: (done) => {
        release = done
        if (!send) return finish()
        const parts: BlobPart[] = []
        let size = 0
        const touch = () => {
          clearTimeout(timeout)
          timeout = setTimeout(job.cancel, 30000)
        }
        active.set(request, (p) => {
          if (p.failed || !p.data || !p.mime || !/^image\/(png|jpeg|webp|gif)$/.test(p.mime))
            return finish()
          try {
            const block = decode(p.data)
            size += block.length
            if (size > 32 * 1024 * 1024) return job.cancel()
            parts.push(block)
            if (!p.done) {
              touch()
              return
            }
            const name = pic.name.split('/').pop() || 'image'
            const ext = /\.(png|jpe?g|gif|webp)$/i.test(name) ? '' : '.' + p.mime.split('/')[1]
            const file = new File(parts, name + ext, { type: p.mime })
            if (chat)
              void storeFile(chat, 'pic:' + pic.id, file)
                .then(() => publishHistory(chat))
                .catch(() => {})
            finish(file)
          } catch {
            finish()
          }
        })
        touch()
        void send(request, pic.id, job.priority === 2).catch(() => finish())
      },
    }
    const transfer = { promise, job, consumers: 0 }
    loading.set(pic.id, transfer)
    pictures.schedule(job)
    return transfer
  }
  async function read(pic: Picture, signal?: AbortSignal, priority: Priority = 2) {
    if (signal?.aborted) return Promise.reject(Error())
    const hit = pictures.get(owner, pic.id)
    if (hit) return Promise.resolve(hit)
    if (chat && !loading.has(pic.id)) {
      const disk = await savedImage(chat, pic).catch(() => undefined)
      if (signal?.aborted) throw Error()
      if (disk) {
        pictures.put(owner, pic.id, disk)
        return disk
      }
    }
    if (!send) return Promise.reject(Error())
    const entry = loading.get(pic.id) ?? create(pic, priority)
    entry.consumers++
    if (priority > entry.job.priority) {
      entry.job.priority = priority
      pictures.pump()
    }
    if (!signal) return entry.promise
    const stop = () => {
      if (--entry.consumers === 0) pictures.withdraw(entry.job)
    }
    signal.addEventListener('abort', stop, { once: true })
    return entry.promise.finally(() => signal.removeEventListener('abort', stop))
  }
  return {
    chat,
    read,
    async thumbnail(pic: Picture, signal: AbortSignal, priority: Priority) {
      const key = 'thumb:' + pic.id
      const previous = pictures.get(owner, key)
      if (previous) return previous
      const file = await read(pic, signal, priority)
      const image = await previewImage(file, false, () => !signal.aborted, true)
      if (!image || signal.aborted) return
      if (image !== file) pictures.put(owner, key, new File([image], file.name, { type: image.type }))
      return image
    },
    watch(cb: (v: boolean) => void) {
      watchers.add(cb)
      cb(owner.visible)
      return () => watchers.delete(cb)
    },
    promote(id: string) {
      const task = loading.get(id)?.job
      if (task?.priority === 0) {
        task.priority = 1
        pictures.pump()
      }
    },
    evict(id: string) {
      pictures.drop(owner, id)
      pictures.drop(owner, 'thumb:' + id)
    },
    visible(value: boolean) {
      if (value === owner.visible) return
      owner.visible = value
      for (const cb of watchers) cb(value)
      if (value) pictures.pump()
      else pictures.trim(owner)
    },
    trim: () => pictures.trim(owner),
    connect: (next: Sender) => {
      send = next
    },
    receive: (p: ImagePacket) => {
      if (p.request) active.get(p.request)?.(p)
    },
    close() {
      send = undefined
      pictures.cancel(owner)
      active.clear()
      loading.clear()
    },
  }
}
