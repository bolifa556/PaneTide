import { test, expect } from 'vitest'
import { digest, portableHistory } from '../src/chat/nativeContext'
import { through, verifyReplay, conflict } from '../src/chat/continuation'
import type { Entry, Block } from '../src/chat/turnLog'
const item = (id: string, kind: string, text: string, extra: Partial<Entry> = {}): Entry => ({
  id,
  kind,
  text,
  status: 'completed',
  ...extra,
})
const q = (i: number, text: string) => item('q' + i, 'userMessage', text, { nativeSeq: i })
const a = (i: number, text: string) => item('a' + i, 'agentMessage', text, { nativeSeq: i })
const row = (id: string, ...items: Entry[]): Block => ({ id, items })
const contents = async (blocks: Block[], increment = false) =>
  (await portableHistory(blocks, increment)).map((e) => e.text)
test('native replacement resolves only visible originals, once and inside the cut', async () => {
  const prefix = row('one', q(1, '保留要求'), a(2, '旧回答'), q(3, '另一条'), a(4, '上次答复'))
  const marker = item('c', 'contextCompaction', '压缩上下文', {
    output: '原生摘要',
    checkpoint: {
      kind: 'codex',
      complete: true,
      position: 2,
      keep: [(await digest('保留要求'))!, 'unknown', (await digest('另一条'))!],
    },
  })
  const log = [prefix, row('two', marker, q(6, '现在的问题'), a(7, '完成'))]
  expect(await contents(log)).toEqual([
    '保留要求',
    '[原生对话摘要]\n原生摘要',
    '另一条',
    '现在的问题',
    '完成',
  ])
  expect(await contents(through(log, 'one'))).toEqual(['保留要求', '旧回答', '另一条', '上次答复'])
  expect(await contents(log, true)).toEqual([
    '保留要求',
    '旧回答',
    '另一条',
    '上次答复',
    '现在的问题',
    '完成',
  ])
  expect(await contents([prefix, row('two', { ...marker, status: 'failed' })])).toEqual([
    '保留要求',
    '旧回答',
    '另一条',
    '上次答复',
  ])
})
test('DSH replaces only shadowed events and preserves the exact position of nested replacements', async () => {
  const replace = (i: number, seqs: number[]) =>
    item('c' + i, 'contextCompaction', '压缩上下文', {
      nativeSeq: i,
      output: '压缩' + i,
      checkpoint: { kind: 'dsh', complete: true, seqs },
    })
  const block = row(
    'a',
    q(1, 'a'),
    a(2, 'b'),
    q(3, 'c'),
    a(4, 'd'),
    replace(5, [2, 3]),
    replace(6, [5, 4]),
    q(7, 'e'),
  )
  expect(await contents([block])).toEqual(['a', '[原生对话摘要]\n压缩6', 'e'])
})
test('visible tool results stay paired without replaying private controls or hidden thoughts', async () => {
  const data = await contents([
    row(
      'a',
      q(1, '核对'),
      item('cmd', 'commandExecution', 'npm test', { output: '四项通过\n{"token":"private"}' }),
      item('cx', 'commandExecution', 'pt chat id', { output: '另一个对话' }),
      item('secret', 'reasoning', 'hidden'),
      item('srv', 'dynamicToolCall', 'auth', { output: 'private plugin arguments' }),
      a(8, '完成'),
    ),
  ])
  expect(data).toEqual([
    '核对',
    '[历史操作 · 完成] npm test\n四项通过',
    '[历史操作 · 完成] 查阅对话',
    '[历史操作 · 完成] auth',
    '完成',
  ])
})
test('a changed middle reply conflicts even if the count and head are unchanged', async () => {
  const rows = [
    row('1', q(1, 'a'), a(2, '1')),
    row('2', q(3, 'b'), a(4, '2')),
    row('3', q(5, 'c'), a(6, '3')),
  ]
  const b = { id: 'root', key: 'k', agent: 'codex' as const }
  await verifyReplay(b, rows, 'root', rows.slice(-2))
  await expect(
    verifyReplay(b, rows, 'root', [rows[0], row('2', q(3, 'b'), a(4, 'changed')), rows[2]]),
  ).rejects.toThrow(conflict)
})

