import { InlineError } from './Feedback'
import { Arrow, Reveal } from './Disclosure'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { onServer, raw } from './routes'
import {
  Ban,
  Copy,
  Globe2,
  MousePointer2,
  SquareTerminal,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleStop,
  CircleX,
  Clock3,
  LoaderCircle,
  Search,
  Send,
  X,
} from 'lucide-react'
import type { Chat } from './types'
import type { Model } from './useWorkspace'
import { actions, type Bridge, type Operation, type Plugin, type Receipt } from './bridge'
import { Choice } from './PluginSettings'
import './operations.css'

const states = {
  success: { label: '成功', Icon: CircleCheck },
  sent: { label: '已发送', Icon: Send },
  closed: { label: '已关闭', Icon: CircleCheck },
  failed: { label: '失败', Icon: CircleX },
  timeout: { label: '超时', Icon: Clock3 },
  stopped: { label: '已停止', Icon: CircleStop },
  denied: { label: '已拒绝', Icon: Ban },
  running: { label: '运行中', Icon: LoaderCircle },
}
type Entry = Receipt | (Operation & { status: 'running'; time: 0; reason?: never; durationMs?: never })
type Page = { items: Receipt[]; next: number | null }
type Props = { b: Bridge; m: Model; id: Plugin; full: boolean; open: () => void }
const choices = {
  '': '全部结果',
  ...Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.label])),
}
const period = 72 * 60 * 60 * 1000
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
function day(time: number) {
  if (!time) return '进行中'
  const date = new Date(time),
    today = new Date()
  if (date.toDateString() === today.toDateString()) return '今天'
  today.setDate(today.getDate() - 1)
  if (date.toDateString() === today.toDateString()) return '昨天'
  return date.getMonth() + 1 + '月' + date.getDate() + '日'
}
function highlight(value: string, needle: string): ReactNode {
  if (!needle) return value
  const i = value.toLowerCase().indexOf(needle.toLowerCase())
  return i < 0 ? (
    value
  ) : (
    <>
      {value.slice(0, i)}
      <mark>{value.slice(i, i + needle.length)}</mark>
      {value.slice(i + needle.length)}
    </>
  )
}
function label(item: Operation) {
  if (item.title === '本机终端请求' || item.title === 'SSH 连接请求') return '旧版终端连接'
  if (item.title) return item.title
  const action = actions[item.tool] || '本机操作'
  if (item.project && ['browser_open', 'desktop_open', 'desktop_focus'].includes(item.tool))
    return (item.tool === 'desktop_focus' ? '切换到 ' : '打开 ') + item.project
  return action
}
function Line({
  item,
  chat,
  b,
  m,
  full,
  term,
  expanded,
  toggle,
}: {
  item: Entry
  chat?: Chat
  b: Bridge
  m: Model
  full: boolean
  term: string
  expanded: boolean
  toggle: () => void
}) {
  const state = states[item.status],
    live = item.status === 'running'
  const title = label(item)
  const terminal = item.tool === 'terminal_connect'
  const Icon = terminal ? SquareTerminal : item.tool.startsWith('browser_') ? Globe2 : MousePointer2
  const server = m.servers.list.find((s) => s.c.device.route === item.route)
  const source = item.from || (server ? m.servers.name(server.id) : m.localDevice.name)
  const project = item.project || m.profile.projects.find((p) => p.id === chat?.projectId)?.name
  const secondary = [source, project || chat?.name].filter(Boolean).join(' · ')
  const when = item.time ? new Date(item.time) : null
  const copyable = terminal && !['交互式终端', '旧版终端连接'].includes(title)
  return (
    <li className="fold-panel operation-item" data-open={expanded}>
      <div className="operation-line">
        <div className="operation-fields">
          <Icon className="op-kind" />
          <button
            type="button"
            className="operation-summary fold-trigger"
            aria-expanded={expanded}
            onClick={toggle}
          >
            <b dir="ltr" className={copyable ? 'op-command' : ''}>
              {highlight(title, term)}
            </b>
            <small data-hint={secondary}>{highlight(secondary, term)}</small>
          </button>
        </div>
        {live ? (
          <button
            className="inline-stop"
            onClick={() => void b.stop(item.id)}
            aria-label={'停止 ' + title}
          >
            停止
          </button>
        ) : (
          when && (
            <time dateTime={when.toISOString()} data-hint={when.toLocaleString()}>
              {!full && day(item.time) !== '今天' ? day(item.time) : timeFormat.format(when)}
            </time>
          )
        )}
        <span
          className="operation-outcome"
          data-result={item.status}
          data-hint={state.label}
          aria-label={state.label}
        >
          <state.Icon className={live ? 'spin' : ''} />
          {state.label}
        </span>
        <Arrow open={expanded} className="operation-more" />
      </div>
      <Reveal open={expanded}>
        <div className="op-details">
          {copyable && (
            <div className="op-code">
              <pre dir="ltr">{item.args?.command || title}</pre>
              <button
                className="icon"
                aria-label="复制命令"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(item.args?.command || title)
                    m.setToast('命令已复制')
                  } catch {
                    m.setToast('复制失败')
                  }
                }}
              >
                <Copy />
              </button>
            </div>
          )}
          <dl>
            {item.args?.cwd && (
              <>
                <dt>工作目录</dt>
                <dd>{item.args.cwd}</dd>
              </>
            )}
            {item.args &&
              Object.keys(item.args).some(
                (k) => !terminal || !['command', 'cwd', 'mode'].includes(k),
              ) && (
                <>
                  <dt>操作参数</dt>
                  <dd>
                    <pre className="op-args" dir="ltr">
                      {highlight(JSON.stringify(item.args, null, 2), term)}
                    </pre>
                  </dd>
                </>
              )}
            <dt>来源</dt>
            <dd>{source}</dd>
            <dt>执行设备</dt>
            <dd>{m.localDevice.name}</dd>
            {chat && (
              <>
                <dt>所属对话</dt>
                <dd>
                  <button onClick={() => m.select(chat.id)}>
                    {chat.name}
                    <ChevronRight size={12} />
                  </button>
                </dd>
              </>
            )}
            {item.durationMs != null && (
              <>
                <dt>执行耗时</dt>
                <dd>
                  {item.durationMs < 100
                    ? item.durationMs + ' 毫秒'
                    : (item.durationMs / 1000).toFixed(2) + ' 秒'}
                </dd>
              </>
            )}
            <dt>执行结果</dt>
            <dd>
              {state.label}
              {item.reason && (
                <span className="operation-reason"> · {highlight(item.reason, term)}</span>
              )}
            </dd>
          </dl>
        </div>
      </Reveal>
    </li>
  )
}

