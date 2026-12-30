import { slotOf } from './routes'
import { ContextMenu as Context, DropdownMenu as Dropdown } from 'radix-ui'
import {
  Archive,
  Check,
  ChevronRight,
  Columns2,
  Copy,
  FolderInput,
  FolderOpen,
  History,
  LockKeyhole,
  TerminalSquare,
  PanelTopClose,
  TextCursorInput,
  PanelLeft,
  PanelRight,
  PanelTop,
  PanelBottom,
  Undo2,
  Redo2,
  Trash2,
  Pencil,
  Pin,
  PinOff,
  Mail,
  MailOpen,
  Code2,
  RefreshCw,
  Square,
} from 'lucide-react'
import type { ReactElement } from 'react'
import type { Chat } from './types'
import type { Model } from './useWorkspace'

export async function copyText(m: Model, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    m.setToast('已复制')
  } catch {
    m.setToast('无法写入剪贴板')
  }
}

export function LayoutActions({ m }: { m: Model }) {
  const Menu = Context
  if (!m.undoLayout && !m.redoLayout) return null
  return (
    <>
      <Menu.Separator />
      <Menu.Item disabled={!m.undoLayout} onSelect={m.undoLayout}>
        <Undo2 />
        撤销布局
      </Menu.Item>
      <Menu.Item disabled={!m.redoLayout} onSelect={m.redoLayout}>
        <Redo2 />
        重做布局
      </Menu.Item>
    </>
  )
}
type Props = { m: Model; chat: Chat; reconnect?: () => void }
const directions = [
  ['left', '左侧', PanelLeft],
  ['right', '右侧', PanelRight],
  ['top', '上方', PanelTop],
  ['bottom', '下方', PanelBottom],
] as const

export function SplitMenu({
  m,
  chat,
  context,
  create,
}: {
  m: Model
  chat: Pick<Chat, 'id' | 'projectId'>
  context: boolean
  create: boolean
}) {
  const Menu = context ? Context : Dropdown
  return (
    <Menu.Sub>
      <Menu.SubTrigger>
        <Columns2 />
        {create ? '新建分屏' : '在分屏中打开'}
        <ChevronRight className="end" />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent className="menu split-options" sideOffset={4} collisionPadding={10}>
          {directions.map(([edge, label, Icon]) => (
            <Menu.Item
              data-pane-action={
                create
                  ? { left: 'ArrowLeft', right: 'ArrowRight', top: 'ArrowUp', bottom: 'ArrowDown' }[edge]
                  : undefined
              }
              key={edge}
              onSelect={() => {
                if (create) void m.create(chat.projectId, edge, chat.id)
                else m.drop(chat.id, m.active, edge)
              }}
            >
              <Icon />
              {create ? '在' + label + '新建' : '移到' + label}
              {create && m.keys.mac && (
                <kbd className="menu-hint" aria-hidden>
                  ⌘⌥{{ left: '←', right: '→', top: '↑', bottom: '↓' }[edge]}
                </kbd>
              )}
            </Menu.Item>
          ))}
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  )
}

