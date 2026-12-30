// Cache only replaceable encoded files. Preview/attachment ownership is independent.
type Owner = { visible: boolean; device?: string }
type Entry = { owner: Owner; id: string; file: File }
export type Priority = 0 | 1 | 2 // near viewport, visible, explicit request
export type PictureJob = {
  owner: Owner
  priority: Priority
  start: (done: () => void) => void
  cancel: () => void
}
const MB = 1024 * 1024
const cores = typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency || 4
const memory =
  typeof navigator === 'undefined'
    ? 8
    : ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8)
export class PicturePool {
  private files = new Map<string, Entry>()
  private bytes = 0
  private ids = new WeakMap<Owner, number>()
  private next = 0
  private queued = new Set<PictureJob>()
  private active = new Set<PictureJob>()
  constructor(
    private budget = MB * Math.min(48, Math.max(6, memory * 3)),
    private parallel = Math.max(3, Math.min(10, cores)),
  ) {}
  private key(owner: Owner, id: string) {
    if (!this.ids.has(owner)) this.ids.set(owner, ++this.next)
    return this.ids.get(owner) + ':' + id
  }
  get(owner: Owner, id: string) {
    const key = this.key(owner, id),
      item = this.files.get(key)
    if (item) {
      this.files.delete(key)
      this.files.set(key, item)
    }
    return item?.file
  }
  put(owner: Owner, id: string, file: File) {
    if (!owner.visible || file.size > this.budget) return
    this.drop(owner, id)
    this.files.set(this.key(owner, id), { owner, id, file })
    this.bytes += file.size
    while (this.bytes > this.budget) {
      const oldest = this.files.values().next().value!
      this.drop(oldest.owner, oldest.id)
    }
  }
  drop(owner: Owner, id: string) {
    const key = this.key(owner, id)
    this.bytes -= this.files.get(key)?.file.size || 0
    this.files.delete(key)
  }
  trim(owner?: Owner) {
    if (!owner) {
      this.files.clear()
      this.bytes = 0
      return
    }
    for (const f of this.files.values()) if (f.owner === owner) this.drop(owner, f.id)
  }
  schedule(job: PictureJob) {
    this.queued.add(job)
    this.pump()
  }
  cancel(owner: Owner) {
    this.trim(owner)
    for (const task of [...this.queued, ...this.active]) if (task.owner === owner) this.withdraw(task)
  }
  withdraw(task: PictureJob) {
    if (this.queued.delete(task) || this.active.has(task)) task.cancel()
  }
  pump() {
    // One normal read per serialized backend. Prefer idle devices when two
    // visible panes compete. A user click need not wait for background traffic.
    while (this.queued.size) {
      const busy = new Set<Owner>()
      const devices = new Map<string | Owner, number>()
      for (const job of this.active) {
        busy.add(job.owner)
        const id = job.owner.device ?? job.owner
        devices.set(id, (devices.get(id) || 0) + 1)
      }
      let next: PictureJob | undefined
      let score = -Infinity
      for (const job of this.queued) {
        const { owner, priority } = job
        if (!owner.visible) continue
        const same = devices.get(owner.device ?? owner) || 0
        if (
          priority !== 2 &&
          (busy.has(owner) || same >= Math.ceil(this.parallel / 2) || this.active.size >= this.parallel)
        )
          continue
        if (priority === 0 && this.active.size >= Math.ceil(this.parallel / 2)) continue
        if (priority === 2 && [...this.active].some((a) => a.owner === owner && a.priority === 2))
          continue
        const rank = priority * 100 - same
        if (rank > score) {
          score = rank
          next = job
        }
      }
      if (!next) return
      this.queued.delete(next)
      this.active.add(next)
      const done = () => {
        if (this.active.delete(next)) queueMicrotask(() => this.pump())
      }
      try {
        next.start(done)
      } catch {
        done()
        next.cancel()
      }
    }
  }
}
export const pictures = new PicturePool()
if (typeof window !== 'undefined') {
  window.addEventListener('panetide:memory-pressure', () => pictures.trim())
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pictures.trim()
  })
}
