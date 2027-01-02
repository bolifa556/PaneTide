import { Popover } from 'radix-ui'
import { Ellipsis, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useRef } from 'react'
import { chatMenu } from './chat/menuPosition'
import { CircleAlert, Info, X } from 'lucide-react'
import { Disclosure } from './Disclosure'
import { CopyButton } from './chat/CopyButton'
import { cleanFailure, failureSummary } from './feedbackText'
import './feedback.css'

type Detail = [string, string | number | undefined]
export function ErrorDetails({
  rows = [],
  message,
  session,
  headline,
}: {
  rows?: Detail[]
  message: string
  session?: boolean
  headline?: string
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const values = rows
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([key, v]) => [key, cleanFailure(v)])
  const full = cleanFailure(message)
  // The headline is already visible. Keep it in a copied report, but render only
  // the additional diagnostics when it is the first line of the same error.
  const summary = headline ?? failureSummary(full)
  const extra =
    full.startsWith(summary) && (values.length || full.length > summary.length)
      ? full.slice(summary.length).trim()
      : full
  const body = (
    <div className={'failure-details' + (session ? ' pt-session-detail' : '')}>
      {values.length > 0 && (
        <dl>
          {values.map(([key, v]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {extra && <code>{extra}</code>}
      <CopyButton
        label={session ? '复制诊断信息' : '复制详情'}
        value={() => [...values.map((row) => row.join('  ')), full].filter(Boolean).join('\n')}
      />
    </div>
  )
  if (session)
    return (
      <Popover.Root>
        <Popover.Trigger ref={trigger} className="session-more" aria-label="详细信息">
          <Ellipsis size={16} />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="end"
            sideOffset={6}
            {...chatMenu(trigger.current)}
            className="feedback-more pt-session-info"
            aria-label="详细信息"
          >
            {body}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    )
  return (
    <Disclosure title="查看详细信息" className="feedback-more">
      {body}
    </Disclosure>
  )
}

type FailureProps = {
  message: unknown
  className?: string
  id?: string
  children?: ReactNode
  details?: ReactNode
  quiet?: boolean
}
export function InlineError({ message, id, className = '', children, details, quiet }: FailureProps) {
  const value = cleanFailure(message)
  if (!value) return null
  const title = failureSummary(value)
  const Icon = quiet ? Info : CircleAlert
  return (
    <div className={'feedback ' + className} id={id} data-quiet={quiet || undefined}>
      <Icon size={15} aria-hidden />
      <div className="feedback-body">
        <div className="feedback-line">
          <span role={quiet ? 'status' : 'alert'}>{title}</span>
          {children}
        </div>
        {details || (title !== value && <ErrorDetails key={value} message={value} />)}
      </div>
    </div>
  )
}
export function FieldError(props: FailureProps) {
  return <InlineError {...props} className={'field-feedback ' + (props.className ?? '')} />
}
export function Toast({
  message,
  close,
  error,
}: {
  message: string
  close: () => void
  error?: boolean
}) {
  const warning =
    error ?? /无法|失败|出错|未能|未保存|异常|不可用|超时|已断开|[Ee]rror|拒绝|不足/.test(message)
  const deleted = message === '对话已删除'
  const dismiss = useRef(close)
  dismiss.current = close
  useEffect(() => {
    if (warning) return
    const timer = window.setTimeout(() => dismiss.current(), deleted ? 5000 : 3600)
    return () => clearTimeout(timer)
  }, [warning, message, deleted])
  if (deleted)
    return (
      <div role="status" className="feedback toast deleted">
        <Trash2 size={16} aria-hidden />
        {message}
      </div>
    )
  return (
    <InlineError className="toast" message={message} quiet={!warning}>
      <button type="button" className="icon" aria-label="关闭提示" onClick={close}>
        <X size={15} />
      </button>
    </InlineError>
  )
}
