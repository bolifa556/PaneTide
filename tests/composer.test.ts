import { expect, it } from 'vitest'
import { redrawCut } from '../src/footerView'
import { parseFooter, paste, modelCommand } from '../src/nativeComposer'
const line = '─'.repeat(74)
const status = '  GPT-6.3 Astra medium fast · ~/workspace · test'
const footer = [line, '› Ask Codex to do anything', line, status, '  ← for agents · ? for shortcuts']

it('matches only the live native composer, never a transcript or a parked draft', () => {
  expect(parseFooter(['>_ OpenAI Codex', '  Local  ^x b cycle', '', ...footer], 4, 2)).toMatchObject({
    kind: 'input',
    cut: 1,
    model: 'GPT-6.3 Astra',
    effort: 'medium',
    speed: 'fast',
  })
  expect(parseFooter(footer, 1, 7)).toBeNull()
  expect(parseFooter([line, '› other draft', line, status], 1, 2)).toBeNull()
  expect(parseFooter([...footer, 'Do you approve?', '› 1. Yes'], 6, 2)).toBeNull()
  expect(parseFooter(['  [7/123]', ...footer], 2, 2)).toMatchObject({ kind: 'input' })
})
it('derives slash options from an unknown CLI without an embedded catalog', () => {
  const f = parseFooter(
    ['text', '  /new-one   first', '› /new-two   new on this version', '', line, '› /new', line, status],
    5,
    6,
  )
  expect(f?.kind).toBe('slash')
  expect(f?.choices.map((x) => x.label)).toEqual(['/new-one', '/new-two'])
  expect(f?.choices[1].selected).toBe(true)
  expect(f?.cut).toBe(1)
})
it('detects only permission choices and leaves confirmations native', () => {
  const f = parseFooter(
    [
      '  Update Model Permissions',
      '  1. Full Access          Can edit',
      '                          outside the workspace',
      '› 2. Read Only (current)  Requires approval',
      '',
      '  enter select · esc back',
    ],
    0,
    0,
  )
  expect(f?.choices[0]).toMatchObject({ label: 'Full Access', detail: 'Can edit outside the workspace' })
  expect(f?.choices[1]).toMatchObject({ label: 'Read Only', current: true, selected: true })
  expect(
    parseFooter(['  Grant full access?', '› 1. Confirm', '  enter select · esc back'], 0, 0),
  ).toBeNull()
})
it('uses session flags only for advertised values and preserves multi-line text as a single paste', () => {
  const m = {
    id: 'test-model',
    name: 'Test',
    description: '',
    efforts: ['medium', 'high'],
    defaultEffort: 'medium',
    speeds: [{ id: 'priority', name: 'Fast' }],
  }
  expect(modelCommand(m, 'high', 'fast')).toBe('/model test-model --reasoning=high --speed=priority')
  expect(() => modelCommand(m, 'extra', 'standard')).toThrow()
  expect(() => modelCommand({ ...m, id: 'test-model\r/exit' }, 'medium', 'standard')).toThrow()
  expect(() => modelCommand({ ...m, speeds: [] }, 'medium', 'fast')).toThrow()
  expect(paste('你好\r\nworld\x1b[201~\x02d')).toBe('\x1b[200~你好\nworld[201~d\x1b[201~')
})

it('accepts clipped dim placeholders without swallowing a real prompt or guessing a tier', () => {
  const tiny = [
    '  Local  ^x b cycle',
    line,
    '› Ask Codex to do an',
    line,
    '  GPT-6.3 Astra defa…',
    '  ← for agents',
  ]
  expect(parseFooter(tiny, 2, 2, true)).toMatchObject({
    kind: 'input',
    cut: 0,
    model: 'GPT-6.3 Astra',
    effort: '',
  })
  expect(parseFooter(tiny, 2, 2, false)).toBeNull()
  expect(parseFooter(tiny, 2, 6, true)).toBeNull()
})

it('reads the model when the directory alone was elided on a 24-column status line', () => {
  const screen = [line, '› Ask Codex to do anythi', line, '  GPT-6.3 Astra default …', '  ← for agents']
  expect(parseFooter(screen, 1, 2, true)).toMatchObject({ model: 'GPT-6.3 Astra', effort: 'default' })
})

