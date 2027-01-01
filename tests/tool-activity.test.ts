import { it, expect } from 'vitest'
import { toolKind, activityLabel } from '../src/chat/toolActivity'
it('identifies native, ACP and wrapped commands without parsing unrelated prose', () => {
  const e = { kind: 'commandExecution', status: 'inProgress', id: 't', text: 'pt chat id keyword' }
  expect(activityLabel(e)?.title).toBe('正在查阅对话')
  expect(toolKind({ ...e, text: "/bin/zsh -lc 'pt chat id'" })).toBe('chat')
  expect(toolKind({ ...e, text: 'pt --title "检查页面" browser open' })).toBe('browser')
  expect(toolKind({ ...e, text: 'pt @dev desktop capture' })).toBe('desktop')
  expect(toolKind({ ...e, text: 'pt @dev "ls"' })).toBe('remote')
  expect(toolKind({ ...e, text: 'pt cp -r a b' })).toBe('transfer')
  expect(toolKind({ ...e, text: 'pt list --json' })).toBe('devices')
  expect(toolKind({ ...e, text: 'echo "pt list"' })).toBeUndefined()
  expect(toolKind({ ...e, text: 'pt · chat_read', kind: 'dynamicToolCall' })).toBe('chat')
  expect(toolKind({ ...e, kind: 'userMessage' })).toBeUndefined()
  expect(activityLabel({ ...e, status: 'failed' })?.title).toBe('查阅对话未完成')
})

import { selectedChats } from '../src/chat/consultation'
it('identifies consultation commands', () => {
  const cmd = {
    id: 'op',
    kind: 'commandExecution',
    text: 'pt chat B --send "问题"',
    status: 'inProgress',
  }
  expect(activityLabel(cmd)?.title).toBe('正在发送消息')
  expect(activityLabel({ ...cmd, text: 'pt chat B --wait' })?.title).toBe('正在等待对话回复')
})

it('uses the selected IDs independent of wording, never incoming or deleted references', () => {
  const a = { kind: 'chat' as const, token: '@方案', label: '方案', name: 'A' }
  const refs = [a, { ...a, token: '@方案（2）', name: 'B' }]
  const check = (text: string) => selectedChats({ text, refs })
  expect(check('请和 @方案 商量一下，不要改代码')).toEqual(['A'])
  expect(check('参考 @方案（2）')).toEqual(['B'])
  expect(check('问问 @方案（2） ，参考 @方案')).toEqual(['A', 'B'])
  expect(check('没有引用')).toEqual([])
  expect(selectedChats({ text: '@方案', refs, origin: { id: 'i', source: 'a', title: 'b' } })).toEqual(
    [],
  )
})

it('uses actions inside compound shell lines without matching text arguments', () => {
  const label = (text: string) =>
    activityLabel({ kind: 'commandExecution', id: 'cmd', text, status: 'completed' })?.title
  expect(label('cd /tmp && pt list --json | head')).toBe('已查看设备')
  expect(label("/bin/zsh -lc 'cd /tmp; pt cp src dst'")).toBe('已传输文件')
  expect(label('pwd\npt @server chat B')).toBe('已查阅对话')
  expect(label('echo "a; pt chat B"')).toBeUndefined()
  expect(label('cat <<END\npt list\nEND')).toBeUndefined()
  expect(label('echo hello # note; pt list')).toBeUndefined()
  expect(label('pt browser open')).toBe('已控制浏览器')
})
