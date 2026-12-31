import { expect, it } from 'vitest'
import { wire, changeSlot } from '../src/api'
import { redundantRoutes, raw, slotOf, local } from '../src/routes'
it('rejects cross-server identifiers before serializing profile edits', () => {
  const id = local('west', 'a')
  expect(slotOf(id)).toBe('west')
  expect(raw(id)).toBe('a')
  expect(changeSlot({ type: 'removeProject', id })).toBe('west')
  expect(wire({ type: 'move', id, project: 'west_p' })).toEqual({ type: 'move', id: 'a', project: 'p' })
  expect(() => wire({ type: 'move', id, project: 'p' })).toThrow()
  expect(() => wire({ type: 'move', id: 'a', project: 'west_p' })).toThrow()
  const chat = {
    id,
    name: 'New',
    projectId: 'west_p',
    created: 1,
    updated: 1,
    cwd: '/home',
    agent: 'codex' as const,
  }
  expect(() => wire({ type: 'split', chat, source: 'east_a' })).toThrow()
  expect(wire({ type: 'split', chat, source: 'west_a' })).toMatchObject({
    chat: { id: 'a', projectId: 'p' },
    source: 'a',
  })
  expect(chat.id).toBe(id)
})

it('unifies direct and relayed server chats without collapsing unrelated native histories', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
  const local = {
    slot: '',
    scope: JSON.stringify(['dev', id, 'host', 22, 'user']),
    online: true,
    ids: ['chat'],
  }
  const relay = {
    slot: 'b',
    scope: JSON.stringify(['device', 'ssh:' + id]),
    online: true,
    ids: ['b_chat', 'b_other'],
  }
  const other = { slot: 'c', scope: JSON.stringify(['device', id]), online: true, ids: ['c_chat'] }
  expect([...redundantRoutes([relay, local, other])]).toEqual(['b_chat'])
  const current = {
    ...local,
    scope: JSON.stringify(['dev', 'ssh', 'host', 22, 'user']),
    instances: new Map([['chat', id]]),
  }
  expect([...redundantRoutes([relay, current])]).toEqual(['b_chat'])
  expect([...redundantRoutes([relay, { ...current, online: false }])]).toEqual(['chat'])
  const alternate = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
  const secondary = { ...local, instances: new Map([['chat', alternate]]) }
  expect([...redundantRoutes([relay, secondary])]).toEqual([])
  expect([
    ...redundantRoutes([{ ...relay, scope: JSON.stringify(['device', 'ssh:' + alternate]) }, secondary]),
  ]).toEqual(['b_chat'])
  expect([...redundantRoutes([{ ...local, online: false }, relay, other])]).toEqual(['chat'])
  expect([...redundantRoutes([local, { ...relay, scope: 'broken' }, other])]).toEqual([])
})
