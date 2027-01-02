import { restoreDetails, reconcileAcp } from '../src/chat/recent'
import { expect, test } from 'vitest'
import { TurnLog, type Entry } from '../src/chat/turnLog'
import { previewText, readPreview, restoreQuestions } from '../src/chat/recent'
import { Room, type Packet } from '../src/chat/room'
import { sessionExit } from '../src/chat/sessionStatus'

const identity = 'user-a/agent-one'
const rows: Entry[] = [
  { id: 'request', kind: 'userMessage', turnId: 't-1', text: '检查本地工作区', editable: true },
  { id: 'cmd', kind: 'commandExecution', text: 'pwd', output: 'hidden-output' },
  { id: 'transient', kind: 'agentMessage', phase: 'commentary', text: 'still working' },
  {
    id: 'response',
    kind: 'agentMessage',
    text: '工作区已检查完毕',
    images: [{ id: 'never-keep-image' }] as Entry['images'],
  },
]
test('recent transcript previews only carry bounded display text scoped to one account and instance', () => {
  const value = previewText(new TurnLog(rows), identity)
  expect(value).not.toMatch(/hidden-output|never-keep-image|editable|t-1/)
  expect(value).toContain('pwd')
  expect(readPreview(value, identity + 'x')).toBeUndefined()
  const recovered = readPreview(value, identity)!
  expect(recovered.size).toBe(4)
  expect(value).toContain('still working')
  expect(recovered.prompts()).toEqual(['检查本地工作区'])
  expect(
    previewText(new TurnLog([{ ...rows[0], text: 'token: abc', kind: 'commandExecution' }]), identity),
  ).toBe('')
  expect(previewText(new TurnLog([{ ...rows[0], text: 'api_key: sample' }]), identity)).toContain(
    'api_key: sample',
  )
  expect(previewText(new TurnLog([{ ...rows[0], text: 'A'.repeat(100000) }]), identity)).toBe('')
})
test('interaction text survives a replay of the same command only', () => {
  const row = {
    kind: 'commandExecution',
    id: 'shell',
    turnId: 'turn',
    text: 'read',
    status: 'completed',
  }
  const prior = new TurnLog([{ ...row, stdin: 'line1\nline2\n', toolInput: '--flag=demo' }])
  const read = (input: Entry) => restoreDetails(prior, new TurnLog([input])).item('shell')
  expect(read(row)?.stdin).toBe('line1\nline2\n')
  expect(read(row)?.toolInput).toBe('--flag=demo')
  expect(read({ ...row, turnId: 'another' })?.stdin).toBeUndefined()
  expect(read({ ...row, text: 'other' })?.stdin).toBeUndefined()
})
test('a live replay supersedes a preview and ambiguous replies cannot inherit questions', () => {
  const local = readPreview(previewText(new TurnLog(rows), identity), identity)!
  const latest = new TurnLog([rows[3]])
  expect(restoreQuestions(local, latest).prompts()).toEqual(['检查本地工作区'])
  expect(restoreQuestions(local, new TurnLog([{ ...rows[3], text: '不匹配' }])).prompts()).toEqual([])
  expect(
    restoreQuestions(local, new TurnLog([rows[3], { ...rows[3], id: 'repeat' }])).prompts(),
  ).toEqual([])
  expect(restoreQuestions(new TurnLog(rows), latest).prompts()).toEqual(['检查本地工作区'])
  const repeated = new TurnLog([...rows, { ...rows[3], id: 'orphan', turnId: 't-2' }])
  expect(restoreQuestions(repeated, latest).prompts()).toEqual([])
  const room = new Room('', () => {})
  expect(room.showRecent(local)).toBe(true)
  room.receive({ type: 'item', ...rows[0], text: '新记录' } as Packet)
  room.receive({ type: 'loaded' } as Packet)
  expect(room.transcript.prompts()).toEqual(['新记录'])
  expect(room.previewOnly).toBe(false)
  expect(room.showRecent(local)).toBe(false)
  const resume = new Room('', () => {})
  resume.showRecent(local)
  resume.receive({ type: 'loaded', resumeOnly: true } as Packet)
  expect(resume.transcript.size).toBe(4)
  expect(resume.notice).toBe('')
  const late = new Room('', () => {})
  late.receive({ type: 'loaded', resumeOnly: true } as Packet)
  expect(late.showRecent(local)).toBe(true)
  expect(late.notice).toBe('')
})
test('session diagnostics only expose known stages and numeric protocol codes', () => {
  expect(sessionExit(81, 'Qoder', 'session/load', -32000).issue).toMatchObject({
    stage: '读取原对话',
    rpcCode: -32000,
  })
  expect(sessionExit(84, 'Agent', 'private payload').issue.stage).toBe('启动 Agent')
  expect(sessionExit(76, 'Antigravity').setup).toBe(true)
  expect(sessionExit(86, 'Antigravity').message).not.toMatch(/登录|管理员/)
})