// Consecutive successful operations only. Errors and approvals are always
// individual, as are filtered search hits. No extra data is stored.
function batches(items: Entry[], enabled: boolean) {
  const runs: Entry[][] = []
  for (const row of items) {
    const run = runs.at(-1)
    const prev = run?.at(-1)
    if (
      enabled &&
      run &&
      prev &&
      prev.status === 'success' &&
      row.status === 'success' &&
      row.chatId &&
      row.chatId === prev.chatId &&
      row.route === prev.route &&
      row.from === prev.from &&
      row.project === prev.project &&
      Math.abs(row.time - prev.time) < 60000
    )
      run.push(row)
    else runs.push([row])
  }
  return runs.flatMap((run) => (run.length < 3 ? run.map((item) => [item]) : [run]))
}

function Batch({
  items,
  plugin,
  chat,
  children,
}: {
  items: Entry[]
  plugin: Plugin
  chat?: Chat
  children: ReactNode
}) {
  const [open, toggle] = useState(false)
  const first = items[0]
  const Icon = plugin === 'browser' ? Globe2 : plugin === 'terminal' ? SquareTerminal : MousePointer2
  const title = { terminal: '终端命令', browser: '浏览器操作', desktop: '电脑操作' }[plugin]
  return (
    <li className="fold-panel operation-item" data-open={open}>
      <button
        className="operation-line operation-batch fold-trigger"
        aria-expanded={open}
        onClick={() => toggle(!open)}
      >
        <span className="operation-fields">
          <Icon className="op-kind" />
          <span className="operation-summary">
            <b>
              {title} · {items.length} 次
            </b>
            <small>
              {[first.from, first.project || chat?.name].filter(Boolean).join(' · ') || label(first)}
            </small>
          </span>
        </span>
        <time dateTime={new Date(first.time).toISOString()}>{timeFormat.format(first.time)}</time>
        <span className="operation-outcome" data-result="success">
          <CircleCheck />
          成功
        </span>
        <Arrow open={open} className="operation-more" />
      </button>
      <Reveal open={open}>
        <ul className="operation-steps">{children}</ul>
      </Reveal>
    </li>
  )
}

