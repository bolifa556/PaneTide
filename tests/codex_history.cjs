// Isolated native pages, including a rollover with a discarded suffix.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { checkpointReader } = require('../src-tauri/src/codex-history.cjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-rollout-'))
const root = path.join(dir, 'sessions')
fs.mkdirSync(root)
const id = randomUUID()
const file = path.join(root, 'rollout-2026-01-01-' + id + '.jsonl')
const tail = path.join(root, 'rollout-2026-01-01-' + id + '_' + randomUUID() + '.jsonl')
const row = (type, payload) => JSON.stringify({ type, payload }) + '\n'
const start = (turn) => row('event_msg', { type: 'task_started', turn_id: turn })
const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] })
const marker = (text) =>
  row('compacted', {
    message: text,
    retained_context: { user_messages: ['host evidence'] },
    replacement_history: [
      message('developer', 'private policy'),
      message('user', 'past request'),
      message('user', text),
    ],
  })
const turn = (id) => ({ id, items: [{ type: 'contextCompaction' }] })
async function test() {
  const head = row('session_meta', { id }) + start('A') + marker('summary A')
  fs.writeFileSync(file, head + start('archived') + marker('future'))
  fs.writeFileSync(
    tail,
    row('session_meta', {
      id,
      history_base: {
        thread_id: id,
        end_byte_offset: Buffer.byteLength(head),
        end_ordinal_exclusive: 3,
      },
    }) +
      start('B') +
      marker('summary B') +
      marker('second'),
  )
  const read = checkpointReader(id, () => ({ id, path: tail }), dir)
  const list = [turn('A'), turn('B'), turn('archived')]
  list[1].items.push({ type: 'contextCompaction' })
  await read(list)
  assert.equal(list[0].items[0].portable.output, 'summary A')
  assert.equal(list[0].items[0].portable.checkpoint.keep.length, 1)
  assert.equal(list[1].items[1].portable.output, 'second')
  assert.equal(list[2].items[0].portable, undefined)
  assert.doesNotMatch(JSON.stringify(list), /private policy|host evidence|past request|future/)
  const mismatch = turn('B')
  await read([mismatch])
  assert.equal(mismatch.items[0].portable, undefined)
  const different = turn('A')
  await checkpointReader(randomUUID(), () => ({ id, path: file }), dir)([different])
  assert.equal(different.items[0].portable, undefined)
  console.log('PASS Codex rollover, branch cutoff, multiple compactions, private item exclusion')
}
test().finally(() => fs.rmSync(dir, { recursive: true, force: true }))
