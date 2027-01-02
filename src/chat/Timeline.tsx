import { toolKind, activityLabel, commandSummary } from './toolActivity'
import { isActivity } from './controlStream'
import { ControlCard } from './ControlCard'
import { changesFor } from './changes'
import { RenderGuard, ActivityWindow } from './RenderGuard'
import { CopyButton } from './CopyButton'
import { sections } from './markdown'
import { LinkSource } from './MessageLink'
import { UserMessage } from './Revision'
import { runningLabel, Shine } from './WorkStatus'
import { Arrow, Reveal } from '../Disclosure'
import { Gallery } from './Images'
import { TurnLog, type Entry, type Block } from './turnLog'
import { AgentEvent } from './Agents'
import { Folds } from './viewState'
import {
  createContext,
  useContext,
  useLayoutEffect,
  useEffect,
  useRef,
  useMemo,
  lazy,
  Suspense,
  memo,
  useState,
  type ReactNode,
} from 'react'
import {
  CodeXml,
  FileText,
  GitFork,
  Play,
  TerminalSquare,
  Bot,
  Search,
  Wrench,
  WrapText,
} from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import gfm from 'remark-gfm'
import { Link } from './MessageLink'
import { doiLinks, linkTransform, targetOf } from './links'

import math from 'remark-math'
const Formula = memo(lazy(() => import('./Formula')))
const Syntax = memo(lazy(() => import('./Syntax')))
function duration(ms: number) {
  const s = Math.round(ms / 1000)
  return (
    (s >= 3600 ? Math.floor(s / 3600) + '小时 ' : '') +
    (s >= 60 ? (Math.floor(s / 60) % 60) + '分钟 ' : '') +
    (s % 60) +
    '秒'
  )
}
function Code({ label, children, source }: { label: string; children: ReactNode; source: string }) {
  const [wrap, set] = useState(false)
  const plain = /^(?:纯文本|text|txt|plaintext)$/i.test(label)
  if (label.includes('math-display'))
    return (
      <Suspense fallback={children}>
        <Formula text={source} block />
      </Suspense>
    )
  return (
    <div className="pt-code">
      <div>
        <CodeXml size={16} aria-hidden="true" />
        <span>{plain ? '纯文本' : label}</span>
        <button aria-label="自动换行" aria-pressed={wrap} onClick={() => set(!wrap)}>
          <WrapText size={15} />
        </button>
        <CopyButton value={source} />
      </div>
      <pre style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre' }}>
        {plain ? (
          children
        ) : (
          <Suspense fallback={children}>
            <Syntax source={source} language={label} />
          </Suspense>
        )}
      </pre>
    </div>
  )
}
// Keep mounted code blocks and MathML when only the tail of a reply changes.
// Inline component definitions remount every block, losing selection, wrap
// settings and the user's place inside a scrolled code sample.
const markdownComponents: Components = {
  p: ({ node, children }) => (
    <p
      data-han={
        node?.children.some((child) => child.type === 'text' && /\p{Script=Han}/u.test(child.value)) ||
        undefined
      }
    >
      {children}
    </p>
  ),
  code: ({ children, className }) =>
    className?.includes('math-inline') ? (
      <Suspense fallback={children}>
        <Formula text={String(children)} />
      </Suspense>
    ) : (
      <code>{children}</code>
    ),
  img: ({ alt, src }) => <Link href={typeof src === 'string' ? src : undefined}>{alt || '图片'}</Link>,
  pre: ({ node, children }) => {
    const code = node?.children[0]
    const raw = code?.type === 'element' ? code.children[0] : null
    return (
      <Code
        source={raw?.type === 'text' ? raw.value : ''}
        label={
          code?.type === 'element'
            ? String(code.properties.className || '').replace('language-', '') || '纯文本'
            : '纯文本'
        }
      >
        {children}
      </Code>
    )
  },
  a: ({ href, children, node }) => {
    const image = node?.children.find((n) => n.type === 'element' && n.tagName === 'img')
    return (
      <Link href={href}>
        {image?.type === 'element' ? String(image.properties.alt || '图片') : children}
      </Link>
    )
  },
  table: ({ children }) => <DataTable>{children}</DataTable>,
}
function DataTable({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLTableElement>(null)
  return (
    <div className="pt-table">
      <div className="pt-table-actions">
        <CopyButton
          label="复制表格"
          value={() =>
            Array.from(ref.current?.rows ?? [], (row) =>
              Array.from(row.cells, (cell) => (cell.innerText || '').replace(/[\r\n\t]+/g, ' ')).join(
                '\t',
              ),
            ).join('\n')
          }
        />
      </div>
      <div className="pt-table-scroll">
        <table ref={ref}>{children}</table>
      </div>
    </div>
  )
}

const plugins = [gfm, math, doiLinks]
const MarkdownPart = memo(function MarkdownPart({ text }: { text: string }) {
  return (
    <Markdown urlTransform={linkTransform} remarkPlugins={plugins} components={markdownComponents}>
      {text}
    </Markdown>
  )
})
const Answer = memo(function Answer({ text }: { text: string }) {
  return (
    <article>
      {sections(text).map((part, i) => (
        <MarkdownPart key={i} text={part} />
      ))}
    </article>
  )
})
const labels: Record<string, string> = {
  contextCompaction: '已压缩上下文',
  commandExecution: '已运行',
  fileChange: '文件更改',
  webSearch: '搜索网页',
  mcpToolCall: '工具',
  dynamicToolCall: '工具',
  functionCallOutput: '工具结果',
  imageView: '查看图片',
  plan: '执行计划',
  reasoning: '思考摘要',
}
function Fold({
  fold,
  file,
  title,
  children,
  initial = false,
  items,
}: {
  items?: Entry[]
  fold: string
  file?: ReactNode
  title: ReactNode
  children: ReactNode
  initial?: boolean
}) {
  const state = useContext(Folds)
  const key = JSON.stringify([state?.room, fold])
  const [expanded, set] = useState(
    () =>
      state?.view.isOpen(key) ??
      (items?.some((e) => state?.view.isOpen(JSON.stringify([state.room, 'tool:' + e.id]))) || initial),
  )
  const id = items ? undefined : fold.slice(fold.indexOf(':') + 1)
  const open = expanded || !!(state?.hit && (id === state.hit || items?.some((e) => e.id === state.hit)))
  return (
    <div className="pt-fold" data-file={file ? true : undefined} data-message={id}>
      <button
        aria-expanded={open}
        onClick={() => {
          state?.view.toggle(key, !open)
          set(!open)
        }}
      >
        {title}
        <Arrow open={open} />
      </button>
      {file}
      <Reveal open={open}>
        <ActivityWindow>{children}</ActivityWindow>
      </Reveal>
    </div>
  )
}
function changedFileUrl(path: string) {
  try {
    // A tool supplies a literal file name, including any #, ? or :12 suffix.
    const href = encodeURIComponent(path)
    const target = targetOf(href)
    return target?.kind === 'file' && target.value === path ? href : undefined
  } catch {
    // A split Unicode sequence from a truncated path can still be shown as text.
    return undefined
  }
}
function Stats({ lines, net }: { lines?: { add: number; remove: number }; net?: boolean }) {
  return lines ? (
    <small className="pt-lines" data-hint={net ? '本轮最终更改行数' : '各次更改累计行数'}>
      <span>+{lines.add}</span>
      <span>−{lines.remove}</span>
    </small>
  ) : null
}
function ChangedFiles({ items, initial }: { items: Entry[]; initial?: boolean }) {
  const net = items[0]?.kind === 'turnDiff'
  const { files, lines } = changesFor(items)
  const source = new Map(items.flatMap((e) => e.changes?.map((c) => [c, e.id] as const) ?? []))
  if (!files.length) return null
  const content = (
    <div className="pt-changes">
      {files.map(({ path, lines, changes }) => {
        const href = changedFileUrl(path)
        return (
          <section key={path}>
            <div className="pt-change-row">
              {href ? <Link href={href}>{path}</Link> : <code>{path}</code>}
              <CopyButton value={path} label="复制路径" />
              <Stats lines={lines} net={net} />
            </div>
            {changes.map((change, index) => (
              <div data-message={source.get(change)} key={index}>
                {change.diff && (
                  <Code label="diff" source={change.diff}>
                    {change.diff}
                  </Code>
                )}
              </div>
            ))}
          </section>
        )
      })}
    </div>
  )
  if (initial === undefined) return content
  return (
    <Fold
      fold={'changes:' + items[0].id}
      items={items}
      initial={initial}
      title={
        <>
          <FileText size={15} />
          <span>已修改 {files.length} 个文件</span>
          <Stats lines={lines} net={net} />
        </>
      }
    >
      {content}
    </Fold>
  )
}
export const AwaitingApproval = createContext<readonly string[]>([])
function Tool(props: { e: Entry; inspect: (id: string) => void }) {
  return (
    <RenderGuard label="工具详情">
      <ToolDetail {...props} />
    </RenderGuard>
  )
}
function ToolDetail({ e, inspect }: { e: Entry; inspect: (id: string) => void }) {
  const waiting = useContext(AwaitingApproval).includes(e.id)
  if (waiting && e.kind === 'commandExecution') return null
  const shell = e.kind === 'commandExecution',
    failed = e.status === 'failed' || !!e.exitCode,
    running = e.status === 'inProgress'
  if (e.kind === 'fileChange' && e.status === 'completed' && e.changes?.length)
    return <ChangedFiles items={[e]} />
  if (e.kind === 'plan')
    return (
      <Fold fold={'plan:' + e.id} title="执行计划" initial>
        <Answer text={e.text} />
      </Fold>
    )
  if (e.delegated) return <Delivered e={e} />
  if (e.children?.length)
    return (
      <AgentEvent
        ids={e.children}
        action={e.text}
        interrupted={e.status === 'interrupted' || e.status === 'cancelled'}
        detail={e.output}
        inspect={inspect}
        failed={failed}
        running={running}
      />
    )
  const activity = activityLabel(e)
  const path = activity && 'path' in activity && activity.path
  const href = path && changedFileUrl(path)
  const file =
    href && activity && 'filename' in activity && activity.filename ? (
      <Link href={href}>{activity.filename}</Link>
    ) : undefined
  const Icon =
    activity?.Icon ??
    (shell
      ? TerminalSquare
      : e.children
        ? Bot
        : e.kind === 'fileChange'
          ? FileText
          : e.kind === 'webSearch'
            ? Search
            : Wrench)
  const summaryText = shell ? commandSummary(e.text) : e.text
  const label = shell
    ? e.status === 'declined'
      ? '已拒绝执行'
      : e.durationMs && e.durationMs >= 1000
        ? '已在 ' + Math.round(e.durationMs / 1000) + 's 内运行'
        : e.action === 'read'
          ? '已读取'
          : labels[e.kind]
    : labels[e.kind]
  const title =
    e.kind === 'automaticApprovalReview'
      ? {
          approved: '自动审批已通过',
          denied: '自动审批已拒绝',
          timedOut: '自动审批超时',
          aborted: '自动审批已取消',
        }[e.status || ''] || '正在自动审批'
      : e.kind === 'contextCompaction' && failed
        ? '压缩未完成'
        : e.kind === 'contextCompaction' && e.status === 'interrupted'
          ? '压缩已停止'
          : (activity?.title ??
            (shell && failed && e.status !== 'declined'
              ? e.text
                ? '命令执行失败（' + summaryText + '）'
                : '命令执行未成功'
              : [label, e.kind !== 'contextCompaction' && summaryText].filter(Boolean).join(' ')))
  if (
    (!shell || !e.text) &&
    !e.output &&
    !e.expandOutput &&
    !e.toolInput &&
    !e.stdin &&
    !e.changes?.length &&
    !e.prompts?.length
  ) {
    return (
      <div className="pt-tool-summary" data-message={e.id}>
        {running ? (
          runningLabel(e)
        ) : file ? (
          <>
            <Icon size={15} />
            <span>
              {activity?.verb} {file}
            </span>
          </>
        ) : (
          <>
            <Icon size={15} />
            <span>{title ?? '已完成'}</span>
          </>
        )}
      </div>
    )
  }
  return (
    <Fold
      fold={'tool:' + e.id}
      file={file}
      title={
        file ? (
          <>
            <Icon size={15} />
            <span>{activity?.verb}</span>
          </>
        ) : (
          <>
            {running ? (
              runningLabel(e)
            ) : (
              <>
                <Icon size={15} />
                <span>{title}</span>
              </>
            )}
          </>
        )
      }
    >
      {shell || e.kind === 'mcpToolCall' ? (
        <ToolOutput e={e} />
      ) : e.kind === 'fileChange' && e.changes?.length ? (
        <div className="pt-patch">
          {e.changes.map((c, i) => (
            <Code key={i} label={c.path} source={c.diff}>
              {c.diff}
            </Code>
          ))}
        </div>
      ) : e.kind === 'fileChange' && e.output ? (
        <Code label="diff" source={e.output}>
          {e.output}
        </Code>
      ) : (
        <pre>{[e.toolInput, e.output].filter(Boolean).join('\n\n') || e.text}</pre>
      )}
    </Fold>
  )
}
function ToolOutput({ e }: { e: Entry }) {
  const load = useContext(Folds)?.output
  const [value, set] = useState<Awaited<ReturnType<NonNullable<typeof load>>>>()
  const [attempt, retry] = useState(0)
  const fetch = !!e.expandOutput && !!load && !e.replayed
  useEffect(() => {
    if (!fetch || !load) return
    let live = true
    set(undefined)
    void load(e).then((result) => {
      if (live) set(result)
    })
    return () => {
      live = false
    }
  }, [fetch, load, e, attempt])
  const again = fetch && value === 'failed' && (
    <button onClick={() => retry((x) => x + 1)}>重新读取输出</button>
  )
  if (e.kind === 'mcpToolCall')
    return (
      <>
        {(e.toolInput || e.output) && <pre>{[e.toolInput, e.output].filter(Boolean).join('\n\n')}</pre>}
        {again}
      </>
    )
  const failed = e.status === 'failed' || !!e.exitCode
  const result = shellOutput(e)
  return (
    <div className="pt-shell">
      <CommandLine command={e.text} input={e.stdin} args={e.toolInput} />
      {result && <CommandResult text={result} />}
      <footer>
        {again}
        {e.status === 'declined'
          ? '已拒绝'
          : e.status === 'interrupted' || e.status === 'cancelled'
            ? '已停止'
            : e.status === 'inProgress' || again
              ? null
              : failed
                ? e.exitCode == null
                  ? '失败'
                  : '退出码 ' + e.exitCode
                : e.exitCode === 0 || e.status === 'completed'
                  ? '成功'
                  : '退出码未知'}
      </footer>
    </div>
  )
}

function CommandLine({ command, input, args }: { command: string; input?: string; args?: string }) {
  const line = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  useLayoutEffect(() => {
    const el = line.current!
    if (expanded) return
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [command, input, args, expanded])
  return (
    <div className="pt-command">
      <div
        ref={line}
        data-expanded={expanded || undefined}
        {...(overflow && !expanded
          ? {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': false,
              onClick: () => setExpanded(true),
              onKeyDown: (ev: React.KeyboardEvent) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  setExpanded(true)
                }
              },
            }
          : {})}
      >
        <span>$ </span>
        {command}
        {args && '\n' + args}
        {input && '\n$ ' + input.trimEnd().split('\n').join('\n$ ')}
      </div>
      <CopyButton value={command} label="复制命令" />
    </div>
  )
}

