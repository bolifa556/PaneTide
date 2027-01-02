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
  return { output: summary, checkpoint: { kind: 'codex', keep, position, complete: true } }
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
// Only attached descendants belong to a thread. Ordinary forks remain
// independent even if they started from the same turn.
async function* attachments(call, parent) {
  for (const archived of [false, true]) {
    let cursor
    do {
      const page = await call('thread/list', {
        attachedToThreadId: parent,
        archived,
        limit: 100,
        cursor,
      })
      for (const row of page.data) {
        if (!row.id || row.attachedToThreadId !== parent) throw Error('invalid attachment')
        yield { row, archived }
      }
      if (cursor && cursor === page.nextCursor) throw Error('stalled attachment cursor')
      cursor = page.nextCursor
    } while (cursor)
  }
}
// A page opens with the same lightweight turn list as Desktop. Only the
// daemon knows which successful command and plain-text MCP results can be
// deferred. Keep full inline replies for legacy history and background sync.
function turnReader(call, threadId) {
  let supported = true
  return async (cursor, paginated = false) => {
    const list = (itemsView) =>
      call('thread/turns/list', {
        threadId,
        limit: 20,
        cursor,
        sortDirection: 'desc',
        itemsView,
        deferImages: true,
      })
    if (!supported || !paginated) return list('full')
    try {
      const turns = await list('notLoaded')
      const read = async (turn) => {
        if (turn.itemsView === 'full') return
        const items = [],
          seen = new Set()
        let cursor
        do {
          const page = await call('thread/items/list', {
            threadId,
            turnId: turn.id,
            cursor,
            limit: 100,
            sortDirection: 'asc',
            deferImages: true,
            deferOutput: { commandExecution: true, mcpToolCall: true },
          })
          for (const row of page.data) {
            if (row.turnId !== turn.id || !row.item) throw Error('unexpected history item')
            const item = row.item
            if (
              row.outputDeferred &&
              item.status === 'completed' &&
              ((item.type === 'commandExecution' && item.aggregatedOutput == null) ||
                (item.type === 'mcpToolCall' &&
                  !item.error &&
                  item.result?.content?.length === 0 &&
                  item.result.structuredContent == null &&
                  item.result._meta == null))
            )
              item.deferred = true
            items.push(item)
          }
          cursor = page.nextCursor
          if (cursor && seen.has(cursor)) throw Error('stalled history cursor')
          if (cursor) seen.add(cursor)
        } while (cursor)
        turn.items = items
      }
      // Preserve turn order with bounded concurrency, including long turns.
      for (let i = 0; i < turns.data.length; i += 5)
        await Promise.all(turns.data.slice(i, i + 5).map(read))
      return turns
    } catch (error) {
      if (![-32601, -32602].includes(error?.code)) throw error
      supported = false
      return list('full')
    }
  }
}

// The same cursor and visibility semantics are used in the open thread and in
// server-wide search. Never return the daemon's full message objects.
async function* occurrences(call, threadId, searchTerm, signal) {
  const seen = new Set()
  let cursor
  do {
    signal?.throwIfAborted()
    const page = await call(
      'thread/searchOccurrences',
      { threadId, searchTerm, limit: 100, cursor },
      signal,
    )
    signal?.throwIfAborted()
    yield page.data.flatMap((m) =>
      typeof m.itemId === 'string' && typeof m.snippet === 'string'
        ? [{ id: m.itemId, turn: m.turnId, snippet: m.snippet.slice(0, 1024) }]
        : [],
    )
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw Error('stalled occurrence cursor')
    if (cursor) seen.add(cursor)
  } while (cursor)
}

// Confirm the role on the originating turn, in batches of at most 100. A
// moderation change between search and read must not leak the older snippet.
async function* visibleMessages(call, threadId, pages, signal) {
  const seen = new Map()
  for await (const page of pages) {
    const byTurn = new Map()
    for (const match of page) {
      if (!match.id || !match.turn) continue
      const key = JSON.stringify([match.turn, match.id])
      const prior = seen.get(key)
      if (prior) {
        prior.count++
        continue
      }
      const hit = { ...match, snippet: match.snippet.slice(0, 510), count: 1 }
      seen.set(key, hit)
      if (!byTurn.has(hit.turn)) byTurn.set(hit.turn, [])
      byTurn.get(hit.turn).push(hit)
    }
    for (const [turnId, hits] of byTurn) {
      signal.throwIfAborted()
      const { data } = await call(
        'thread/items/read',
        {
          threadId,
          turnId,
          itemIds: hits.map((h) => h.id),
          deferImages: true,
          deferOutput: { commandExecution: true, mcpToolCall: true },
        },
        signal,
      )
      signal.throwIfAborted()
      const items = new Map(
        data.filter((row) => row.turnId === turnId).map((row) => [row.item?.id, row.item]),
      )
      for (const hit of hits) {
        const item = items.get(hit.id)
        if (!item || (item.moderation?.display && item.moderation.display.mode !== 'show')) continue
        if (item.type !== 'agentMessage' && item.type !== 'userMessage') continue
        hit.user = item.type === 'userMessage'
        yield hit
      }
    }
  }
}

// An incremental search hit is provisional. Prefetch at most one authorised
// hit, never its raw thread metadata. Consume in the server's final order and
// stop at one page + one lookahead, even for thousands of matching turns.
async function search(call, request, signal, progress) {
  const { ids, query: searchTerm, offset = 0 } = request
  const allowed = new Map(ids.map(([local, native]) => [native, local]))
  const checked = new Set(),
    cursors = new Set()
  const result = {}
  let cursor,
    count = 0,
    preview
  const open = (id) => visibleMessages(call, id, occurrences(call, id, searchTerm, signal), signal)
  const partial = ({ data }) => {
    if (offset || preview || signal.aborted) return
    const id = data?.find((row) => allowed.has(row.thread?.id))?.thread.id
    if (!id) return
    const rows = open(id)
    const first = rows
      .next()
      .then(({ value }) => {
        if (value && !signal.aborted) progress({ [allowed.get(id)]: [value] })
        return value
      })
      .catch(() => null)
    preview = { id, rows, first }
  }
  do {
    signal.throwIfAborted()
    const page = await call(
      'thread/search/stream',
      { searchTerm, currentAccountOnly: true, limit: 100, cursor, archived: !!request.archived },
      signal,
      partial,
    )
    for (const { thread } of page.data) {
      const id = thread?.id
      if (!allowed.has(id) || checked.has(id)) continue
      checked.add(id)
      const key = allowed.get(id)
      const rows = preview?.id === id ? preview.rows : open(id)
      const hits = []
      const append = (hit) => {
        if (count++ < offset) return
        if (count > offset + 128) return true
        hits.push(hit)
        result[key] = hits
        if (!offset && hits.length === 1 && preview?.id !== id) progress({ [key]: [hit] })
      }
      if (preview?.id === id) {
        const first = await preview.first
        signal.throwIfAborted()
        if (first === null) throw Error('search unavailable')
        if (first && append(first)) return { ...result, more: offset + 128 }
      }
      for await (const hit of rows) {
        signal.throwIfAborted()
        if (append(hit)) return { ...result, more: offset + 128 }
      }
    }
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw Error('stalled search cursor')
    if (cursor) cursors.add(cursor)
  } while (cursor && checked.size < allowed.size)
  return result
}
module.exports = { checkpointReader, portable, attachments, occurrences, search, turnReader }