test('keeps references and offline pictures on replay without matching ambiguous questions', () => {
  const q = {
    id: 'q',
    kind: 'userMessage',
    text: '检查一下',
    refs: [{ kind: 'folder' as const, name: '/dir', label: 'dir' }],
    attachments: [{ key: 'upload:1', name: 'a.png', type: 'image/png' }],
    images: [{ id: 'upload:1', name: 'a.png' }],
  }
  const local = new TurnLog([q])
  const replay = restoreDetails(local, new TurnLog([{ kind: q.kind, id: q.id, text: q.text + ' /dir' }]))
  expect(replay.latest()?.attachments).toEqual(q.attachments)
  expect(replay.latest()?.text).toBe(q.text)
  const ambiguous = restoreDetails(
    local,
    new TurnLog(['x', 'y'].map((id) => ({ kind: q.kind, id, text: q.text }))),
  )
  expect(ambiguous.latest()?.refs).toBeUndefined()
})

test('an ACP reply-only first message preserves the journal across duplicate replies and appends new exchanges once', () => {
  const make = (n: number, stored = false): Entry[] => {
    const turnId = stored ? 'turn-' + n : undefined
    const id = (stored ? 'disk' : 'api') + n
    return [
      { id: id + 'q', kind: 'userMessage', turnId, text: '提问 ' + n },
      ...(stored
        ? [{ id: id + 'tool', kind: 'commandExecution', turnId, text: 'cmd ' + n, output: 'out' }]
        : []),
      { id: id + 'a', kind: 'agentMessage', turnId, text: '收到' },
      ...(stored ? [{ id: id + 'end', kind: 'turnEnd', turnId, text: '', status: 'completed' }] : []),
    ]
  }
  const saved = new TurnLog([1, 2].flatMap((n) => make(n, true)))
  const replay = new TurnLog([...make(1).slice(1), ...make(2), ...make(3)])
  const result = reconcileAcp(saved, replay)
  expect(result.prompts()).toEqual(['提问 3', '提问 2', '提问 1'])
  expect(result.blocks.map((b) => b.id)).toEqual(['turn-1', 'turn-2', 'api3q'])
  expect(result.blocks[0].items[1].output).toBe('out')
  expect(reconcileAcp(result, replay)).toBe(result)
  expect(reconcileAcp(saved, new TurnLog(make(2)))).toBe(saved)
  const tail = new TurnLog(make(2, true))
  expect(reconcileAcp(tail, replay, true).prompts()).toEqual(['提问 3', '提问 2'])
  expect(reconcileAcp(saved, new TurnLog([]))).toBe(saved)
})
test('a final ACP reply only completes a matching interrupted local stream', () => {
  const partial = new TurnLog([
    { id: 'q', kind: 'userMessage', text: '哪个？', turnId: 't' },
    { id: 'a', kind: 'agentMessage', text: '是', turnId: 't' },
  ])
  const replay = new TurnLog([
    { id: 'x', kind: 'userMessage', text: '哪个？' },
    { id: 'y', kind: 'agentMessage', text: '是这个。' },
  ])
  expect(reconcileAcp(partial, replay).latest()?.text).toBe('是这个。')
  expect(reconcileAcp(partial, replay).blocks.map((b) => b.id)).toEqual(['t'])
})

import { retainedRefs } from '../src/chat/mentions'
test('deleting one of two identically titled mentions removes just that reference', () => {
  const refs = [
    { kind: 'chat' as const, label: '项目', token: '@项目', name: 'a' },
    { kind: 'chat' as const, label: '项目', token: '@项目（2）', name: 'b' },
  ]
  expect(retainedRefs(refs, '看看@项目（2） 的状态')).toEqual([refs[1]])
  expect(retainedRefs(refs, '@项目 @项目（2） ')).toEqual(refs)
  expect(retainedRefs(refs, '@项目 提交')).toEqual([refs[0]])
})

test('native replay retains a final patch and reroute only for the matching completed turn', () => {
  const main = [
    { id: 'q', turnId: 't', kind: 'userMessage', text: 'check' },
    { id: 'a', turnId: 't', kind: 'agentMessage', text: 'done' },
    { id: 'end:t', turnId: 't', kind: 'turnEnd', status: 'completed', text: '' },
  ]
  const previous = new TurnLog([
    ...main,
    { id: 'diff:t', turnId: 't', kind: 'turnDiff', changes: [], text: '' },
    { id: 'model:t', turnId: 't', kind: 'modelRerouted', text: 'fallback' },
  ])
  const restored = restoreDetails(previous, new TurnLog(main))
  expect(restored.size).toBe(5)
  expect(restoreDetails(previous, restored).size).toBe(5)
  expect(
    restoreDetails(previous, new TurnLog([main[0], { ...main[1], text: 'other' }, main[2]])).size,
  ).toBe(3)
})
