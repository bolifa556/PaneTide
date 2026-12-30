// Don't start a login storm when a saved board contains many terminals.
// A slot is occupied until Codex shows its interactive footer, the SSH child exits, or the timeout expires.
export class ConnectionQueue {
  private waiting: Array<() => void> = []
  private active = 0
  constructor(private readonly max = 2) {}
  private pump = () => {
    while (this.active < this.max && this.waiting.length) this.waiting.shift()!()
  }
  schedule(priority: boolean, open: () => void) {
    let started = false,
      done = false
    let timer: ReturnType<typeof setTimeout>
    const release = () => {
      if (done) return
      done = true
      if (started) {
        clearTimeout(timer)
        this.active--
      } else this.waiting = this.waiting.filter((f) => f !== run)
      queueMicrotask(this.pump)
    }
    const run = () => {
      this.active++
      started = true
      timer = setTimeout(release, 18000)
      open()
    }
    if (priority) this.waiting.unshift(run)
    else this.waiting.push(run)
    queueMicrotask(this.pump)
    return release
  }
}
export const queue = new ConnectionQueue()
