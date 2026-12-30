import { useEffect, useState, useRef } from 'react'
import { Dialog, Popover } from 'radix-ui'
import { Square, Globe2, MousePointer2, SquareTerminal, Check } from 'lucide-react'
import { actions, type Bridge, type Operation, type Transfer } from './bridge'
import type { Model } from './useWorkspace'
import { agentTitle } from './agents'
import { raw } from './routes'
function Detail({
  op,
  args,
  target,
  transfer,
}: {
  op: string
  args: Record<string, string>
  target: string | null
  transfer?: Transfer
}) {
  const { x, y, toX, toY, width, height, region, direction } = args
  const position = x && y ? '(' + x + ', ' + y + ')' : ''
  const extra = region
    ? '区域 ' + region
    : op === 'desktop_drag'
      ? position + ' → (' + toX + ', ' + toY + ')'
      : op === 'desktop_resize'
        ? position + ' · ' + width + ' × ' + height
        : position ||
          args.key ||
          (direction === 'up' ? '向上' : direction === 'down' ? '向下' : '') ||
          (args.port ? '端口 ' + args.port : '')
  const site = op === 'browser_open' ? args.url : target || args.app
  const control =
    op === 'desktop_menu_press'
      ? [args.title, args.item].join(' › ')
      : op === 'desktop_windows' || op === 'desktop_menu'
        ? args.title
        : args.label || args.selector || args.element || args.menu
  return (
    <div className="approval-target">
      {site && <div>{site}</div>}
      {control && control !== site && <div>{control}</div>}
      {op === 'browser_upload' && <p>确认后，由你在本机选择要上传的文件。</p>}
      {extra && <div>{extra}</div>}
      {transfer ? (
        <>
          <pre dir="ltr">{transfer.path}</pre>
          {transfer.write && <span>接收 {transfer.basename}，已存在的文件会保留。</span>}
          {transfer.recursive && <span>包含子文件夹和其中的文件。</span>}
          <details>
            <summary>查看完整命令</summary>
            <pre dir="ltr">{args.command}</pre>
          </details>
        </>
      ) : (
        (op === 'host' || op === 'server_ssh' || op === 'terminal_connect' || op === 'workspace') &&
        args.command && <pre dir="ltr">{args.command}</pre>
      )}
      {args.text !== undefined && <pre>{args.text}</pre>}
    </div>
  )
}
export function Approval({ m, b }: { m: Model; b: Bridge }) {
  const a = b.approval!
  const server = m.servers.get(b.slot)
  const c =
    m.profile.chats.find((c) => c.id === a.call.chatId) ??
    server?.c.profile.chats.find((c) => raw(c.id) === raw(a.call.chatId))
  const capture = a.call.tool.endsWith('_capture')
  const agent = c?.agent ? agentTitle(c.agent) : 'Agent'
  const origin = a.origin?.name || agent
  const title = a.transfer
    ? a.transfer.write
      ? '接收文件'
      : '发送文件'
    : a.call.tool === 'terminal_connect' && a.call.args.command
      ? '在本机执行命令'
      : capture
        ? a.call.tool === 'desktop_capture'
          ? '将窗口截图发给 ' + agent
          : '将网页截图发给 ' + agent
        : actions[a.call.tool] || '本机操作'
  const source =
    (b.slot === '@device' ? m.localDevice.name : m.servers.name(b.slot)) +
    ' · ' +
    (c?.name ? origin + ' · ' + c.name : origin)
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) void b.decide(false)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim approval-shade" />
        <Dialog.Content
          className="dialog approval"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            document.querySelector<HTMLButtonElement>('.approval .secondary')?.focus()
          }}
        >
          <Dialog.Title>允许{title}？</Dialog.Title>
          <Dialog.Description title={source}>{source}</Dialog.Description>
          <div className="approval-payload">
            {a.call.tool === 'terminal_connect' && !a.call.args.command && (
              <p>本次授权覆盖整个交互终端，直到连接关闭。</p>
            )}
            <Detail op={a.call.tool} args={a.call.args} target={a.target} transfer={a.transfer} />
          </div>
          <div className="actions">
            {b.requests.length > 1 && <span className="quiet">另有 {b.requests.length - 1} 项</span>}
            <button className="secondary" onClick={() => void b.decide(false)}>
              拒绝
            </button>

            <button className="primary" onClick={() => void b.decide(true)}>
              {a.call.tool === 'terminal_connect' && !a.call.args.command ? '允许' : '允许一次'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
function kind(op: Operation) {
  if (op.tool.startsWith('browser_')) return { name: '浏览器', Icon: Globe2 }
  if (op.tool.startsWith('desktop_')) return { name: '电脑', Icon: MousePointer2 }
  return { name: '终端', Icon: SquareTerminal }
}
export function RunningTools({ b, m }: { b: Bridge; m: Model }) {
  const items = b.running
  const [open, setOpen] = useState(false)
  const [tail, setTail] = useState(false)
  const hover = useRef(0)
  const pinned = useRef(false)
  useEffect(() => {
    if (items.length) {
      setTail(true)
      return
    }
    setOpen(false)
    pinned.current = false
    const timer = window.setTimeout(() => setTail(false), 440)
    return () => clearTimeout(timer)
  }, [items.length])
  useEffect(() => () => clearTimeout(hover.current), [])
  if (!items.length && !tail) return null
  const current = items[0]
  const many = items.length > 1
  const { Icon, name } = current ? kind(current) : { Icon: Check, name: '' }
  const compact = !m.saved.sidebar
  const enter = () => {
    clearTimeout(hover.current)
    if (!open && current) hover.current = window.setTimeout(() => setOpen(true), 240)
  }
  const leave = () => {
    clearTimeout(hover.current)
    if (!pinned.current) hover.current = window.setTimeout(() => setOpen(false), 160)
  }
  const stopAll = () => {
    for (const op of items) void b.stop(op.id)
  }
  const label = !current ? '控制已结束' : many ? '控制中 · ' + items.length : name + '控制中'
  return (
    <Popover.Root
      open={open && !!current}
      onOpenChange={(v) => {
        pinned.current = v
        setOpen(v)
      }}
    >
      <div
        role="status"
        className="tool-activity"
        data-finished={!current || undefined}
        onPointerEnter={enter}
        onPointerLeave={leave}
      >
        <Popover.Trigger asChild>
          <button
            aria-label={label}
            disabled={!current}
            onClick={(e) => {
              clearTimeout(hover.current)
              if (open && !pinned.current) {
                pinned.current = true
                e.preventDefault()
              }
            }}
          >
            <Icon />
            {!compact && <span>{label}</span>}
            <i />
          </button>
        </Popover.Trigger>
        {current && (
          <button
            className="control-stop"
            title={many ? '全部停止' : '停止'}
            aria-label={many ? '全部停止' : '停止'}
            onClick={stopAll}
          >
            <Square fill="currentColor" />
          </button>
        )}
      </div>
      <Popover.Portal>
        <Popover.Content
          className="control-pop"
          side={compact ? 'bottom' : 'top'}
          align="start"
          sideOffset={8}
          collisionPadding={10}
          onPointerEnter={enter}
          onPointerLeave={leave}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {items.map((item) => {
            const server = m.servers.list.find((s) => s.c.device.route === item.route)
            const source = item.from || (server ? m.servers.name(server.id) : m.localDevice.name)
            const { Icon, name } = kind(item)
            const chat = server?.c.profile.chats.find(
              (c) => c.id === item.chatId || c.id.endsWith('_' + item.chatId),
            )
            return (
              <div className="control-job" key={item.id}>
                <Icon />
                <div>
                  <b>{name}控制</b>
                  <small>{[source, item.project || chat?.name].filter(Boolean).join(' · ')}</small>
                  <span>{item.title || actions[item.tool]}</span>
                </div>
                <button
                  className="control-stop"
                  aria-label={'停止 ' + (item.title || name)}
                  onClick={() => void b.stop(item.id)}
                >
                  <Square fill="currentColor" />
                  停止
                </button>
              </div>
            )
          })}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