export function Operations({ id, b, m, full, open }: Props) {
  const root = useRef<HTMLElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [filter, setFilter] = useState('')
  const [composing, setComposing] = useState(false)
  const [expanded, expand] = useState('')
  const [cursors, setCursors] = useState<number[]>([])
  const [page, setPage] = useState<Page>({ items: [], next: null })
  const [pending, setPending] = useState(true)
  const [error, setError] = useState('')
  const [refresh, refreshNow] = useState(0)
  const before = full ? cursors.at(-1) : undefined
  const term = full ? text.trim() : ''
  const status = full ? filter : ''
  const limit = full ? 30 : 3
  const revision = before ? undefined : b.revision[id]
  const reset = () => {
    setText('')
    setFilter('')
    setCursors([])
    expand('')
  }
  useLayoutEffect(() => {
    if (!full) {
      reset()
      return
    }
    expand('')
    const find = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key.toLowerCase() === 'f' &&
        !document.querySelector('.approval')
      ) {
        e.preventDefault()
        input.current?.select()
      }
    }
    window.addEventListener('keydown', find, true)
    return () => window.removeEventListener('keydown', find, true)
  }, [full])
  useLayoutEffect(() => {
    if (full) root.current?.closest('.settings')?.scrollTo(0, 0)
  }, [before, term, status, full])
  useEffect(() => {
    if (composing) return
    let active = true
    setPending(true)
    const fetch = async () => {
      try {
        const tools = term
          ? Object.keys(actions).filter((k) => actions[k].toLowerCase().includes(term.toLowerCase()))
          : []
        const next =
          status === 'running'
            ? { items: [], next: null }
            : await onServer(b.slot)<Page>('plugin_history', {
                plugin: id,
                route: b.route,
                query: { status, text: term, tools, limit, before: before ?? null },
              })
        if (active) {
          setPage(next)
          setError('')
        }
      } catch (e) {
        if (active) setError(String(e))
      } finally {
        if (active) setPending(false)
      }
    }
    // A single query after a burst of typing. Nothing loads when the plugin
    // is closed. The local database returns only the selected page.
    const timer = window.setTimeout(fetch, term ? 95 : 0)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [before, revision, term, status, limit, refresh, id, b.route, composing, m.localDevice.name])
  useEffect(() => {
    if (!page.items.length) return
    const expires = page.items.at(-1)!.time + period
    const midnight = new Date()
    midnight.setHours(24, 0, 0, 0)
    const timer = window.setTimeout(
      () => refreshNow((x) => x + 1),
      Math.max(20, Math.min(midnight.getTime(), expires) - Date.now() + 10),
    )
    return () => clearTimeout(timer)
  }, [page])
  const local = m.localDevice.name
  const running: Entry[] =
    !before && (!status || status === 'running')
      ? b.running
          .filter(
            (item) =>
              item.tool.startsWith(id + '_') &&
              (!term ||
                [label(item), item.project, item.from || local, ...Object.values(item.args ?? {})].some(
                  (s) => s?.toLowerCase().includes(term.toLowerCase()),
                )),
          )
          .map((item) => ({ ...item, status: 'running', time: 0 }))
      : []
  const rows = [...running, ...page.items].slice(0, full ? undefined : limit)
  const groups = new Map<string, Entry[]>()
  for (const row of rows) {
    const date = full ? day(row.time) : ''
    if (!groups.has(date)) groups.set(date, [])
    groups.get(date)!.push(row)
  }
  const search = !!(term || status)
  const byChat = useMemo(() => {
    const result = new Map<string, Chat | undefined>()
    for (const chat of m.profile.chats) {
      if (chat.archived) continue
      const key = raw(chat.id)
      result.set(key, result.has(key) ? undefined : chat)
    }
    return result
  }, [m.profile.chats])
  const draw = (item: Entry) => (
    <Line
      key={item.id}
      {...{ item, b, m, full, term }}
      chat={item.chatId ? byChat.get(raw(item.chatId)) : undefined}
      expanded={expanded === item.id}
      toggle={() => expand(expanded === item.id ? '' : item.id)}
    />
  )
  return (
    <section
      ref={root}
      className={full ? 'recent operation-history' : 'recent'}
      aria-label={full ? '操作记录' : '最近操作'}
    >
      {full ? (
        <>
          <div className="history-title">
            <h2>
              <span>{{ terminal: '终端控制', browser: '浏览器控制', desktop: '电脑控制' }[id]}</span>
              <ChevronRight />
              操作记录
            </h2>
            <span>近 3 天</span>
          </div>
          <div className="activity-tools">
            <div className="activity-search">
              <Search />
              <input
                aria-label="搜索操作记录"
                placeholder={
                  id === 'terminal'
                    ? '搜索命令、设备或项目'
                    : id === 'browser'
                      ? '搜索操作、设备或网站'
                      : '搜索操作、设备或应用'
                }
                value={text}
                ref={input}
                maxLength={160}
                autoComplete="off"
                spellCheck={false}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onChange={(e) => {
                  setText(e.target.value)
                  setCursors([])
                  expand('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && text && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.stopPropagation()
                    setText('')
                    setCursors([])
                  }
                }}
              />
              {text && (
                <button
                  className="icon"
                  aria-label="清除搜索"
                  onClick={() => {
                    setText('')
                    setCursors([])
                    input.current?.focus()
                  }}
                >
                  <X />
                </button>
              )}
            </div>
            <Choice
              label="筛选操作结果"
              entries={choices}
              value={status}
              change={(value) => {
                setFilter(value)
                setCursors([])
                expand('')
              }}
            />
          </div>
        </>
      ) : (
        <div className="recent-title">
          <h3>最近操作</h3>
          <button className="text-action all-operations" onClick={open}>
            查看全部
            <ChevronRight />
          </button>
        </div>
      )}
      {error ? (
        <InlineError className="plugin-error" message={error}>
          <button onClick={() => refreshNow((x) => x + 1)}>重试</button>
        </InlineError>
      ) : !rows.length ? (
        <div role="status" className={'quiet' + (full ? ' no-operations' : '')}>
          {pending ? '' : search ? '没有匹配的操作' : full ? '近 3 天没有操作记录' : '还没有操作记录'}
          {search && !pending && (
            <button className="text-action" onClick={reset}>
              清除筛选
            </button>
          )}
        </div>
      ) : (
        <div aria-busy={pending}>
          {Array.from(groups, ([date, items]) => (
            <div className="operation-group" key={date}>
              {date && <h3>{date}</h3>}
              <ul>
                {batches(items, !search).map((set) =>
                  set.length === 1 ? (
                    draw(set[0])
                  ) : (
                    <Batch
                      key={set[set.length - 1].id}
                      plugin={id}
                      chat={byChat.get(raw(set[0].chatId))}
                      items={set}
                    >
                      {set.map(draw)}
                    </Batch>
                  ),
                )}
              </ul>
            </div>
          ))}
        </div>
      )}
      {full && (before || page.next) && (
        <div className="activity-pages">
          <button
            className="text-action"
            disabled={!before || pending}
            onClick={() => {
              setCursors((c) => c.slice(0, -1))
              expand('')
            }}
          >
            <ChevronLeft />
            上一页
          </button>
          <span>{cursors.length + 1}</span>
          <button
            className="text-action"
            disabled={!page.next || pending}
            onClick={() => {
              if (page.next) setCursors([...cursors, page.next])
              expand('')
            }}
          >
            下一页
            <ChevronRight />
          </button>
        </div>
      )}
    </section>
  )
}