it('keeps Ultra reasoning separate from the advertised Ultrafast service tier', () => {
  const model = {
    id: 'example',
    name: 'example',
    description: '',
    defaultEffort: 'medium',
    efforts: ['ultra', 'medium'],
    speeds: [{ id: 'ultrafast', name: 'Ultra Fast' }],
  }
  expect(modelCommand(model, 'medium', 'ultrafast')).toBe(
    '/model example --reasoning=medium --speed=ultrafast',
  )
  expect(() => modelCommand({ ...model, speeds: [] }, 'medium', 'ultrafast')).toThrow()
  expect(
    parseFooter([line, footer[1], line, '  GPT-6.3 Astra ultra ultra fast · ~'], 1, 2),
  ).toMatchObject({ effort: 'ultra', speed: 'ultrafast' })
})

it('recognizes only redraw fragments from a resized native editor', () => {
  const cut = (rows: string[], cursor: number) =>
    redrawCut((i) => rows[i] || '', cursor, rows.length - 1)
  expect(cut(['>_ OpenAI Codex (v0.180.0)', '~/workspace'], 2)).toBe(2)
  // A stale divider above the banner leaves no safe live rows.
  expect(cut(['─', '>_ OpenAI Codex (v0.180.0', ')'], 4)).toBe(0)
  expect(cut(['>_ OpenAI Codex (v0.180.0)', '', '───', '', '──', 'pace'], 2)).toBe(2)
  expect(cut(['~/workspace', '', 'Local  ^x b cycle  ──', '───'], 3)).toBe(2)
  expect(cut([line, '─', '› Ask Codex to do anythin', 'g', line, '───', status], 5)).toBe(0)
  expect(cut(['Local  ^x b cycle', line, '───', '', 'g'], 3)).toBe(0)
  expect(cut(['Local  ^x b cycle', line, 'Allow this command?'], 3)).toBeUndefined()
  expect(cut(['0)'], 1)).toBe(1)
  expect(cut(['kspace', '', 'Local  ^x b cycle   ──'], 3)).toBe(2)
  expect(cut(['a', line + '› Ask Cod', 'dex to do anything', line, status], 1)).toBe(1)
  expect(cut(['a', line, '────────› Ask Codex to       ───', line, status], 2)).toBe(1)
  expect(cut(['a', line, line + '› 1. Allow', line, status], 2)).toBeUndefined()
  expect(cut(['.…'], 1)).toBe(1)
  expect(cut(['~/worksp', 'ace'], 3)).toBe(2)
  expect(cut(['…', '~/PaneTide/workspac', 'e'], 3)).toBe(3)
  expect(cut(['>_ OpenAI Codex (v0.180', '.0)'], 2)).toBe(2)
  expect(cut(['text', line, '─', '› Ask Codex to do anything', line, '─', status], 3)).toBe(1)
  expect(
    cut(['text', 'Local  ^x b cycle', line + '› A', 'sk Codex to do anything', line + '  GP', 'T-6'], 2),
  ).toBe(1)
  expect(cut(['› Ask Codex to do anythin', 'g', line, status], 0)).toBe(0)
  expect(
    cut(['text', line, '› Ask Codex to do anything', line, 'Do you approve?', '› 1. Yes'], 2),
  ).toBeUndefined()
  expect(cut(['>_ OpenAI Codex (v0.180.0)', 'Do you approve?'], 0)).toBeUndefined()
  expect(cut(['text', line, '› different prompt', line, status], 2)).toBeUndefined()
  expect(cut(['› 1. Yes', '2. Cancel', 'enter select · esc back'], 0)).toBeUndefined()
})

it('reads the current native permission even in clipped splits and keeps legacy model parsing', () => {
  const row = (text: string) => parseFooter([...footer.slice(0, 3), text], 1, 2)
  expect(row('Workspace · Ask for approval · GPT-6.3 Astra medium fast')).toMatchObject({
    access: 'Ask for approval',
    model: 'GPT-6.3 Astra',
    effort: 'medium',
    speed: 'fast',
  })
  expect(row('Workspace · Approve for me ·…')?.access).toBe('Approve for me')
  expect(row('Workspace · Ask…')?.access).toBe('Ask for approval')
  expect(row('Read Only · Ask for approval · gpt-6 default')?.access).toBe('Read Only')
  expect(row('Full Access · never · gpt-6 high')?.access).toBe('Full Access')
  expect(row(status)?.access).toBeUndefined()
  expect(
    parseFooter(
      [...footer.slice(0, 3), 'Read Only · Ask for…'],
      1,
      2,
      false,
      'GPT-6.3 Astra medium fast',
    ),
  ).toMatchObject({ access: 'Read Only', model: 'GPT-6.3 Astra', effort: 'medium', speed: 'fast' })
})
