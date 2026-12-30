import { useState, useRef, useLayoutEffect, useMemo, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  TerminalSquare,
  FilePenLine,
  Globe,
  ShieldCheck,
  MessageCircleQuestion,
  LoaderCircle,
} from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import './approval.css'
type Question = {
  id: string
  question: string
  valueType?: string
  min?: number
  max?: number
  description?: string
  isOther?: boolean
  optional?: boolean
  isSecret?: boolean
  options?: { label: string; caption?: string; description?: string }[]
}
export type Decision = {
  id: number | string
  text: string
  cwd?: string | null
  toolId?: string
  networkHost?: string
  changes?: { path: string; diff: string; truncated?: boolean }[]
  reason?: string
  diff?: string
  title?: string
  blocking?: boolean
  questions?: Question[]
  choices?: {
    allow: boolean
    label: string
    index: number
    primary?: boolean
    prefix?: string
    persistent?: boolean
  }[]
}
function Preview({ text }: { text: string }) {
  const pre = useRef<HTMLPreElement>(null)
  const [long, measure] = useState(false)
  const [open, toggle] = useState(false)
  useLayoutEffect(() => {
    const el = pre.current!
    const resize = new ResizeObserver(() =>
      measure(el.scrollHeight > parseFloat(getComputedStyle(el).lineHeight) * 3 + 1),
    )
    resize.observe(el)
    return () => resize.disconnect()
  }, [text])
  return (
    <div className="approval-preview">
      <pre ref={pre} dir="ltr" data-open={open}>
        {text}
      </pre>
      {long && (
        <button aria-expanded={open} onClick={() => toggle(!open)}>
          {open ? '收起' : '展开'}
        </button>
      )}
    </div>
  )
}

