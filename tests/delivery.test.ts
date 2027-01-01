import { expect, test } from 'vitest'
import { Delivery } from '../src/chat/delivery'
const ready = { ready: true, busy: false, blocked: false, steer: false }
const working = { ...ready, busy: true, steer: true, turn: 'A' }
function queue() {
  return new Delivery(() => {})
}
test('ordered submissions pause on stop without discarding later drafts', () => {
  const d = queue()
  d.add('one', [])
  d.add('two', [])
  d.move(d.rows[1].id, 0)
  const first = d.take(ready)!
  expect(first.text).toBe('two')
  expect(d.take(ready)).toBeUndefined()
  d.accepted('late')
  expect(d.pending).toBe(first)
  d.accepted(first.id, true)
  expect(d.take(ready)).toBeUndefined()
  d.started()
  expect(d.take(working)).toBeUndefined()
  d.finish(false)
  expect(d.take(ready)).toBeUndefined()
  d.resume(d.rows[0].id)
  expect(d.take(ready)?.text).toBe('one')
})
test('steer only to the requested turn and do not consume a queued message', () => {
  const d = queue()
  d.add('next', [])
  d.add('more', [], 'A')
  expect(d.take({ ...working, blocked: true })).toBeUndefined()
  const m = d.take(working)!
  expect(m.text).toBe('more')
  d.accepted(m.id)
  d.add('late', [], 'A')
  expect(d.take({ ...working, turn: 'B' })).toBeUndefined()
  expect(d.rows[0].state).toBe('paused')
})
test('restarts, missing receipts and delayed replies never trigger duplicate dispatch', () => {
  const d = queue()
  d.add('one', [])
  const m = d.take(ready)!
  const other = queue()
  other.restore(d.rows)
  expect(other.take(ready)).toBeUndefined()
  expect(other.rows[0].state).toBe('uncertain')
  const old = m.id
  d.detach()
  expect(d.take(ready)).toBeUndefined()
  d.resume(old)
  const next = d.take(ready)!
  expect(next.id).not.toBe(old)
  expect(d.accepted(old)).toBe(false)
  expect(d.pending).toBe(next)
})
test('busy agent without steer releases queued entries one at a time after completion', () => {
  const d = queue()
  d.add('one', [])
  d.add('two', [])
  expect(d.take({ ...working, steer: false })).toBeUndefined()
  d.finish(true)
  const first = d.take(ready)!
  expect(d.take(ready)).toBeUndefined()
  d.accepted(first.id)
  expect(d.take(ready)?.text).toBe('two')
})

test('each letter under revision waits for its own decision, also after a restart', () => {
  const d = queue()
  d.add('first', [])
  d.add('second', [])
  const [one, two] = d.rows
  d.edit(one.id, '')
  d.edit(two.id, 'revised second')
  d.finish(true)
  expect(d.take(ready)).toBeUndefined()
  const other = queue()
  other.restore(JSON.parse(JSON.stringify(d.rows)))
  other.resume(one.id)
  expect(other.take(ready)).toBeUndefined()
  expect(other.rows[0].revision).toBe('')
  other.edit(one.id)
  expect(other.take(ready)).toBeUndefined()
  d.update(one.id, 'revised first')
  expect(d.take(ready)?.text).toBe('revised first')
  d.accepted(one.id)
  expect(d.take(ready)).toBeUndefined()
  d.edit(two.id)
  expect(d.take(ready)?.text).toBe('second')
})
test('recovered exact receipts dismiss only their original uncertain attempts', () => {
  const d = queue()
  d.add('same text', [])
  d.add('same text', [])
  const id = d.take(ready)!.id
  d.detach()
  d.reconcile(undefined)
  d.reconcile('different')
  expect(d.rows).toHaveLength(2)
  d.reconcile(id)
  expect(d.rows).toHaveLength(1)
  expect(d.take(ready)).toBeUndefined()
  d.resume(d.rows[0].id)
  const next = d.take(ready)!
  d.detach()
  d.edit(next.id, 'keep revision')
  d.accepted(next.id)
  expect(d.rows[0].revision).toBe('keep revision')
  expect(d.rows[0].state).toBe('paused')
})
test('send now targets only the selected queue row and the same active turn', () => {
  const d = queue()
  d.add('later', [])
  const row = d.add('now', [])!
  d.prioritize(row.id, 'A')
  expect(d.take({ ...working, blocked: true })).toBeUndefined()
  expect(d.take(working)?.text).toBe('now')
  d.accepted(row.id)
  expect(d.rows[0].text).toBe('later')
  d.prioritize(d.rows[0].id, 'A')
  expect(d.take({ ...working, turn: 'B' })).toBeUndefined()
  expect(d.rows[0].state).toBe('paused')
})

test('a steering ACP keeps all unconfirmed letters through disconnect without resubmission', () => {
  const d = queue()
  const first = d.add('original', [])!
  d.take(ready)
  d.submitted(first.id)
  const extra = d.add('second', [], 'A')!
  expect(d.take(working)).toBe(extra)
  d.submitted(extra.id)
  const last = d.add('third', [], 'A')!
  expect(d.take(working)).toBe(last)
  d.accepted(extra.id)
  expect(d.pending).toBe(last)
  d.detach()
  expect(d.rows.map((row) => row.state)).toEqual(['uncertain', 'uncertain'])
  expect(d.take(ready)).toBeUndefined()
})
test('renaming an inline reference or removing its shorter twin revokes the old binding', () => {
  const d = queue()
  const refs = [
    { kind: 'chat' as const, name: 'one', token: '@项目', label: '项目' },
    { kind: 'chat' as const, name: 'two', token: '@项目（2）', label: '项目' },
  ]
  const row = d.add('@项目 @项目（2）', [], undefined, undefined, undefined, refs)!
  d.update(row.id, '@项目集 @项目（2）')
  expect(row.refs).toEqual([refs[1]])
})