function CommandResult({ text }: { text: string }) {
  const pane = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    const el = pane.current!
    const fade = () => {
      // In a reverse flex scroller the tail is zero and the top is negative.
      const distance = Math.max(0, -el.scrollTop)
      el.style.setProperty(
        '--fade-top',
        Math.min(32, Math.max(0, el.scrollHeight - el.clientHeight - distance)) + 'px',
      )
      el.style.setProperty('--fade-bottom', Math.min(32, distance) + 'px')
    }
    const observer = new ResizeObserver(fade)
    observer.observe(el)
    observer.observe(el.firstElementChild!)
    el.addEventListener('scroll', fade, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', fade)
    }
  }, [])
  return (
    <div className="pt-command-result">
      <pre ref={pane}>
        <span>{text}</span>
      </pre>
      <CopyButton value={text} label="复制输出" />
    </div>
  )
}
function Process({
  list,
  inspect,
  finish,
}: {
  list: Entry[]
  inspect: (id: string) => void
  finish?: { durationMs?: number }
}) {
  const phase = list[0].action === 'update_running_summary' ? list[0] : undefined
  const steps = phase ? list.slice(1) : list
  if (!steps.length) return null
  const body = steps.map((e) => {
    return <Tool key={e.id} e={e} inspect={inspect} />
  })
  if (list.length < 2) return body
  const live = [...steps].reverse().find((e) => e.status === 'inProgress')
  const { Icon, summary: fallback } = receipt(steps, !!live)
  let title = fallback
  if (phase?.toolInput) {
    try {
      const { summary, past, labels } = JSON.parse(phase.toolInput)
      const label = Array.isArray(labels)
        ? [labels[live ? 0 : 1], labels[2]].filter(Boolean).join(' ')
        : live
          ? summary
          : (past ?? summary)
      if (typeof label === 'string' && label.trim()) title = label.trim()
    } catch {}
  }
  const durationMs = finish?.durationMs
  return (
    <Fold
      fold={'work:' + list[0].id}
      items={list}
      title={
        <>
          <Icon size={15} />
          {live ? (
            <Shine title={title} />
          ) : (
            <span data-hint={durationMs ? '用时 ' + duration(durationMs) : undefined}>{title}</span>
          )}
        </>
      }
    >
      <div className="pt-run">{body}</div>
    </Fold>
  )
}
type TimelineProps = {
  resume?: () => void
  fork?: (turn: string | null, item?: Entry) => void
  previous?: string | null
  more?: boolean
  inspect: (id: string) => void
  append?: (text: string) => void
}
// Only unwrap a complete provider envelope with a matching structured exit code.
function shellOutput(e: Entry) {
  if (e.exitCode == null || !e.output) return e.output
  const match =
    /^\s*\x60{3}(?:text|shell|sh)?[ \t]*\r?\n(?:\s*\r?\n)*Exit code (-?\d+)\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/i.exec(
      e.output,
    )
  return match && Number(match[1]) === e.exitCode ? match[2] : e.output
}
function receipt(entries: Entry[], running: boolean) {
  const counts = new Map<string, number>()
  for (const e of entries) {
    const kind = toolKind(e)
    const action =
      kind === 'transfer'
        ? '传输 # 次文件'
        : kind === 'browser'
          ? '操作浏览器 # 次'
          : kind === 'desktop'
            ? '操作电脑 # 次'
            : kind === 'chat'
              ? '查阅对话 # 次'
              : kind === 'remote' ||
                  (!kind &&
                    e.kind === 'commandExecution' &&
                    !['read', 'search', 'listFiles'].includes(e.action ?? ''))
                ? '运行 # 条命令'
                : kind === 'read' || e.action === 'read'
                  ? '读取 # 个文件'
                  : e.action === 'search' || e.kind === 'webSearch'
                    ? '搜索 # 次'
                    : e.action === 'listFiles'
                      ? '浏览 # 个目录'
                      : '执行 # 项操作'
    counts.set(action, (counts.get(action) ?? 0) + 1)
  }
  const Icon =
    counts.size === 1 && counts.has('运行 # 条命令')
      ? TerminalSquare
      : counts.has('搜索 # 次')
        ? Search
        : (activityLabel(entries[0])?.Icon ?? Wrench)
  const summary =
    (running ? '正在' : '已') +
    [...counts].map(([label, count]) => label.replace('#', String(count))).join('，')
  return { Icon, summary }
}
function Delivered({ e }: { e: Entry }) {
  const { openChat } = useContext(LinkSource)
  return (
    <div className="pt-delivery">
      <Bot size={15} />
      <div>
        {e.origin ? (
          <button
            className="pt-note-source"
            onClick={() => openChat?.(e.origin!.source)}
            data-hint="打开来源对话"
          >
            来自「{e.origin.title}」
          </button>
        ) : (
          <small>收到消息</small>
        )}
        <div>{e.output || e.text}</div>
      </div>
    </div>
  )
}
function Turn({ items, inspect, append, fork, previous, resume }: TimelineProps & { items: Entry[] }) {
  const end = items.find((e) => e.kind === 'turnEnd')
  const done = end?.status === 'completed'
  const firstQuestion = items.find((e) => e.kind === 'userMessage')
  const lastAnswer = [...items]
    .reverse()
    .find(
      (e) =>
        e.kind === 'agentMessage' &&
        e.phase !== 'commentary' &&
        e.phase !== 'partial_answer' &&
        e.text.trim(),
    )
  const boundary = done
    ? end.turnId
    : !end && lastAnswer?.replayed
      ? firstQuestion?.turnId || firstQuestion?.id
      : undefined
  const branch = boundary && fork ? () => fork(boundary) : undefined
  const touched = useRef(false)
  const prev = useRef(done)
  const finishing = done && !prev.current
  useLayoutEffect(() => {
    prev.current = done
  }, [done])
  const net = items.find((e) => e.kind === 'turnDiff')
  const changes: Entry[] = net ? [net] : []
  const attached = new Set(items.flatMap((e) => (isActivity(e) ? e.control!.attached : [])))
  const parts: ReactNode[] = []
  let work: Entry[] = []
  function flush(collapse: boolean) {
    if (!work.length) return
    parts.push(
      <Process
        key={'work:' + work[0].id}
        list={work}
        inspect={inspect}
        finish={collapse && done ? { durationMs: end.durationMs } : undefined}
      />,
    )
    work = []
  }
  for (const e of items) {
    if (e.kind === 'turnEnd' || e.kind === 'turnDiff' || attached.has(e.id)) continue
    if (e.kind === 'modelRerouted') {
      flush(false)
      parts.push(
        <div className="thread-state" key={e.id}>
          本轮改用 {e.text}
        </div>,
      )
      continue
    }
    if (e.control && isActivity(e)) {
      flush(true)
      const linked = items.filter((row) => e.control!.attached.includes(row.id))
      parts.push(
        <RenderGuard key={e.id} label="操作预览">
          <ControlCard group={e.control}>
            {!!linked.length && <Process list={linked} inspect={inspect} />}
          </ControlCard>
        </RenderGuard>,
      )
      continue
    }
    if (done && e.kind === 'fileChange' && e.status === 'completed' && e.changes?.length) {
      // The final turn diff supersedes per-tool patches, including a
      // deliberately empty snapshot after the edit was reverted.
      if (!net) changes.push(e)
      continue
    }
    if (e.kind === 'userMessage') {
      flush(false)
      if (e.origin) {
        parts.push(<Delivered key={e.id} e={e} />)
        continue
      }
      parts.push(
        <UserMessage
          key={e.id}
          item={e}
          first={e === firstQuestion && !!end && !!e.turnId}
          editBranch={
            e === firstQuestion && fork && boundary
              ? () => fork(previous === undefined ? 'before:' + boundary : previous, e)
              : undefined
          }
        />,
      )
    } else if (e.kind === 'imageGeneration' && e.images?.length) {
      flush(true)
      parts.push(<Gallery key={e.id} pictures={e.images} />)
    } else if (e.kind === 'agentMessage') {
      flush(e.phase !== 'partial_answer')
      parts.push(
        <div key={e.id} className="pt-response" data-message={e.id}>
          <Answer text={e.text} />
          {e === lastAnswer && (end || !e.turnId) && (
            <div className="pt-message-actions">
              <CopyButton value={e.text} />
              {branch && (
                <button
                  type="button"
                  aria-label="从本轮创建分支"
                  data-hint="从本轮创建分支"
                  onClick={branch}
                >
                  <GitFork size={14} />
                </button>
              )}
              {end?.completedAt != null && (
                <time>
                  {new Date(end.completedAt * 1000).toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })}
                </time>
              )}
            </div>
          )}
        </div>,
      )
      e.prompts?.forEach((prompt, n) =>
        parts.push(
          <div className="pt-prompt" key={e.id + '-' + n}>
            <p>{prompt.title}</p>
            {prompt.options?.map((option) => (
              <button
                disabled={!append}
                key={option}
                onClick={() => append?.(prompt.title + ' ' + option)}
              >
                {option}
              </button>
            ))}
          </div>,
        ),
      )
    } else if (e.action === 'update_running_summary') {
      flush(false)
      work.push(e)
    } else if (
      ['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'functionCallOutput'].includes(
        e.kind,
      ) &&
      !e.children?.length &&
      !e.prompts?.length &&
      !e.delegated
    )
      work.push(e)
    else {
      flush(false)
      parts.push(<Tool key={e.id} e={e} inspect={inspect} />)
    }
  }
  flush(!!net)
  return (
    <div
      className="pt-turn"
      data-finishing={finishing || undefined}
      data-pt-turn={items[0]?.turnId || items[0]?.id}
      onClickCapture={(ev) => {
        if (!end && (ev.target as HTMLElement).closest('.pt-fold button')) touched.current = true
      }}
    >
      {parts}
      {!!changes.length && (
        <RenderGuard label="文件更改">
          <ChangedFiles items={changes} initial={touched.current} />
        </RenderGuard>
      )}
      {end && !done && (
        <div className="thread-state">
          {end.text === '回复已中断' ? end.text : end.status === 'failed' ? '执行失败' : '已停止'}
          {end.status === 'interrupted' && !!end.durationMs && ' · 运行了 ' + duration(end.durationMs)}
          {resume && end.status === 'interrupted' && (
            <button className="pt-continue" onClick={resume}>
              <Play size={12} />
              继续
            </button>
          )}
        </div>
      )}
    </div>
  )
}
// Subagent previews are read-only snapshots, with no nested agent links.
export function SummaryTimeline({ log, inspect }: { log: TurnLog; inspect: (id: string) => void }) {
  return <Timeline entries={log.blocks} inspect={inspect} />
}

