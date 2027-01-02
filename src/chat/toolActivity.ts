import type { Entry } from './turnLog'
import {
  ArrowLeftRight,
  BookOpenText,
  Search,
  Send,
  Hourglass,
  Globe,
  Monitor,
  MonitorSmartphone,
  TerminalSquare,
} from 'lucide-react'

// Native control cards take precedence. The same descriptions also work for
// replayed shell items, which have no live control ticket.
const activities = {
  chat: [BookOpenText, '查阅对话'],
  chat_send: [Send, '发送消息'],
  chat_wait: [Hourglass, '等待对话回复'],
  transfer: [ArrowLeftRight, '传输文件'],
  read: [BookOpenText, '读取文件'],
  devices: [MonitorSmartphone, '查看设备'],
  browser: [Globe, '控制浏览器'],
  desktop: [Monitor, '控制电脑'],
  remote: [TerminalSquare, '运行命令'],
} as const
type Kind = keyof typeof activities
const names: Record<string, Kind> = {
  chat: 'chat',
  chat_read: 'chat',
  chat_search: 'chat',
  chat_send: 'chat_send',
  chat_wait: 'chat_wait',
  device_directory: 'devices',
  devices: 'devices',
  server_ssh: 'remote',
  terminal_connect: 'remote',
  file_transfer: 'transfer',
  file_read: 'read',
  read_file: 'read',
}
function structured(name: string): Kind | undefined {
  if (Object.hasOwn(names, name)) return names[name]
  if (name.startsWith('browser_')) return 'browser'
  if (name.startsWith('desktop_')) return 'desktop'
}
// Restrict fallback detection to the invoked program. A grep pattern, echo,
// here-doc, or a comment mentioning the CLI must not relabel a command.
const invocation =
  /^\s*(?:(?:\S*[\\/])?(?:ba|z|fi)?sh\s+-[il]*c\s+['"]?)?(?:["']?(?:[^\s'"]*[\\/])?pt(?:\.exe)?["']?)\s+((?:--(?:title|browser|chat)\s+(?:"[^"]*"|'[^']*'|\S+)\s+|@(?:"[^"]+"|'[^']+'|\S+)\s+)*)(\w+)?/
export function toolKind(e: Entry): Kind | undefined {
  if (!['commandExecution', 'dynamicToolCall', 'mcpToolCall', 'webSearch'].includes(e.kind)) return
  if (e.action) {
    const k = structured(e.action)
    if (k) return k
  }
  const name = /^(?:panetide|pt)\s*[·.:/]\s*([a-z_]+)$/i.exec(e.text)
  if (name) return structured(name[1])
  return commandKind(e.text.slice(0, 8192))
}
// Replayed tools may contain a complete shell line. Inspect command positions
// only. Quoted text, comments and here-doc bodies are never operations.
function unwrapShell(source: string) {
  const wrapped = /^\s*(?:\S*[\\/])?(?:ba|z|fi)?sh\s+-[il]*c\s+(['"])([\s\S]*)\1\s*$/.exec(source)
  return wrapped?.[2] ?? source
}
function commandKind(source: string): Kind | undefined {
  if (!source.includes('pt')) return
  const text = unwrapShell(source)
  let start = 0,
    quote = ''
  for (let i = 0; i <= text.length; i++) {
    const c = text[i]
    if (c === '\\' && quote !== "'") {
      i++
      continue
    }
    if (quote) {
      if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'" || c === '\x60') {
      quote = c
      continue
    }
    if ((c === '#' && (!i || /\s/.test(text[i - 1]))) || (c === '<' && text[i + 1] === '<')) return
    if (c !== undefined && c !== ';' && c !== '&' && c !== '|' && c !== '\n') continue
    const part = text.slice(start, i).replace(/^\s*(?:[A-Za-z_]\w*=\S+\s+)*(?:command\s+|exec\s+)?/, '')
    start = i + 1
    const match = invocation.exec(part)
    if (!match) continue
    const verb = match[2]
    if (verb === 'chat') {
      const action = /^\s+\S+\s+--(send|wait)\b/.exec(part.slice(match[0].length))?.[1]
      return action === 'send' ? 'chat_send' : action === 'wait' ? 'chat_wait' : 'chat'
    }
    if (verb === 'help' || verb === 'list' || verb === 'info') return 'devices'
    if (verb === 'cp') return 'transfer'
    if (verb === 'browser' || verb === 'desktop') return verb
    return 'remote'
  }
}
const outcomes: Record<string, string> = {
  completed: '已收到回复',
  mixed: '已参与当前任务，未回传混合回复',
  no_reply: '任务已完成，未返回文字',
  timeout: '暂未收到回复',
  unavailable: '对话暂时不可用',
  approval: '等待对方审批',
  question: '等待对方回答',
  interrupted: '对方已停止',
  failed: '对话未能完成',
  uncertain: '投递结果待确认',
  wait_interrupted: '已停止等待',
  pending: '正在投递消息',
  queued: '等待对方完成当前任务',
  working: '正在等待对话回复',
  waiting: '正在等待对话回复',
}
// Presentation only. Keep the submitted command untouched for details and copy.
function remoteCommand(e: Entry) {
  let command = e.text
  if (e.toolInput && e.kind !== 'commandExecution') {
    try {
      const args = JSON.parse(e.toolInput)
      if (typeof args?.command === 'string') command = args.command
    } catch {}
  }
  command = unwrapShell(command)
  const match = invocation.exec(command)
  if (match)
    command = command
      .slice(match[0].length - (match[2]?.length ?? 0))
      .trim()
      .replace(/^run\s+/, '')
  command = command.replace(/^(['"])([\s\S]*)\1$/, '$2').trim()
  if (/^(?:panetide|pt)\s*[·.:/]\s*(?:terminal_connect|server_ssh)$/i.test(command)) return ''
  return commandSummary(command)
}
export function commandSummary(text: string) {
  const value = text.trim()
  return value.length > 500 ? value.slice(0, 499) + '…' : value
}
export function activityLabel(e: Entry, run: Entry[] = [e]) {
  const kind = toolKind(e)
  if (!kind && (e.action === 'read' || e.action === 'search')) {
    const read = e.action === 'read'
    const verb = read ? '读取' : '搜索'
    let target =
      e.title?.match(/^正在(?:读取|搜索) (.+)$/)?.[1] ??
      e.text.replace(/^(?:read|search|grep|读取|搜索)\s*[:：]?\s+/i, '').trim()
    if (e.toolInput) {
      try {
        const args = JSON.parse(e.toolInput)
        const value = read
          ? (args.file_path ?? args.path ?? args.filePath)
          : (args.pattern ?? args.query)
        if (typeof value === 'string') target = value
      } catch {}
    }
    const path = read ? target : undefined
    if (read) target = target.split(/[\\/]/).at(-1) || target
    const state =
      e.status === 'inProgress'
        ? '正在'
        : e.status === 'failed'
          ? '未能'
          : e.status === 'interrupted'
            ? '已停止'
            : '已'
    return {
      Icon: read ? BookOpenText : Search,
      path,
      filename: read ? target : undefined,
      verb: state + verb,
      title:
        e.status === 'inProgress' && e.title
          ? e.title
          : state + verb + (target ? (read ? ' ' + target : '“' + target + '”') : ''),
    }
  }
  if (!kind) return
  const [Icon, verb] = activities[kind]
  const failed = run.some((t) => t.status === 'failed' || !!t.exitCode)
  if (kind === 'remote') {
    const command = remoteCommand(e)
    const label = failed
      ? '命令执行失败'
      : e.status === 'declined'
        ? '已拒绝执行'
        : e.status === 'interrupted'
          ? '已停止运行'
          : e.status === 'inProgress'
            ? '正在运行'
            : e.durationMs && e.durationMs >= 1000
              ? '已在 ' + Math.round(e.durationMs / 1000) + 's 内运行'
              : '已运行'
    return { Icon, verb, title: command ? label + ' ' + command : label + '命令' }
  }
  const title = run.some((t) => t.status === 'inProgress')
    ? '正在' + verb
    : run.some((t) => t.status === 'declined')
      ? '已拒绝' + verb
      : run.some((t) => t.status === 'interrupted')
        ? '已停止' + verb
        : failed
          ? verb + '未完成'
          : '已' + verb
  const last = run.at(-1)
  const result = last?.chatOutcome
  if (
    (kind === 'chat_wait' || kind === 'chat_send') &&
    last?.status === 'completed' &&
    result &&
    Object.hasOwn(outcomes, result)
  ) {
    if (kind === 'chat_send' && result === 'pending') return { Icon, verb, title: '已提交消息' }
    return { Icon, verb, title: outcomes[result] }
  }
  return { Icon, verb, title: kind === 'chat_wait' && title === '已等待对话回复' ? '已结束等待' : title }
}