export function HidePane({
  m,
  id,
  context = false,
  waiting = false,
}: {
  m: Model
  id: string
  context?: boolean
  waiting?: boolean
}) {
  const Menu = context ? Context : Dropdown
  return (
    <Menu.Item disabled={waiting} onSelect={() => m.hide(id)}>
      <PanelTopClose />
      移出工作区
      {m.keys.mac && (
        <kbd className="menu-hint" aria-hidden>
          ⌘W
        </kbd>
      )}
    </Menu.Item>
  )
}
export function ChatActions({ m, chat, reconnect, context = false }: Props & { context?: boolean }) {
  const Menu = context ? Context : Dropdown
  const locked = m.locked.includes(chat.id)
  if (!m.servers.get(slotOf(chat.id)))
    return reconnect ? (
      <HidePane m={m} id={chat.id} context={context} />
    ) : (
      <Menu.Item onSelect={() => m.select(chat.id)}>打开对话</Menu.Item>
    )
  if (reconnect) {
    const codex = !chat.structured && !chat.direct && chat.agent === 'codex'
    const native = m.saved.nativeInput.includes(chat.id)
    return (
      <>
        {codex && (
          <>
            <Menu.Item data-pane-action="KeyJ" onSelect={() => m.toggleInput(chat.id)}>
              {native ? <TextCursorInput /> : <TerminalSquare />}
              <span>{native ? '切换为输入框输入' : '切换为终端输入'}</span>
              {m.keys.mac && (
                <kbd aria-hidden className="menu-hint">
                  ⌘J
                </kbd>
              )}
            </Menu.Item>
            <Menu.Separator />
          </>
        )}
        <SplitMenu m={m} chat={chat} context={context} create />
        {(locked || m.tree?.kind === 'split') && (
          <Menu.CheckboxItem
            data-pane-action="KeyL"
            checked={locked}
            onCheckedChange={() => m.toggleLock(chat.id)}
          >
            <LockKeyhole />
            锁定面板
            {m.keys.mac && (
              <kbd aria-hidden className="menu-hint">
                ⌘⇧L
              </kbd>
            )}
            <Menu.ItemIndicator className="end">
              <Check />
            </Menu.ItemIndicator>
          </Menu.CheckboxItem>
        )}
        {chat.structured && m.liveChats.current.has(chat.id) && (
          <>
            <Menu.Item onSelect={() => m.copyChat(chat.id)}>
              <Copy />
              复制对话为 Markdown
            </Menu.Item>
            <Menu.Item onSelect={() => m.copyChat(chat.id, true)}>
              <Code2 />
              复制最后一个代码块
            </Menu.Item>
          </>
        )}
        <HidePane m={m} id={chat.id} context={context} />
        <Menu.Separator />
        <Menu.Item data-pane-action="KeyR" onSelect={reconnect}>
          <RefreshCw />
          重新连接
          {m.keys.mac && (
            <kbd aria-hidden className="menu-hint">
              ⌘⇧R
            </kbd>
          )}
        </Menu.Item>
        {(!chat.direct || chat.structured) && !m.saved.disconnected.includes(chat.id) && (
          <Menu.Item className="danger" onSelect={() => m.setPopup({ kind: 'stop', chat })}>
            <Square />
            {chat.structured ? '关闭连接' : '结束终端'}
          </Menu.Item>
        )}
      </>
    )
  }
  const projects = m.profile.projects.filter((p) => m.canMove(chat, p))
  const ungroup = m.canMove(chat, null)
  const pin = () => void m.save({ type: 'chat', chat: { ...chat, pinned: !chat.pinned } })
  const archive = () => void m.save({ type: 'chat', chat: { ...chat, archived: !chat.archived } })
  return (
    <>
      <Menu.Item onSelect={pin}>
        {chat.pinned ? <PinOff /> : <Pin />}
        {chat.pinned ? '取消置顶' : '置顶'}
      </Menu.Item>
      <Menu.Item onSelect={() => m.setPopup({ kind: 'rename', chat })}>
        <Pencil />
        重命名
      </Menu.Item>
      {ungroup && !projects.length && (
        <Menu.Item onSelect={() => void m.move(chat.id, null)}>
          <History />
          移出项目
        </Menu.Item>
      )}
      {projects.length > 0 && (
        <Menu.Sub>
          <Menu.SubTrigger>
            <FolderInput />
            移到项目
            <ChevronRight className="end" />
          </Menu.SubTrigger>
          <Menu.Portal>
            <Menu.SubContent className="menu destination-menu" sideOffset={5} collisionPadding={10}>
              {ungroup && (
                <Menu.Item onSelect={() => void m.move(chat.id, null)}>
                  <History />
                  <span>普通对话</span>
                </Menu.Item>
              )}
              {ungroup && !!projects.length && <Menu.Separator />}
              {projects.map((p) => (
                <Menu.Item title={p.path} key={p.id} onSelect={() => void m.move(chat.id, p.id)}>
                  <FolderOpen />
                  <span>{p.name}</span>
                </Menu.Item>
              ))}
            </Menu.SubContent>
          </Menu.Portal>
        </Menu.Sub>
      )}
      {!chat.archived && (
        <Menu.Item onSelect={() => m.mark(chat.id, !m.unread.includes(chat.id))}>
          {m.unread.includes(chat.id) ? (
            <>
              <MailOpen />
              标记为已读
            </>
          ) : (
            <>
              <Mail />
              标记为未读
            </>
          )}
        </Menu.Item>
      )}
      {chat.thread && (
        <Menu.Item onSelect={() => void copyText(m, chat.thread!)}>
          <Copy />
          复制对话 ID
        </Menu.Item>
      )}
      {!chat.archived && !locked && !m.home && m.active && m.active !== chat.id && (
        <>
          <Menu.Separator />
          <SplitMenu m={m} chat={chat} context={context} create={false} />
        </>
      )}
      <Menu.Separator />
      {(!chat.direct || m.servers.get(slotOf(chat.id))?.c.station) && (
        <Menu.Item onSelect={archive}>
          <Archive />
          {chat.archived ? '恢复到列表' : '归档'}
        </Menu.Item>
      )}
      <Menu.Item className="danger" onSelect={() => m.setPopup({ kind: 'delete', chat })}>
        <Trash2 />
        删除
      </Menu.Item>
    </>
  )
}
export function ChatContext({ children, ...props }: Props & { children: ReactElement }) {
  return (
    <Context.Root modal={false}>
      <Context.Trigger asChild>{children}</Context.Trigger>
      <Context.Portal>
        <Context.Content
          className="menu conversation-menu"
          collisionPadding={10}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <ChatActions {...props} context />
        </Context.Content>
      </Context.Portal>
    </Context.Root>
  )
}
