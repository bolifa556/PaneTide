import { activityLabel } from './toolActivity'
import { InlineError } from '../Feedback'
import { SessionDetails } from './SessionDetails'
import { useState, useEffect, useRef, useLayoutEffect } from 'react'
import {
  Infinity as InfinityIcon,
  Bot,
  BookOpenText,
  FilePenLine,
  Globe,
  History,
  Image,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Upload,
  TerminalSquare,
  Wrench,
} from 'lucide-react'
import type { Room } from './room'
import type { Entry } from './turnLog'

const kinds = {
  contextCompaction: [RefreshCw, '正在压缩上下文'],
  commandExecution: [TerminalSquare, '正在运行命令'],
  fileChange: [FilePenLine, '正在修改文件'],
  webSearch: [Globe, '正在搜索网页'],
  imageView: [Image, '正在查看图片'],
  imageGeneration: [Image, '正在生成图片'],
  subAgentActivity: [Bot, '正在协调子代理'],
  collabAgentToolCall: [Bot, '正在协调子代理'],
  read: [BookOpenText, '正在读取文件'],
  listFiles: [Search, '正在查找文件'],
  search: [Search, '正在搜索'],
  edit: [FilePenLine, '正在修改文件'],
  execute: [TerminalSquare, '正在执行命令'],
  automaticApprovalReview: [TerminalSquare, '正在自动审批'],
  think: [Sparkles, '正在思考'],
  fetch: [Globe, '正在读取网页'],
} as const

