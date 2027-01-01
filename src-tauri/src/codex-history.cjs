// The app-server returns a contextCompaction marker, not its replacement
// history. Join only markers from the bound thread, never user-supplied paths.
// Do not export system/developer messages, retained audit records or reasoning.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { createInterface } = require('node:readline')
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i

function portable(row) {
  const summary = row.message?.trim()
  if (!summary || !Array.isArray(row.replacement_history)) return
  const keep = []
  let position
  for (const el of row.replacement_history) {
    if (el.type !== 'message' || !['user', 'assistant'].includes(el.role)) continue
    const text = (el.content || [])
      .filter((c) => ['input_text', 'output_text'].includes(c.type))
      .map((c) => c.text)
      .join('\n')
      .trim()
    if (!text) continue
    if (text.includes(summary)) {
      position = keep.length
      continue
    }
    // Resolve these against already visible turns on the client. Unknown
    // references (including injected instructions) do not yield new text.
    keep.push(createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex'))
  }
  if (position == null || /<panetide-context>|<system[-_ ]|<developer[-_ ]/i.test(summary)) return
  const result = { output: summary, checkpoint: { kind: 'codex', keep, position, complete: true } }
  if (Buffer.byteLength(JSON.stringify(result)) < 800000) return result
}

function checkpointReader(
  id,
  getThread,
  home = process.env.CODEX_HOME || path.join(require('node:os').homedir(), '.codex'),
) {
  const cache = new Map()
  // Paginated Codex histories have rollover segments. Follow exactly the
  // recorded predecessor and its exclusive byte/ordinal cutoff. Never follow
  // a different logical thread through a fork's history_base.
  async function previous(base, here) {
    if (!uuid.test(base?.thread_id) || !Number.isSafeInteger(base.end_ordinal_exclusive)) return
    const suffix = (base.thread_id === id ? '-' + id : '-' + id + '_' + base.thread_id) + '.jsonl'
    const dirs = new Set([path.dirname(here)])
    const stamp = parseInt(base.thread_id.replaceAll('-', '').slice(0, 12), 16)
    for (const offset of [-1, 0, 1]) {
      const d = new Date(stamp + offset * 86400000)
      dirs.add(path.join(home, 'sessions', ...d.toISOString().slice(0, 10).split('-')))
    }
    for (const dir of dirs) {
      const names = await fs.promises.readdir(dir).catch(() => [])
      const name = names.find((n) => n.startsWith('rollout-') && n.endsWith(suffix))
      if (name) return path.join(dir, name)
    }
  }
  async function scan(file, base) {
    const root = path.resolve(home)
    const rel = path.relative(root, file).split(path.sep)
    if (
      !['sessions', 'archived_sessions'].includes(rel[0]) ||
      !path.basename(file).includes('-' + id) ||
      !file.endsWith('.jsonl')
    )
      return
    if ((await fs.promises.realpath(file)) !== path.join(await fs.promises.realpath(root), ...rel))
      return
    const stat = await fs.promises.lstat(file)
    if (!stat.isFile()) return
    const end = base?.end_byte_offset ?? stat.size
    if (!Number.isSafeInteger(end) || end <= 0 || end > stat.size) return
    const key = file + ':' + end + ':' + stat.ino + ':' + stat.mtimeMs
    if (cache.has(key)) return cache.get(key)
    const stream = fs.createReadStream(file, { end: end - 1 })
    const rows = new Map()
    let header, turn
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        const prefix = line.slice(0, 140)
        if (header && !/"type"\s*:\s*"(?:compacted|event_msg|turn_context)"/.test(prefix)) continue
        if (
          header &&
          prefix.includes('"event_msg"') &&
          !/task_started|turn_started|thread_rolled_back/.test(line.slice(0, 260))
        )
          continue
        const row = JSON.parse(line)
        const p = row.payload
        if (!header) {
          if (row.type !== 'session_meta' || p.id !== id) return
          header = p
        }
        if (base && row.ordinal >= base.end_ordinal_exclusive) break
        if (
          row.type === 'turn_context' ||
          (row.type === 'event_msg' && ['task_started', 'turn_started'].includes(p.type))
        )
          turn = p.turn_id
        if (row.type !== 'compacted' || !turn) continue
        const list = rows.get(turn) || []
        list.push(portable(p))
        rows.set(turn, list)
      }
    } finally {
      stream.destroy()
    }
    for (const k of cache.keys()) if (k.startsWith(file + ':')) cache.delete(k)
    const data = { rows, base: header?.history_base }
    cache.set(key, data)
    return data
  }
  return async function attach(turns) {
    const requested = new Map()
    for (const turn of turns) {
      const markers = turn.items.filter((i) => i.type === 'contextCompaction')
      if (markers.length) requested.set(turn.id, markers)
    }
    if (!requested.size || !uuid.test(id)) return
    try {
      const thread = await getThread()
      if (thread?.id !== id || !thread.path || !path.isAbsolute(thread.path)) return
      let file = thread.path,
        base
      const seen = new Set()
      const found = new Map()
      while (file && !seen.has(file) && requested.size) {
        seen.add(file)
        const data = await scan(file, base)
        if (!data) break
        for (const [key, markers] of requested) {
          const rows = [...(data.rows.get(key) || []), ...(found.get(key) || [])]
          found.set(key, rows)
          // Never attach a later summary to an earlier fork/rollback marker.
          if (rows.length === markers.length) {
            for (let i = 0; i < markers.length; i++) if (rows[i]) markers[i].portable = rows[i]
            requested.delete(key)
          }
        }
        base = data.base
        file = requested.size && base && (await previous(base, file))
      }
    } catch {
      // Remote app-servers and older formats may expose markers only.
    }
  }
}
module.exports = { checkpointReader, portable }
