import { expect, test, vi } from 'vitest'
import { isLocalSource, targetOf } from '../src/chat/links'
import { AgentInfo } from '../src/agentInfo'
import { sections } from '../src/chat/markdown'
import { adjust, fold, unfold, expand, longText } from '../src/chat/editing'
import { Delivery } from '../src/chat/delivery'
import { TurnLog } from '../src/chat/turnLog'
test('path attribution requires a local program and local workspace; blocks external schemes', () => {
  const here = { device: 'me', program: 'local' }
  expect(isLocalSource(here, 'me', {})).toBe(true)
  for (const args of [
    [undefined, 'me', {}],
    [here, undefined, {}],
    [here, 'other', {}],
    [here, 'me', { linkedWorkspace: true }],
    [{ ...here, program: 'ssh:shared' }, 'me', {}],
    [here, 'me', { workspace: { id: 'me', kind: 'server' as const, path: '/tmp', identity: '' } }],
    [here, 'me', { workspace: { kind: 'device' as const, id: 'other', path: '/tmp' } }],
  ] as const) {
    expect(isLocalSource(args[0], args[1], args[2])).toBe(false)
  }
  for (const url of [
    'javascript:go()',
    'data:image/png,x',
    'file://elsewhere/tmp/name.jpg',
    '//other/x.pdf',
    'file:////example/a',
    'file:///tmp/a%00.pdf',
    '%2F%2Fdrive/path',
    'https://a:b@c.net/x',
    'mailto:a@b.com',
    'app://codex',
    'https:\\\\fake',
    '%6Aavascript:foo',
  ])
    expect(targetOf(url)).toBeUndefined()
  expect(targetOf('file:///tmp/%E5%AE%9E%E9%AA%8C%20a.pdf#L10-L20')?.value).toBe('/tmp/实验 a.pdf')
  expect(targetOf('../src/a.rs:11:8')?.value).toBe('../src/a.rs')
  expect(targetOf('C:/Users/me/notes.pdf')).toMatchObject({ windows: true })
  expect(targetOf('https://example.com/a?q=x#b')).toMatchObject({ kind: 'web' })
})
test('stable sections preserve fences and defer to the full parser for non-local constructs', () => {
  const prefix = '测试'.repeat(620)
  for (const s of [
    prefix + '\n\n[project][doc]\n\n[doc]: https://example.com',
    prefix + '\n\n$$\na\n\nb\n$$',
    prefix + '\n\n<div>\n\ntest\n\n</div>',
    '- ~~~c\n' + prefix + '\n\nx\n~~~',
    prefix + '\n\n1. 保持列表编号',
  ])
    expect(sections(s)).toEqual([s])
  const fence = '~~~txt\n' + prefix + '\n\n每个片段都在示例内\n~~~\n\n'
  expect(sections(fence + '更多')).toEqual([fence, '更多'])
  expect(sections(fence + '更多内容')[0]).toBe(fence)
})
test('pasted spans remain in order around selection, Unicode and adjacent inserts', () => {
  const doc = fold({ text: '开头选择结尾', pastes: [] }, [2, 4], '🍎')
  const both = fold(doc, [2, 2], 'AB')
  const expected = '开头🍎AB结尾'
  expect(expand(both)).toBe(expected)
  for (const n of [0, 1]) expect(expand(unfold(both, n))).toBe(expected)
  const text = '最开头结尾'
  expect(expand({ text, pastes: adjust(both, text, 1) })).toBe('最' + expected)
  expect(longText('a\n'.repeat(19))).toBe(true)
})
test('expired snapshots stay readable and late pre-logout replies cannot repopulate cache', async () => {
  vi.useFakeTimers()
  try {
    const data = new AgentInfo<string>()
    const read = vi.fn(async () => 'A')
    await Promise.all([data.read('key', 'install', read), data.read('key', 'install', read)])
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(300001)
    expect(data.peek('key')).toBe('A')
    const stale = data.read('key', 'install', async () => 'wrong')
    data.invalidate('install')
    await data.read('key', 'install', async () => 'B')
    expect(await stale).toBeUndefined()
    expect(data.peek('key')).toBe('B')
    expect(data.peek('other')).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})
test('only a known-unsent queued steer can follow a completed turn', () => {
  const d = new Delivery(() => {})
  const ctx = { ready: true, busy: false, blocked: false, steer: true }
  d.add('unsent', [], 'first')
  d.finish(true, 'first')
  expect(d.take(ctx)?.text).toBe('unsent')
  d.fail(d.pending!.id, 'unknown', true)
  d.finish(true, 'first')
  expect(d.take(ctx)).toBeUndefined()
  expect(d.rows[0].state).toBe('uncertain')
})
test('overlapping recovery pages replace incomplete answers and keep paged history', () => {
  const initial = new TurnLog([
    { kind: 'userMessage', text: 'question', id: 'q0', turnId: 't0' },
    { kind: 'userMessage', text: 'later', id: 'q', turnId: 'turn' },
    { kind: 'agentMessage', text: 'partial', id: 'a', turnId: 'turn' },
  ])
  const recent = new TurnLog([
    { kind: 'userMessage', text: 'later', id: 'q', turnId: 'turn' },
    { kind: 'agentMessage', text: 'finished', id: 'a', turnId: 'turn' },
  ])
  initial.refresh(recent)
  expect(initial.questions).toEqual(['q0', 'q'])
  expect(initial.size).toBe(3)
  expect(initial.preview('q')?.reply).toBe('finished')
})