export function runningLabel(e: Entry) {
  const operation = activityLabel(e)
  if (operation)
    return (
      <>
        <operation.Icon size={15} />
        <Shine title={operation.title} />
      </>
    )
  const k = e.action && Object.hasOwn(kinds, e.action) ? e.action : e.kind
  const [Icon, fallback] = Object.hasOwn(kinds, k)
    ? kinds[k as keyof typeof kinds]
    : ([Wrench, '正在使用工具'] as const)
  let title = e.title || fallback
  if (!e.title) {
    if (e.kind === 'fileChange' && e.changes?.[0])
      title = '正在修改 ' + e.changes[0].path.split(/[\\/]/).at(-1)
    if (e.kind === 'collabAgentToolCall' && /^wait/.test(e.text)) title = '正在等待子代理完成'
    if (e.kind === 'commandExecution' && !e.action) {
      const command = e.text.replace(/^.*?\/(?:ba|z|fi)?sh\s+-\w*c\s+['"]?/, '').trim()
      if (/^git\s+status\b/.test(command)) title = '正在检查工作区状态'
      else if (/^git\s+diff\b/.test(command)) title = '正在对比文件更改'
      else if (/^(?:(?:pnpm|yarn|npm|bun|cargo)\s+(?:run\s+)?test\b|pytest\b)/.test(command))
        title = '正在运行测试'
      else if (/^(?:pnpm|yarn|npm|bun|cargo)\s+(?:run\s+)?build\b/.test(command)) title = '正在构建项目'
    }
  }
  return (
    <>
      <Icon size={15} />
      <Shine title={title} />
    </>
  )
}
function Shine({ title }: { title: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const previous = useRef(title)
  useLayoutEffect(() => {
    const node = ref.current!
    const watch = new IntersectionObserver(([entry]) =>
      node.toggleAttribute('data-visible', entry.isIntersecting),
    )
    watch.observe(node)
    return () => watch.disconnect()
  }, [])
  useLayoutEffect(() => {
    const node = ref.current!
    const old = previous.current
    previous.current = title
    if (
      old === title ||
      title.startsWith(old) ||
      node.closest('[data-motion="false"]') ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return
    node.dataset.outgoing = old
    const timer = window.setTimeout(() => delete node.dataset.outgoing, 170)
    return () => {
      clearTimeout(timer)
      delete node.dataset.outgoing
    }
  }, [title])
  return (
    <span ref={ref} className="pt-shine pt-cadence" title={title} data-label={title}>
      {title}
    </span>
  )
}
function Status({
  title,
  icon: Icon = Sparkles,
  style = '',
  plain = false,
}: {
  title: string
  icon?: typeof Sparkles
  plain?: boolean
  style?: string
}) {
  return (
    <div className={'thread-state pt-work ' + style} role="status">
      {!plain && <Icon size={15} aria-hidden />}
      <Shine title={title} />
    </div>
  )
}
export function StartupStatus({ agent }: { agent: string }) {
  return <Status title={'正在启动 ' + agent} style="pt-starting" />
}
type PhaseProps = {
  room: Room
  agent: string
  starting: boolean
  resuming: boolean
  peer?: Room['lease']
  owner?: string
  transport: number
  device: string
  retry: () => void
  retryModels: () => void
}
// Let consecutive operations hand off without flashing a fallback between them.
function BriefGap() {
  const [settled, settle] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => settle(true), 450)
    return () => clearTimeout(timer)
  }, [])
  return settled ? <Status title="正在思考" plain /> : null
}
// A warm reattach can finish in one paint. A transition from reconnecting
// the device to loading history must not remount or reset this delay.
export function ResumeStatus() {
  const [visible, show] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => show(true), 160)
    return () => clearTimeout(timer)
  }, [])
  return visible ? <Status icon={History} title="正在恢复对话" style="pt-restoring" /> : null
}
export function WorkStatus({
  room: r,
  agent,
  starting,
  resuming,
  peer,
  owner,
  transport,
  device,
  retry,
  retryModels,
}: PhaseProps) {
  const restoring = 'pt-restoring'
  if (peer === 'busy')
    return <Status title={'正在' + (owner ? ' ' + owner + ' ' : '另一台设备') + '上运行'} plain />
  if (r.quietIdle && (resuming || transport || r.modelWait || peer === 'unsupported')) return null
  if (peer === 'unsupported')
    return (
      <div className="thread-state pt-work" role="status">
        暂时无法确认对话状态 <button onClick={retry}>重试</button>
      </div>
    )
  if (peer === 'claiming') return <ResumeStatus />
  if (r.wakeLetter && (!r.loaded || transport))
    return <Status icon={RefreshCw} title={'正在重新连接 ' + agent} />
  if (resuming) return <ResumeStatus />
  if (transport) {
    if (transport < 4)
      return <Status icon={RefreshCw} title={'正在重新连接… ' + transport + '/3'} style={restoring} />
    return (
      <InlineError
        quiet
        className="thread-state pt-work pt-restoring pt-notice"
        message="连接中断，任务可能仍在运行"
        details={
          <SessionDetails
            issue={{ stage: '连接设备' }}
            agent={agent}
            device={device}
            headline="连接中断，任务可能仍在运行"
            reason="无法恢复 SSH 通道"
          />
        }
      >
        <button onClick={retry}>重新连接</button>
      </InlineError>
    )
  }
  if (r.modelWait) {
    if (r.modelWait === 'loading')
      return <Status icon={RefreshCw} title="正在获取模型列表…" style={restoring} />
    return (
      <InlineError
        quiet
        className="thread-state pt-work pt-restoring pt-notice"
        message="暂时无法获取模型列表"
        details={
          <SessionDetails
            issue={{ stage: '获取模型列表' }}
            agent={agent}
            device={device}
            headline="暂时无法获取模型列表"
            reason="会话已建立，尚未收到可用模型"
          />
        }
      >
        {r.modelWait === 'restart' ? (
          <button onClick={retry}>重新连接</button>
        ) : (
          <button onClick={retryModels}>重试</button>
        )}
      </InlineError>
    )
  }
  if (r.stopping) return <Status icon={Square} title="正在停止" />
  if (r.retrying) return <Status icon={RefreshCw} title={r.retrying} />
  if (r.manualCompact === 'pending') {
    const [icon, title] = kinds.contextCompaction
    return <Status icon={icon} title={title} />
  }
  if (r.sending && (r.progress.startsWith('正在上传') || r.progress === '正在传输文件'))
    return <Status icon={Upload} title={r.progress} style={starting ? 'pt-starting' : ''} />
  if (starting && !r.busy) return <StartupStatus agent={agent} />
  if (
    !r.busy ||
    r.approvals.size ||
    (r.control && !r.control.settled) ||
    r.transcript.hasRunningTool(r.turn)
  )
    return null
  const last = r.transcript.latest(r.turn)
  const summary = r.activityTitle
  if (
    last &&
    ((last.status === 'inProgress' && last.kind !== 'reasoning') ||
      (last.kind === 'agentMessage' && last.phase !== 'commentary' && last.text && !summary))
  )
    return null
  if (!summary && last && last.kind !== 'userMessage' && last.kind !== 'reasoning') {
    // Completed commands already have a timeline status. Wait for new
    // reasoning instead of adding a second, generic progress line.
    if (
      ['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'functionCallOutput'].includes(
        last.kind,
      ) ||
      last.action === 'execute'
    )
      return null
    return <BriefGap key={last.id} />
  }
  return <Status plain title={summary || '正在思考'} />
}

// Only this small component repaints once a second. Hidden views unmount it.
export function PersistentStatus({ started }: { started: number }) {
  const [, refresh] = useState(0)
  useEffect(() => {
    const tick = window.setInterval(() => refresh((n) => n + 1), 1000)
    return () => window.clearInterval(tick)
  }, [])
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000))
  const h = Math.floor(seconds / 3600),
    m = Math.floor(seconds / 60) % 60
  return (
    <div className="pt-persistent">
      <InfinityIcon aria-hidden size={17} strokeWidth={2.5} />
      <span>处理中</span>
      <time dateTime={'PT' + seconds + 'S'}>
        {h > 0 ? h + '小时 ' : ''}
        {h || m ? m + '分钟 ' : ''}
        {seconds % 60}秒
      </time>
    </div>
  )
}
