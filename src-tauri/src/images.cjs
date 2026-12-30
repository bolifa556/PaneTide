// Per-session image references only. The client can never request a path, a URL
// or a different thread. Reopening history rebuilds the references from Codex.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const limit = 32 * 1024 * 1024
const chunk = 48 * 1024
function mime(b) {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg'
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'image/gif'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp'
  throw Error()
}
// Only the current chunk and one response are live. Do not duplicate an
// entire screenshot in the helper, even if stdout stalls on a slow link.
async function* fromFile(filename) {
  const file = await fs.promises.open(
    filename,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const info = await file.stat()
    const size = info.size
    if (!info.isFile() || size < 8 || size > limit) throw Error()
    const data = Buffer.allocUnsafe(Math.min(chunk, size))
    let type
    for (let offset = 0; offset < size; offset += chunk) {
      const end = Math.min(chunk, size - offset)
      let n = 0
      while (n < end) {
        const { bytesRead } = await file.read(data, n, end - n, offset + n)
        if (!bytesRead) throw Error()
        n += bytesRead
      }
      type ??= mime(data)
      yield { mime: type, data: data.toString('base64', 0, end), done: offset + end === size }
    }
  } finally {
    await file.close()
  }
}
function decoded(response) {
  const value = response?.result || response?.url
  if (typeof value !== 'string' || value.length > limit * 1.34) throw Error()
  const prefix = /^data:image\/(png|jpeg|gif|webp);base64,/i.exec(value)
  if (response.url && !prefix) throw Error()
  const start = prefix?.[0].length ?? 0
  const length = value.length - start
  const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  if (Math.floor((length * 3) / 4) - pad > limit) throw Error()
  const type = mime(Buffer.from(value.slice(start, start + 16), 'base64'))
  return { value, start, type }
}
module.exports = function imageStore(call, cwd, emit) {
  const sources = new Map()
  // The same file can be announced at item/started, item/completed and on
  // a timeline refresh. Reuse its reference within this thread and turn.
  const recent = new Map()
  // The protocol already has backpressure on stdout. Queue only opaque IDs,
  // never the bytes, and let interactive reads pass pending thumbnails.
  const foreground = new Map(),
    background = new Map()
  let active
  function known(item, threadId, turnId) {
    const refs = []
    const add = (raw, index, ref, native) => {
      const file =
        typeof raw === 'string' && raw.length && raw.length < 4096 && !raw.includes('\0')
          ? path.resolve(cwd || '/', raw)
          : null
      const origin = {
        threadId,
        itemId: item.id,
        turnId,
        index: ref?.index ?? index,
        sourceKey: ref?.sourceKey ?? null,
      }
      if (ref && (ref.itemId !== item.id || ref.turnId !== turnId)) return
      const slot =
        item.id && JSON.stringify([threadId, turnId, item.type, item.id, index, origin.sourceKey])
      const previous = slot && recent.get(slot)
      const id = previous && sources.get(previous)?.file === file ? previous : randomUUID()
      if (slot) {
        recent.set(slot, id)
        if (recent.size > 128) recent.delete(recent.keys().next().value)
      }
      sources.set(id, { file, origin: native ? origin : undefined, threadId, turnId })
      refs.push({
        id,
        name: file ? path.basename(file).slice(-180) : '图像 ' + (refs.length + 1),
        width: ref?.width,
        height: ref?.height,
      })
    }
    if (item.type === 'imageView' && item.path) add(item.path, 0, null, false)
    if (
      item.type === 'imageGeneration' &&
      (item.imageRef || item.savedPath || item.fileId || item.result)
    )
      add(item.savedPath, 0, item.imageRef, true)
    if (item.type === 'userMessage')
      item.content?.forEach((c, i) => {
        if (c.type === 'localImage' || c.type === 'image')
          add(c.type === 'localImage' ? c.path : null, i, c.imageRef, true)
      })
    return refs.length ? refs : undefined
  }
  async function* blocks(source) {
    if (source.file) {
      let started = false
      try {
        for await (const block of fromFile(source.file)) {
          started = true
          yield block
        }
        return
      } catch (e) {
        // If a partial file disappeared, never append a second image to it.
        if (started || !source.origin) throw e
      }
    }
    if (!source.origin) throw Error()
    const response = await call('thread/images/read', source.origin)
    const { value, start, type } = decoded(response)
    // The official response is already encoded. Slice at a base64 boundary.
    const stride = (chunk / 3) * 4
    for (let i = start; i < value.length; i += stride)
      yield { mime: type, data: value.slice(i, i + stride), done: i + stride >= value.length }
  }
  async function pump() {
    if (active) return
    while (foreground.size || background.size) {
      const queue = foreground.size ? foreground : background
      const [request, id] = queue.entries().next().value
      queue.delete(request)
      active = { request, cancelled: false }
      try {
        let chunks = 0
        for await (const block of blocks(sources.get(id))) {
          if (active.cancelled) break
          emit('image', { request, ...block })
          if (process.stdout.writableNeedDrain) await once(process.stdout, 'drain')
          else if (++chunks % 8 === 0) await new Promise((resolve) => setImmediate(resolve))
        }
      } catch {
        if (!active.cancelled) emit('image', { request, failed: true })
      } finally {
        active = undefined
      }
    }
  }
  function send({ id, request, cancel, priority }) {
    if (typeof request !== 'string' || request.length > 64) return
    if (cancel) {
      foreground.delete(request)
      background.delete(request)
      if (active?.request === request) active.cancelled = true
      return
    }
    if (!sources.has(id)) return emit('image', { request, failed: true })
    if (priority) foreground.set(request, id)
    else background.set(request, id)
    void pump()
  }
  function retain(thread, keep) {
    for (const [id, source] of sources) {
      if (source.threadId === thread && !keep.has(source.turnId)) sources.delete(id)
    }
    for (const [slot, id] of recent) if (!sources.has(id)) recent.delete(slot)
  }
  return { known, send, retain }
}