test('a reported small window keeps the native summary once and references the older overflow', async () => {
  const { fitContext } = await import('../src/chat/continuation')
  const items = await portableHistory([
    row(
      '1',
      q(1, '旧记录'),
      item('cp', 'contextCompaction', '压缩上下文', {
        output: 'checkpoint',
        checkpoint: { kind: 'claude', complete: true },
      }),
      q(2, 'x'.repeat(900)),
      a(3, 'old'),
      q(4, 'new'),
      a(5, 'latest'),
    ),
  ])
  const data = fitContext({ token: 't', items }, { op: 'send' }, 'root', 'claude', {
    used: 500,
    size: 1100,
  })
  expect(data.reference).toBe('root')
  expect(data.items.map((x) => x.text)).toEqual(['[原生对话摘要]\ncheckpoint', 'new', 'latest'])
})
test('OpenCode keepID carries the recent tool pair and no older pending queue entries', async () => {
  const keep = await digest('message')!
  const entries = [
    q(1, 'omit'),
    { ...q(2, 'recent'), nativeMessage: keep },
    item('command', 'commandExecution', 'npm test', { output: 'OK' }),
    a(4, 'answer'),
    item('cp', 'contextCompaction', '压缩上下文', {
      output: 'checkpoint',
      checkpoint: { kind: 'opencode', complete: true, startMessage: keep },
    }),
  ]
  expect(await contents([row('one', ...entries)])).toEqual([
    '[原生对话摘要]\ncheckpoint',
    'recent',
    '[历史操作 · 完成] npm test\nOK',
    'answer',
  ])
})
test('a third agent can reuse an original checkpoint, never a later mixed summary', async () => {
  const log = [
    row(
      'a',
      q(1, 'initial'),
      item('c', 'contextCompaction', '压缩上下文', {
        output: 'first summary',
        checkpoint: { kind: 'codex', complete: true, keep: [] },
      }),
    ),
    row(
      'b',
      { ...q(2, 'next'), runtime: 'B' },
      item('d', 'contextCompaction', '压缩上下文', {
        output: 'both previous turns',
        checkpoint: { kind: 'qoder', complete: true },
      }),
      a(3, 'reply'),
    ),
  ]
  expect(await contents(log)).toEqual(['[原生对话摘要]\nfirst summary', 'next', 'reply'])
  expect(await contents(log.slice(1), true)).toEqual(['next', 'reply'])
})
test('a native manual compaction turn has no new user question', async () => {
  const { confirmHead } = await import('../src/chat/continuation')
  const { TurnLog } = await import('../src/chat/turnLog')
  const log = new TurnLog([
    { ...q(1, 'test'), turnId: 'turn' },
    { ...a(2, 'answer'), turnId: 'turn' },
    item('c', 'contextCompaction', '压缩上下文', { turnId: 'compaction' }),
    item('end', 'turnEnd', '', { turnId: 'compaction' }),
  ])
  await confirmHead(
    {
      key: 'codex',
      id: 'root',
      agent: 'codex',
      started: true,
      after: 'turn',
      lastReply: await digest('answer'),
    },
    log,
  )
})

