import { toolKind, activityLabel } from './toolActivity'
import { isActivity } from './controlStream'
import { ControlCard } from './ControlCard'
import { changesFor, lineCounts } from './changes'
import { RenderGuard, ActivityWindow } from './RenderGuard'
import { CopyButton } from './CopyButton'
import { sections } from './markdown'
import { LinkSource } from './MessageLink'
import { UserMessage } from './Revision'
import { runningLabel } from './WorkStatus'
import { Arrow, Reveal } from '../Disclosure'
import { Gallery } from './Images'
import { TurnLog, type Entry, type Block } from './turnLog'
import { AgentEvent } from './Agents'
import { Folds } from './viewState'
import {
  createContext,
  useContext,
  useLayoutEffect,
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
  Check,
  FileText,
  GitFork,
  Play,
  TerminalSquare,
  Bot,
  Search,
  Wrench,
  WrapText,
  X,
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
  title,
  children,
  initial = false,
  items,
}: {
  items?: Entry[]
  fold: string
  title: ReactNode
  children: ReactNode
  initial?: boolean
}) {
  const state = useContext(Folds)
  const key = JSON.stringify([state?.room, fold])
  const [expanded, set] = useState(() => state?.view.isOpen(key) ?? initial)
  const id = items ? undefined : fold.slice(fold.indexOf(':') + 1)
  const open = expanded || !!(state?.hit && (id === state.hit || items?.some((e) => e.id === state.hit)))
  return (
    <div className="pt-fold" data-message={id}>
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
function ChangedFiles({ entry }: { entry: Entry }) {
  return (
    <div className="pt-changes">
      {entry.changes?.map(({ path, diff, truncated }, i) => {
        const href = changedFileUrl(path)
        const lines = lineCounts({ path, diff, truncated })
        return (
          <section key={i}>
            <div className="pt-change-row">
              {href ? <Link href={href}>{path}</Link> : <code>{path}</code>}
              <CopyButton value={path} label="复制路径" />
              <Stats lines={lines} />
            </div>
            {diff && (
              <Code label="diff" source={diff}>
                {diff}
              </Code>
            )}
            {truncated && <small>更改较长，部分内容已省略</small>}
          </section>
        )
      })}
    </div>
  )
}
function Stats({ lines, net }: { lines?: { add: number; remove: number }; net?: boolean }) {
  return lines ? (
    <small className="pt-lines" title={net ? '本轮最终更改行数' : '各次更改累计行数'}>
      <span>+{lines.add}</span>
      <span>−{lines.remove}</span>
    </small>
  ) : null
}
function ChangeSummary({ items, initial }: { items: Entry[]; initial: boolean }) {
  const net = items[0]?.kind === 'turnDiff'
  const { files, lines } = changesFor(items)
  const source = new Map(items.flatMap((e) => e.changes?.map((c) => [c, e.id] as const) ?? []))
  if (!files.length) return null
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
                  {change.truncated && <small>更改较长，部分内容已省略</small>}
                </div>
              ))}
            </section>
          )
        })}
      </div>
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
    return (
      <div data-message={e.id}>
        <ChangedFiles entry={e} />
      </div>
    )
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
    e.kind === 'contextCompaction' && failed
      ? '压缩未完成'
      : e.kind === 'contextCompaction' && e.status === 'interrupted'
        ? '压缩已停止'
        : (activity?.title ??
          (shell && failed && e.status !== 'declined'
            ? e.text
              ? '命令执行失败（' + e.text + '）'
              : '命令执行未成功'
            : [label, e.kind !== 'contextCompaction' && e.text].filter(Boolean).join(' ')))
  return (
    <Fold
      fold={'tool:' + e.id}
      title={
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
      }
    >
      {shell ? (
        <div className="pt-shell">
          <div>
            Shell
            <CopyButton value={e.text} />
          </div>
          <pre>
            $ {e.text}
            {e.truncated ? '\n…' : ''}
            {'\n'}
            {shellOutput(e)}
          </pre>
          <footer>
            {failed ? (
              <>
                <X size={14} />
                {e.exitCode == null ? '失败' : '退出码 ' + e.exitCode}
              </>
            ) : running ? (
              '运行中'
            ) : e.status === 'completed' ? (
              <>
                <Check size={14} />
                成功
              </>
            ) : e.status === 'declined' ? (
              '已拒绝'
            ) : e.status === 'interrupted' ? (
              '已停止'
            ) : (
              e.status
            )}
          </footer>
        </div>
      ) : e.kind === 'fileChange' && e.output ? (
        <Code label="diff" source={e.output}>
          {e.output}
        </Code>
      ) : (
        <pre>{e.output || e.text}</pre>
      )}
    </Fold>
  )
}
function Process({ list, inspect }: { list: Entry[]; inspect: (id: string) => void }) {
  const runs: Entry[][] = []
  for (const e of list) {
    const group = runs.at(-1)
    if (
      group &&
      (e.kind === 'commandExecution' ||
        !!toolKind(e) ||
        (e.kind === 'imageView' && !!e.images && !!group[0].images)) &&
      group[0].kind === e.kind &&
      toolKind(group[0]) === toolKind(e)
    )
      group.push(e)
    else runs.push([e])
  }
  return runs.map((run) => {
    const e = run[0]
    const activity = activityLabel(e, run)
    const GroupIcon = activity?.Icon ?? TerminalSquare
    const running = run.some((t) => t.status === 'inProgress')
    if (e.kind === 'imageView' && e.images?.length) {
      const pictures = run.flatMap((row) => row.images || [])
      return (
        <Fold
          fold={'images:' + e.id}
          key={e.id}
          title={
            <>
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.05"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5.1 5.3 5.4 3.5Q5.7 1 8.1 1.4L12.7 2.1Q15 2.5 14.7 4.8L14 9.1Q13.7 11.3 11.6 11.1" />
                <g transform="rotate(-9 6.3 9.9)">
                  <rect x="1.4" y="5.1" width="9.8" height="9.2" rx="2.2" />
                  <path d="M1.6 12.1 4 10.1Q4.8 9.4 5.7 10.1L10.2 13.8" />
                  <circle cx="8.1" cy="8.2" r=".72" />
                </g>
              </svg>
              已查看 {pictures.length} 张图像
            </>
          }
        >
          <div className="pt-run pt-image-run">
            <Gallery pictures={pictures} />
          </div>
        </Fold>
      )
    }
    return e.kind === 'agentMessage' ? (
      <div data-message={e.id} key={e.id}>
        <Answer text={e.text} />
      </div>
    ) : run.length === 1 ? (
      <Tool key={e.id} e={e} inspect={inspect} />
    ) : (
      <Fold
        fold={'run:' + e.id}
        items={run}
        key={e.id}
        title={
          <>
            <GroupIcon size={15} />
            <span className={running ? 'pt-shine' : ''}>
              {activity?.title ?? (running ? '正在执行' : '已运行') + ' ' + run.length + ' 条命令'}
            </span>
          </>
        }
      >
        <div className="pt-run">
          {run.map((t) => (
            <Tool key={t.id} e={t} inspect={inspect} />
          ))}
        </div>
      </Fold>
    )
  })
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
export function shellOutput(e: Entry) {
  if (e.exitCode == null || !e.output) return e.output
  const match =
    /^\s*\x60{3}(?:text|shell|sh)?[ \t]*\r?\n(?:\s*\r?\n)*Exit code (-?\d+)\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/i.exec(
      e.output,
    )
  return match && Number(match[1]) === e.exitCode ? match[2] : e.output
}
function receipt(entries: Entry[], ms?: number) {
  const actionsTaken = [...new Set(entries.map((e) => activityLabel(e)?.title).filter(Boolean))]
  entries = entries.filter((e) => !toolKind(e))
  const commands = entries.filter((e) => e.kind === 'commandExecution' && e.action !== 'read').length
  const reads = entries.filter((e) => e.kind === 'commandExecution' && e.action === 'read').length
  const files = new Set(
    entries
      .filter((e) => e.kind === 'fileChange' && e.status === 'completed')
      .flatMap((e) => e.changes?.map((c) => c.path) ?? e.text.split('\n').filter(Boolean)),
  ).size
  const actions = [
    commands && '运行 ' + commands + ' 条命令',
    reads && '读取 ' + reads + ' 个文件',
    files && '修改 ' + files + ' 个文件',
  ]
    .filter(Boolean)
    .join('，')
  const elapsed = ms != null && ms >= 1000 ? '用时 ' + duration(ms) : ''
  return [...actionsTaken, actions && '已' + actions].filter(Boolean).join('，') || elapsed || '工作过程'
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
            title="打开来源对话"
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
    .find((e) => e.kind === 'agentMessage' && e.phase !== 'commentary')
  // ACP streams often interleave unlabelled progress notes and tools.
  // Only a later final reply in the same completed exchange can fold them.
  const progress = new Set<string>()
  if (done && lastAnswer?.text) {
    let tool = false
    for (let i = items.indexOf(lastAnswer) - 1; i >= 0; i--) {
      const row = items[i]
      if (row.kind === 'userMessage' || row.prompts?.length || row.phase === 'final_answer') break
      if (row.kind === 'agentMessage') {
        if (!row.phase && tool && !row.images?.length) progress.add(row.id)
      } else if (row.kind !== 'turnEnd' && row.kind !== 'reasoning') tool = true
    }
  }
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
    const key = 'work:' + work[0].id
    const body =
      collapse &&
      done &&
      work.length > 1 &&
      work.every((e) => e.kind === 'commandExecution' && !toolKind(e)) ? (
        <div key={key} className="pt-run">
          {work.map((e) => (
            <Tool key={e.id} e={e} inspect={inspect} />
          ))}
        </div>
      ) : (
        <Process key={key} list={work} inspect={inspect} />
      )
    parts.push(
      collapse && done && !work.every((e) => e.kind === 'imageView' && e.images?.length) ? (
        <Fold
          fold={key}
          items={work}
          key={key}
          initial={touched.current}
          title={
            <span title={end.durationMs ? '用时 ' + duration(end.durationMs) : undefined}>
              {receipt(net ? work.filter((e) => e.kind !== 'fileChange') : work, end.durationMs)}
            </span>
          }
        >
          {body}
        </Fold>
      ) : (
        body
      ),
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
      if (!net) {
        changes.push(e)
        continue
      }
      work.push(e)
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
    } else if (
      e.kind === 'agentMessage' &&
      !progress.has(e.id) &&
      (e.phase !== 'commentary' || e.prompts?.length)
    ) {
      flush(e.phase !== 'partial_answer')
      parts.push(
        <div key={e.id} className="pt-response" data-message={e.id}>
          <Answer text={e.text} />
          {(end || !e.turnId) && e.text && (
            <div className="pt-message-actions">
              <CopyButton value={e.text} />
              {e === lastAnswer && branch && (
                <button
                  type="button"
                  aria-label="从本轮创建分支"
                  title="从本轮创建分支"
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
    } else work.push(e)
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
          <ChangeSummary items={changes} initial={touched.current} />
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