// Validate the same formats and per-file size as previews before reverting.
module.exports.inline = function inline(response) {
  const { value, start, type } = decoded(response)
  return start ? value : 'data:' + type + ';base64,' + value
}
module.exports.validate = async function validate(filename) {
  // Reading one bounded chunk checks the actual header, not the file extension.
  for await (const block of fromFile(filename)) return !!block.mime
  return false
}

// A provider across a filesystem boundary cannot dereference an SSH upload.
// Send one fragmented JSON-RPC text frame, with backpressure at 48 KiB. Never
// materialize a second encoded attachment batch or store files in the provider.
module.exports.writer = function writer(ws, chat) {
  const dir = chat && path.resolve(require('node:os').homedir(), '.panetide/tmp/uploads', chat)
  if (!dir)
    return (msg) => {
      ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg))
      return Promise.resolve()
    }
  const part = (text, fin = false) =>
    new Promise((ok, fail) =>
      ws.send(text, { binary: false, fin }, (error) => (error ? fail(error) : ok())),
    )
  const check = async (filename) => {
    if (
      !filename ||
      !path.isAbsolute(filename) ||
      path.dirname(path.dirname(filename)) !== dir ||
      !/^(?:pt-[a-f0-9]{24}-[a-f0-9]{16}|[a-f0-9]{32})$/.test(path.basename(path.dirname(filename))) ||
      (await fs.promises.realpath(filename)) !== filename
    )
      throw Error('invalid chat upload')
    const stat = await fs.promises.lstat(filename)
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      stat.nlink !== 1 ||
      stat.size < 8 ||
      stat.size > limit
    )
      throw Error('invalid image')
  }
  async function transmit(msg) {
    if (typeof msg === 'string') return part(msg, true)
    const values = msg.params?.input
    if (
      !['turn/start', 'turn/steer'].includes(msg.method) ||
      !Array.isArray(values) ||
      !values.some((v) => v.type === 'localImage')
    ) {
      return part(JSON.stringify(msg), true)
    }
    for (const item of values) if (item.type === 'localImage') await check(item.path)
    const params = { ...msg.params }
    delete params.input
    try {
      const start = JSON.stringify({ ...msg, params }).slice(0, -2)
      await part(start + (Object.keys(params).length ? ',' : '') + '"input":[')
      for (const [i, item] of values.entries()) {
        if (i) await part(',')
        if (item.type !== 'localImage') {
          await part(JSON.stringify(item))
          continue
        }
        let prefix = false
        for await (const block of fromFile(item.path)) {
          if (!prefix) {
            await part('{"type":"image","url":"data:' + block.mime + ';base64,')
            prefix = true
          }
          await part(block.data)
        }
        if (!prefix) throw Error('empty upload')
        await part('"}')
      }
      await part(']}}', true)
    } catch (e) {
      // A partially sent message cannot be followed by another request.
      ws.terminate()
      throw e
    }
  }
  let tail = Promise.resolve()
  return (msg) => {
    const task = tail.then(() => transmit(msg))
    tail = task.catch(() => {})
    return task
  }
}