test('incremental resume checks every steering input even with unchanged endpoints', async () => {
  const binding = { id: 'root', key: 'key', agent: 'codex' as const }
  const base = row('one', q(1, 'first'), q(2, 'second'), a(3, 'done'))
  for (const changed of [
    row('one', q(1, 'first'), q(2, 'other'), a(3, 'done')),
    row('one', q(1, 'first'), a(3, 'done')),
  ])
    await expect(verifyReplay(binding, [base], 'root', [changed])).rejects.toThrow(conflict)
})
test('clipping preserves a unique file but an ambiguous checkpoint never picks the wrong image', async () => {
  const { mediaFor } = await import('../src/chat/nativeContext')
  const { fitContext } = await import('../src/chat/continuation')
  const media = (i: number, text: string) => ({
    ...q(i, text),
    attachments: [{ key: String(i), type: 'image/png', name: i + '.png' }],
  })
  const original = media(1, 'X'.repeat(2000))
  const items = await portableHistory([row('one', original)])
  const trimmed = fitContext({ token: 'token', items }, {}, 'root', 'qoder', { size: 800, used: 40 })
  expect(mediaFor(trimmed.items[0])).toBe(original)
  const marker = item('c', 'contextCompaction', '', {
    output: 'summary',
    checkpoint: { kind: 'codex', keep: [(await digest('same'))!], complete: true },
  })
  const ambiguous = await portableHistory([row('t', media(2, 'same'), media(3, 'same'), marker)])
  expect(ambiguous.some((m) => mediaFor(m))).toBe(false)
})
test('compound commands do not export the contents of another thread', async () => {
  const p = await contents([
    row('t', item('a', 'commandExecution', 'cd repo && pt chat id', { output: 'another thread' })),
  ])
  expect(p.join('')).not.toContain('another thread')
})

test('exclusive cutoffs omit the selected turn and a net diff supersedes intermediate edits', async () => {
  const history = [
    row(
      'initial',
      q(1, '做一次调整'),
      item('left', 'fileChange', 'old file', { changes: [{ path: 'a', diff: 'intermediate' }] }),
      item('diff', 'turnDiff', '', { changes: [{ path: 'a', diff: 'final' }] }),
      a(3, 'done'),
    ),
    row('selected', q(4, 'edit me')),
    row('future', q(5, 'later')),
  ]
  const text = (await contents(through(history, 'before:selected'))).join('\n')
  expect(text).toContain('final')
  expect(text).not.toMatch(/intermediate|edit me|later/)
  expect(() => through(history, 'before:missing')).toThrow()
})

test('literal context tags survive storage, transfer and copying', async () => {
  const { TurnLog } = await import('../src/chat/turnLog')
  const { publicItem } = await import('../src/chat/library')
  const { transcriptText } = await import('../src/chat/transcript')
  for (const text of [
    '请解释 <panetide-context> 后面的内容',
    '<panetide-context>示例</panetide-context>',
  ]) {
    const entry = publicItem(q(9, text))
    expect(entry.text).toBe(text)
    expect(await contents([row('one', entry)])).toEqual([text])
    expect(transcriptText(new TurnLog([entry]), 'x')).toContain(text)
  }
})

test('attachment-only turns and annotated text require a verifiable input match', async () => {
  const b = { id: 'root', key: 'codex', agent: 'codex' as const }
  const exchange = (text: string) => [row('1', q(1, 'ask'), a(2, text), a(3, 'same tail'))]
  await expect(verifyReplay(b, exchange('old'), 'root', exchange('new'))).rejects.toThrow(conflict)
  const input = { ...q(1, ''), attachments: [{ key: 'k', type: 'text/plain', name: 'file.txt' }] }
  const pair = (e: Entry) => [row('1', e, a(2, 'ok'))]
  for (const entry of [
    { ...input, text: 'other' },
    { ...input, attachments: [{ ...input.attachments[0], key: 'bad' }] },
  ])
    await expect(verifyReplay(b, pair(input), 'root', pair(entry))).rejects.toThrow(conflict)
  const msg = { ...input, text: '检查', nativeInput: await digest('检查\n/original') }
  await verifyReplay(b, pair(msg), 'root', pair({ ...q(1, '检查\n/original') }))
  await expect(verifyReplay(b, pair(msg), 'root', pair(q(1, '检查\n/other')))).rejects.toThrow(conflict)
  await expect(
    verifyReplay(
      b,
      pair({ ...msg, nativeMedia: ['ref:a'] }),
      'root',
      pair({ ...msg, nativeMedia: ['ref:b'] }),
    ),
  ).rejects.toThrow(conflict)
})
