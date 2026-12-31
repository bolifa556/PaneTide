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
  expect(value).not.toMatch(/hidden-output|never-keep-image|editable|t-1|pwd/)
  expect(readPreview(value, identity + 'x')).toBeUndefined()
  const recovered = readPreview(value, identity)!
  expect(recovered.size).toBe(4)
  expect(value).toContain('still working')
  expect(recovered.prompts()).toEqual(['检查本地工作区'])
  expect(
    previewText(new TurnLog([{ ...rows[0], text: 'token: abc', kind: 'commandExecution' }]), identity),
  ).toBe('')
  for (const text of ['api_key: private', '<panetide-context>', 'A'.repeat(100000)])
    expect(previewText(new TurnLog([{ ...rows[0], text }]), identity)).toBe('')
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
