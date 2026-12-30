import { describe, it, expect, vi } from 'vitest'
import { forgetProgram, known, programScope, rememberProgram } from '../src/newChat'
import { codexFields } from '../src/chat/controls'
vi.mock('../src/desktopStore', () => {
  const db = new Map<string, string>()
  return {
    preferences: {
      getItem: (k: string) => db.get(k),
      setItem: (k: string, v: string) => db.set(k, v),
      removeItem: (k: string) => db.delete(k),
    },
  }
})
const a = programScope('host:program', 'first', { id: 'a', name: 'A', path: '/a' })
const b = programScope('host:program', 'first', { id: 'b', name: 'B', path: '/b' })
describe('program metadata', () => {
  it('keeps choices but never copies authority, current mode, user or project skills', () => {
    rememberProgram(a, {
      settings: {
        model: 'x',
        effort: 'low',
        speed: 'fast',
        access: 'full',
        profiles: ['workspace', 'auto', 'full'],
        policy: 'full',
        mode: 'plan',
        selectedMode: 'plan',
      },
      controls: {
        saving: false,
        fields: [
          { field: 'permission', value: 'bypass', choices: [{ value: 'bypass', label: 'Bypass' }] },
        ],
      },
      caps: { images: true, skills: true },
      commands: ['first-project'],
      descriptions: { 'first-project': 'qa' },
    })
    expect(known(a).settings?.profiles).toContain('auto')
    expect(known(a).settings?.access).toBeUndefined()
    expect(known(a).settings?.mode).toBeUndefined()
    expect(known(a).controls?.fields[0].value).toBeUndefined()
    expect(known(b)).toEqual({ caps: { images: true } })
    expect(known({ ...a, account: 'second' })).toEqual({})
    expect(known({ ...a, version: '2' })).toEqual({})
    expect(known({ ...a, choice: 'another' })).toEqual({})
    rememberProgram(b, { commands: ['second-project'] })
    expect(known(a).commands).toEqual(['first-project'])
    rememberProgram(a, { commands: [] })
    expect(known(a).commands).toEqual([])
    forgetProgram(a.choice)
    expect(known(b)).toEqual({})
  })
  it('honors restricted profiles and does not invent approval modes', () => {
    const settings = {
      model: 'x',
      effort: '',
      speed: 'standard' as const,
      access: 'workspace',
      profiles: ['read', 'workspace', 'full'],
    }
    expect(codexFields(settings)[0].choices.map((c) => c.value)).toEqual(['read', 'workspace', 'full'])
    expect(codexFields({ ...settings, access: 'full' })[0].choices[0].value).toEqual('read')
    expect(codexFields({ ...settings, access: 'read' })[0].choices[0].value).toEqual('read')
    expect(codexFields({ ...settings, profiles: [] })).toEqual([])
  })
})

import { lastSelection, rememberSelection } from '../src/newChat'
import { initialCodex, initialFields, draftControls } from '../src/chat/defaults'
it('inherits the newest successful creation across workspaces for the same program and account', () => {
  const profiles = ['read', 'workspace', 'full']
  const modes = [
    { label: 'Default', value: 'default' },
    { label: 'Plan', value: 'plan' },
  ]
  const meta = { model: '', speed: 'standard' as const, effort: '', profiles, modes }
  const rows = [
    {
      id: 'first',
      name: 'First',
      description: '',
      efforts: ['low', 'medium'],
      defaultEffort: 'low',
      speeds: [],
    },
    {
      id: 'second',
      name: 'Second',
      description: '',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      speeds: [{ name: 'Fast', id: 'priority' }],
    },
  ]
  expect(initialCodex(undefined, meta, rows)).toMatchObject({
    access: 'read',
    mode: 'default',
    model: 'first',
    effort: 'medium',
    speed: 'standard',
  })
  const chosen = {
    ...meta,
    access: 'full',
    mode: 'plan',
    model: 'second',
    effort: 'high',
    speed: 'fast' as const,
    tier: 'priority',
  }
  rememberSelection(a, 'last', 2, chosen)
  rememberSelection(a, 'older', 1, meta)
  rememberSelection(a, 'other', undefined, meta)
  expect(initialCodex(lastSelection(a).settings, meta, rows)).toMatchObject({
    policy: 'full',
    selectedMode: 'plan',
    model: 'second',
    effort: 'high',
    speed: 'fast',
  })
  expect(initialCodex(lastSelection(b).settings, meta, rows)).toMatchObject({
    policy: 'full',
    speed: 'fast',
    selectedMode: 'plan',
    model: 'second',
    effort: 'high',
  })
  expect(lastSelection({ ...a, account: 'b' })).toEqual({})
  expect(lastSelection({ ...a, choice: 'other' })).toEqual({})
  expect(initialCodex(chosen, { ...meta, profiles: ['read'] }, rows.slice(0, 1))).toMatchObject({
    access: 'read',
    model: 'first',
    speed: 'standard',
    effort: 'medium',
  })
  expect(initialCodex(undefined, meta, rows.slice(1))).toMatchObject({ effort: 'high' })
  forgetProgram(a.choice)
  expect(lastSelection(a)).toEqual({})
})
it('retains an exact ACP grant across projects but never guesses the mode or an absent model', () => {
  expect(
    initialFields(
      {
        saving: false,
        fields: [
          { field: 'model', choices: [{ label: 'A', value: 'server/A' }] },
          { field: 'permission', choices: [{ label: 'Everything', value: 'all', danger: true }] },
          { field: 'mode', choices: [{ label: 'Build', value: 'build' }] },
        ],
      },
      { permission: 'all', model: 'absent' },
    ),
  ).toEqual({ model: 'server/A', permission: 'all' })
  expect(
    initialFields({
      saving: false,
      fields: [{ field: 'permission', choices: [{ label: 'All', value: 'all', danger: true }] }],
    }),
  ).toEqual({})
})
it('scopes effort to the selected ACP model and drops stale draft options', () => {
  const choices = (...values: string[]) => values.map((value) => ({ label: value, value }))
  const options = {
    saving: false,
    fields: [{ field: 'model' as const, value: 'auto', choices: choices('auto', 'A', 'B') }],
    perModel: [
      {
        model: 'A',
        fields: [{ field: 'effort' as const, value: 'high', choices: choices('low', 'high') }],
      },
      {
        model: 'B',
        fields: [{ field: 'effort' as const, value: 'max', choices: choices('medium', 'max') }],
      },
    ],
  }
  expect(draftControls(options).fields).toEqual({ model: 'auto' })
  expect(draftControls(options, { model: 'A' }).fields).toEqual({ model: 'A', effort: 'high' })
  expect(draftControls(options, { model: 'A', effort: 'low' }, { model: 'B' }).fields).toEqual({
    model: 'B',
    effort: 'medium',
  })
  expect(draftControls(options, undefined, { model: 'auto', effort: 'low' }).fields).toEqual({
    model: 'auto',
  })
})
