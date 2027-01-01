import type { Entry } from './turnLog'
import {
  ArrowLeftRight,
  BookOpenText,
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
  devices: [MonitorSmartphone, '查看设备'],
  browser: [Globe, '操作浏览器'],
  desktop: [Monitor, '操作电脑'],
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
  file_transfer: 'transfer',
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
  const cmd = invocation.exec(e.text)
  if (!cmd) return
  switch (cmd[2]) {
    case 'chat': {
      const action = /^\s+\S+\s+--(send|wait)\b/.exec(e.text.slice(cmd[0].length))?.[1]
      return action === 'send' ? 'chat_send' : action === 'wait' ? 'chat_wait' : 'chat'
    }
    case 'help':
    case 'list':
    case 'info':
      return 'devices'
    case 'cp':
      return 'transfer'
    case 'browser':
      return 'browser'
    case 'desktop':
      return 'desktop'
    default:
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
export function activityLabel(e: Entry, run: Entry[] = [e]) {
  const kind = toolKind(e)
  if (!kind) return
  const [Icon, verb] = activities[kind]
  const failed = run.some((t) => t.status === 'failed' || !!t.exitCode)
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