// Keep the React element (and its disclosure state) for every unchanged
// turn. A different boundary or capability invalidates only that cache.
export function ProviderChange({ agent }: { agent: string }) {
  return (
    <div className="pt-provider-change" role="separator">
      <span>由 {agent} 继续</span>
    </div>
  )
}

export function Timeline({
  entries,
  inspect,
  append,
  fork,
  more,
  resume,
}: TimelineProps & { entries: Block[] }) {
  const handlers = useRef({ inspect, append, fork, resume })
  handlers.current = { inspect, append, fork, resume }
  const writable = !!append,
    canResume = !!resume,
    canFork = !!fork
  const cache = useMemo(
    () =>
      new WeakMap<
        Block,
        { before?: string | null; change?: string; resumable: boolean; node: ReactNode }
      >(),
    [writable, canFork],
  )
  return useMemo(() => {
    let previous: string | null | undefined = more ? undefined : null
    return entries.map((block, i) => {
      const prev = entries[i - 1]?.items[0],
        first = block.items[0]
      const change =
        prev &&
        first?.agent &&
        (prev.runtime !== first.runtime || (prev.agent && first.agent !== prev.agent))
          ? first.agent
          : undefined
      const before = previous
      previous =
        block.completed ??
        (block.items.some((e) => e.kind === 'agentMessage' && e.replayed) &&
        block.items.some((e) => e.kind === 'userMessage')
          ? block.id
          : undefined)
      const resumable = canResume && i === entries.length - 1
      const cached = cache.get(block)
      if (
        cached &&
        cached.before === before &&
        cached.change === change &&
        cached.resumable === resumable
      )
        return cached.node
      const node = (
        <RenderGuard
          key={block.id}
          label="本轮消息"
          text={() =>
            block.items
              .filter(
                (e) => ['userMessage', 'agentMessage'].includes(e.kind) && typeof e.text === 'string',
              )
              .map((e) => e.text)
              .join('\n\n')
          }
        >
          {change && <ProviderChange agent={change} />}
          <Turn
            items={block.items}
            previous={before}
            resume={resumable ? () => handlers.current.resume?.() : undefined}
            inspect={(id) => handlers.current.inspect(id)}
            fork={canFork ? (turn, text) => handlers.current.fork?.(turn, text) : undefined}
            append={writable ? (v) => handlers.current.append?.(v) : undefined}
          />
        </RenderGuard>
      )
      cache.set(block, { before, change, resumable, node })
      return node
    })
  }, [entries, writable, canFork, canResume, more, cache])
}
