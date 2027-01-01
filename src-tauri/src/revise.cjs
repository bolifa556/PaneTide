// Edit only the first user input of an existing native turn. The renderer
// supplies IDs, text and new uploads, never a second thread or an image URL.
const fs = require('node:fs/promises')
const images = require('./images.cjs')

async function checkFile(path, image) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return false
  if (image) return images.validate(path).catch(() => false)
  return !!(await fs.lstat(path).catch(() => null))?.isFile()
}
function shortTitle(text) {
  const line = text
    .trim()
    .split(/[\r\n]/, 1)[0]
    .replace(/\s+/g, ' ')
  return Array.from(line.slice(0, 160)).slice(0, 60).join('')
}
async function revise(call, threadId, message, idle) {
  const { beforeTurnId, itemId, expectedHead, text } = message
  if (
    !itemId ||
    !beforeTurnId ||
    !expectedHead ||
    typeof text !== 'string' ||
    (expectedHead !== beforeTurnId && !message.confirmed)
  )
    throw Error('changed')
  const items = await call('thread/items/list', {
    threadId,
    turnId: beforeTurnId,
    sortDirection: 'asc',
    limit: 8,
  })
  const original = items.data.find(
    (row) => row.turnId === beforeTurnId && row.item?.type === 'userMessage',
  )?.item
  if (
    !original ||
    original.id !== itemId ||
    (original.moderation?.display && original.moderation.display.mode !== 'show')
  )
    throw Error('changed')
  const input = []
  const kept = new Set(text.split('\n'))
  for (const [index, part] of original.content.entries()) {
    if (part.type === 'text') {
      // Text uploads are native references, not documents stored by PaneTide.
      for (const path of part.text.split('\n')) {
        if (
          !path.startsWith('/') ||
          (!path.includes('/.panetide/tmp/uploads/') && !/\/attachments\/[a-f0-9]{32}\//.test(path)) ||
          !kept.has(path)
        )
          continue
        if (!(await checkFile(path, false))) throw Error('attachment')
      }
      continue
    }
    if (part.type === 'skill') continue // resolved from live registry by caller
    if (!['image', 'localImage'].includes(part.type)) throw Error('unsupported')
    if (message.dropImages) continue
    if (part.type === 'localImage' && (await checkFile(part.path, true))) {
      input.push({ type: 'localImage', path: part.path })
      continue
    }
    try {
      const ref = part.imageRef
      const data = part.url
        ? { url: part.url }
        : await call('thread/images/read', {
            threadId,
            turnId: beforeTurnId,
            itemId,
            index: ref?.index ?? index,
            sourceKey: ref?.sourceKey ?? null,
          })
      input.push({
        type: 'image',
        url: images.inline(data),
        ...(part.detail ? { detail: part.detail } : {}),
      })
    } catch {
      throw Error('attachment')
    }
  }
  const lines = text.trim() ? [text] : []
  for (const f of message.files || []) {
    if (!(await checkFile(f.path, f.image))) throw Error('attachment')
    if (f.image) input.push({ type: 'localImage', path: f.path })
    else lines.push(f.path)
  }
  if (!lines.length && !input.length) throw Error('changed')
  if (lines.length) input.push({ type: 'text', text: lines.join('\n'), text_elements: [] })
  // Check the writer's current head *after* attachment reads. No history
  // mutation on concurrent advance, active work or an unconfirmed boundary.
  const { data } = await call('thread/turns/list', {
    threadId,
    limit: 1,
    sortDirection: 'desc',
    itemsView: 'full',
    deferImages: true,
  })
  if (!idle() || data[0]?.id !== expectedHead || data[0].status === 'inProgress') throw Error('changed')
  // Steering adds a second user input to the *same* turn. Reverting it
  // discards that input too, even if there are no newer turns.
  if (!message.confirmed && data[0].items?.some((e) => e.type === 'userMessage' && e.id !== itemId))
    throw Error('changed')
  const response = await call('thread/revert', { threadId, beforeTurnId }).catch((err) => {
    if (err.code === -32601) throw err
    throw Error('unconfirmed')
  })
  if (response?.thread?.id !== threadId) throw Error('unconfirmed')
  const previous = shortTitle(
    original.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n'),
  )
  return { input, previous }
}
module.exports = revise
module.exports.shortTitle = shortTitle