function FileDiff({ diff, path, truncated }: { diff: string; path?: string; truncated?: boolean }) {
  const [added, removed] = useMemo(() => {
    let a = 0,
      b = 0
    for (const row of diff.split('\n')) {
      if (row.startsWith('+') && !row.startsWith('+++ ')) a++
      if (row.startsWith('-') && !row.startsWith('--- ')) b++
    }
    return [a, b]
  }, [diff])
  if (!diff) return <div>{path}</div>
  return (
    <details className="pt-approval-diff">
      <summary>
        {path || '查看更改'} <span>+{added}</span> <span>−{removed}</span>
      </summary>
      <pre dir="ltr">{diff}</pre>
      {truncated && <small>仅显示部分更改</small>}
    </details>
  )
}
type Props = {
  origin: string
  host?: string
  cwd: string
  workspace?: string
  blocked: boolean
  paused?: boolean
  submit: (data: object) => void
}
export function ApprovalDeck({
  requests,
  attempt,
  ...props
}: Props & { requests: Map<Decision['id'], Decision>; attempt: number }) {
  const rows = Array.from(requests.values())
  const [focus, select] = useState<Decision['id']>()
  const i = Math.max(
    0,
    rows.findIndex((r) => r.id === focus),
  )
  const pager = rows.length > 1 && (
    <div className="approval-pages">
      <button aria-label="上一条请求" disabled={!i} onClick={() => select(rows[i - 1].id)}>
        <ChevronLeft size={14} />
      </button>
      {i + 1} / {rows.length}
      <button
        aria-label="下一条请求"
        disabled={i === rows.length - 1}
        onClick={() => select(rows[i + 1].id)}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  )
  return (
    <div className="thread-column thread-approvals">
      {rows.map((r, index) => (
        <Approval
          key={typeof r.id + ':' + r.id + ':' + attempt}
          {...props}
          request={r}
          active={index === i}
          pager={pager}
        />
      ))}
    </div>
  )
}
function Approval({
  request: r,
  origin,
  host,
  cwd,
  workspace,
  blocked,
  paused,
  submit,
  active,
  pager,
}: Props & { request: Decision; active: boolean; pager: ReactNode }) {
  const [answers, change] = useState<Record<string, string | string[]>>(() => Object.create(null))
  function value(q: Question) {
    return Object.hasOwn(answers, q.id) ? answers[q.id] : ''
  }
  const valid =
    r.questions?.every((q) => {
      const v = value(q)
      if (!v.length) return q.optional
      if (typeof v === 'string' && !v.trim()) return false
      const size = ['integer', 'number'].includes(q.valueType || '') ? Number(v) : [...v].length
      return (
        Number.isFinite(size) &&
        (q.valueType !== 'integer' || Number.isSafeInteger(size)) &&
        (q.min == null || size >= q.min) &&
        (q.max == null || size <= q.max)
      )
    }) ?? true
  const [pending, set] = useState(false)
  const [review, setReview] = useState<number>()
  const choices: NonNullable<Decision['choices']> = r.choices || [
    { label: r.questions?.length ? '跳过' : '拒绝', allow: false, index: 0 },
    { label: r.questions?.length ? '提交' : '允许一次', allow: true, index: 1, primary: true },
  ]
  const rule = choices.find((c) => c.index === review)
  const primary =
    choices.find((c) => c.allow && c.primary) ??
    choices.find((c) => c.allow && !c.prefix && !c.persistent)
  const deny = choices.find((c) => !c.allow && !c.persistent)
  const more = choices.filter((c) => c !== primary && c !== deny)
  const network = r.title === '访问网络' || !!r.networkHost
  const files = !!(r.diff || r.changes?.length || r.title === '修改文件')
  const question = !!r.questions?.length
  const command = r.title === '执行命令'

  const Icon = question
    ? MessageCircleQuestion
    : network
      ? Globe
      : files
        ? FilePenLine
        : command
          ? TerminalSquare
          : ShieldCheck
  const folder = r.cwd === null ? '' : r.cwd || cwd
  const prompt = question
    ? null
    : network
      ? '允许 ' + origin + ' 连接 ' + (r.networkHost || '网络') + ' 吗？'
      : files
        ? '允许 ' + origin + ' 修改以下文件吗？'
        : command
          ? '允许 ' + origin + ' 运行此命令吗？'
          : '允许 ' + origin + ' 执行此操作吗？'
  function choose(c: (typeof choices)[number]) {
    if (c.prefix || c.persistent) setReview(c.index)
    else decide(c)
  }
  function decide(c: (typeof choices)[number]) {
    if (paused || pending || !active || (c.allow && (blocked || !valid))) return
    set(true)
    change(Object.create(null))
    submit({
      op: 'decide',
      id: r.id,
      index: c.index,
      allow: c.allow,
      answers: c.allow ? answers : undefined,
    })
  }
  return (
    <section
      className="thread-approval"
      hidden={!active}
      role="group"
      aria-label={r.title || '请求确认'}
    >
      <div className="thread-origin">
        <Icon size={15} />
        <span>
          {command ? '终端' : r.title || '请求确认'}
          {host && ' · ' + host}
          {question && ' · ' + origin}
        </span>
        {pager}
      </div>
      <div className="approval-body">
        {rule ? (
          <>
            <div className="approval-title">{rule.allow ? '确认始终允许？' : '确认始终拒绝？'}</div>
            <small>
              {rule.prefix
                ? '以后执行以下命令及以它开头的命令时，将不再询问。'
                : '该选择会影响以后的请求。'}
            </small>
            <pre dir="ltr">{rule.prefix || rule.label}</pre>
          </>
        ) : (
          <>
            {prompt && <div className="approval-title">{prompt}</div>}
            {r.reason && <small>{r.reason}</small>}
            {workspace && <div className="approval-location">工作区 · {workspace}</div>}
            {folder && !question && (
              <div className="approval-location" title={folder}>
                {folder}
              </div>
            )}
            {r.text && <Preview text={r.text} />}
            {r.changes?.map((change, i) => (
              <FileDiff key={i} {...change} />
            ))}
            {r.diff && <FileDiff diff={r.diff} />}
          </>
        )}
        {r.questions?.map((q) => (
          <fieldset key={q.id} disabled={pending}>
            <legend>
              {q.question}
              {q.optional ? '（可选）' : ''}
            </legend>
            {q.description && <small>{q.description}</small>}
            {q.options?.map((o) => (
              <label key={o.label}>
                <input
                  type={q.valueType === 'array' ? 'checkbox' : 'radio'}
                  checked={
                    q.valueType === 'array'
                      ? Array.isArray(answers[q.id]) && answers[q.id].includes(o.label)
                      : value(q) === o.label
                  }
                  onChange={(e) => {
                    const old = value(q)
                    const list = Array.isArray(old) ? old : []
                    change({
                      ...answers,
                      [q.id]:
                        q.valueType === 'array'
                          ? e.target.checked
                            ? [...list, o.label]
                            : list.filter((v) => v !== o.label)
                          : o.label,
                    })
                  }}
                />
                {o.caption || o.label}
                {o.description && <small>{o.description}</small>}
              </label>
            ))}
            {(!q.options?.length || q.isOther) && (
              <input
                aria-label={q.question}
                autoComplete="off"
                type={
                  q.isSecret
                    ? 'password'
                    : ['integer', 'number'].includes(q.valueType || '')
                      ? 'number'
                      : 'text'
                }
                min={q.min}
                max={q.max}
                placeholder={q.isOther ? '其他回答' : '输入回答'}
                value={q.options?.some((o) => o.label === answers[q.id]) ? '' : String(value(q))}
                onChange={(e) => change({ ...answers, [q.id]: e.target.value })}
              />
            )}
          </fieldset>
        ))}
      </div>
      <div className="pt-decisions" aria-busy={pending}>
        {rule ? (
          <>
            <button disabled={pending} onClick={() => setReview(undefined)}>
              返回
            </button>
            <button
              data-primary
              disabled={paused || pending || (rule.allow && (blocked || !valid))}
              onClick={() => decide(rule)}
            >
              {rule.allow ? '确认始终允许' : '确认始终拒绝'}
            </button>
          </>
        ) : (
          <>
            {deny && (
              <button disabled={pending || paused} onClick={() => decide(deny)}>
                {deny.label}
              </button>
            )}
            <div className="approval-accept">
              {primary && (
                <button
                  data-primary
                  disabled={pending || blocked || !valid}
                  onClick={() => decide(primary)}
                >
                  {primary.label}
                </button>
              )}
              {!!more.length && active && (
                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger
                    disabled={pending || paused}
                    data-primary={primary ? true : undefined}
                    aria-label="更多审批选项"
                  >
                    {!primary && '更多选项'}
                    <ChevronDown size={14} />
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      className="menu approval-options"
                      side="top"
                      align="end"
                      collisionPadding={10}
                      sideOffset={6}
                    >
                      {more.map((c) => (
                        <DropdownMenu.Item
                          key={c.index}
                          disabled={paused || (c.allow && (blocked || !valid))}
                          onSelect={() => choose(c)}
                        >
                          {c.label}
                        </DropdownMenu.Item>
                      ))}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              )}
            </div>
          </>
        )}
        {pending && (
          <LoaderCircle size={15} className="thread-spinner" role="status" aria-label="等待确认" />
        )}
      </div>
    </section>
  )
}
