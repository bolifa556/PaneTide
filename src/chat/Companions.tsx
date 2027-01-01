import { createPortal } from 'react-dom'
import { CompanionSlot } from '../PaneFrame'
import { Disclosure } from '../Disclosure'
import { Mark, type AgentRow } from './Agents'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { Popover, ContextMenu as Context, DropdownMenu as Menu } from 'radix-ui'
import {
  TerminalSquare,
  List,
  MessageCircle,
  MessageCirclePlus,
  Plus,
  PanelRight,
  Maximize,
  Minimize,
  LoaderCircle,
  X,
  ChevronRight,
} from 'lucide-react'

export type Side = {
  id: string
  name: string
  archived?: boolean
  busy?: boolean
  waiting?: boolean
  unread?: boolean
  draft?: boolean
}
export const terminalTab = { id: ':terminal', name: '终端' }
type Props = {
  readOnly: boolean
  sideEnabled?: boolean
  mainWaiting: boolean
  rows: Side[]
  tabs: Side[]
  current: string
  agents: AgentRow[]
  shell?: () => void
  closeTab: (key: string, others?: boolean) => void
  switchTo: (key: string) => void
  inspect: () => void
  write: (cmd: { op: string; [k: string]: unknown }) => void
  visible: boolean
  close: () => void
  expanded: boolean
  zoom: () => void
}
export function Companions({
  readOnly,
  sideEnabled = true,
  rows,
  mainWaiting,
  tabs,
  current,
  agents,
  shell,
  closeTab,
  switchTo,
  inspect,
  write,
  visible,
  close,
  expanded,
  zoom,
}: Props) {
  const slot = useContext(CompanionSlot)
  const [open, set] = useState(false),
    [all, more] = useState(false)
  const [edit, change] = useState<{ row: Side; action: string; value: string }>()
  const list = useRef<HTMLDivElement>(null)
  const live = rows.filter((r) => !r.archived).sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting))
  const unread = live.some((r) => r.unread && (!visible || r.id !== current))
  const pending = live.filter((r) => r.waiting && (!visible || r.id !== current))
  const unseen = pending.filter((r) => !tabs.some((t) => t.id === r.id))
  const archived = rows.filter((r) => r.archived)
  useLayoutEffect(() => {
    if (visible)
      list.current
        ?.querySelector<HTMLElement>('[aria-selected=true]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [visible, current, tabs.length])
  function select(key: string) {
    set(false)
    if (key === terminalTab.id) shell?.()
    else switchTo(key)
  }
  function action(row: Side, name: string) {
    if (name === 'rename' || name === 'delete') {
      change({ row, action: name, value: row.name })
      set(true)
    } else write({ op: 'side', action: name, id: row.id })
  }
  function context(row: Side, tab = false) {
    const active = current === row.id
    const persisted = !readOnly && !row.draft && row.id !== terminalTab.id
    return (
      <Context.Root key={row.id} modal={false}>
        <Context.Trigger asChild>
          <button
            className={tab ? 'pt-tab' : 'pt-side-item'}
            aria-current={active}
            role={tab ? 'tab' : undefined}
            aria-selected={tab ? active : undefined}
            tabIndex={tab && !active ? -1 : 0}
            onKeyDown={(e) => {
              if (!tab) return
              const n = tabs.findIndex((t) => t.id === row.id)
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault()
                const i = (n + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                select(tabs[i].id)
                list.current?.querySelectorAll<HTMLButtonElement>('.pt-tab')[i]?.focus()
              }
            }}
            onClick={() => (row.archived && !readOnly ? action(row, 'unarchive') : select(row.id))}
            title={row.waiting ? row.name + ' · 等待确认' : row.unread ? row.name + ' · 未读' : row.name}
          >
            {row.waiting ? (
              <i className="pt-waiting" aria-label="等待确认" />
            ) : row.busy ? (
              <LoaderCircle size={14} className="thread-spinner" />
            ) : row.id === terminalTab.id ? (
              <TerminalSquare size={15} />
            ) : row.draft ? (
              <MessageCirclePlus size={15} />
            ) : (
              <MessageCircle size={15} />
            )}
            <span>{row.name}</span>
            {row.unread && !row.waiting && <i className="pt-unread" aria-label="未读" />}
            {row.archived && !readOnly && <small>恢复</small>}
          </button>
        </Context.Trigger>
        {(tab || persisted) && (
          <Context.Portal>
            <Context.Content className="menu">
              {persisted && (
                <Context.Item disabled={row.busy} onSelect={() => action(row, 'rename')}>
                  重命名
                </Context.Item>
              )}
              {tab && (
                <>
                  <Context.Item onSelect={() => closeTab(row.id)}>关闭标签页</Context.Item>
                  {tabs.length > 1 && (
                    <Context.Item onSelect={() => closeTab(row.id, true)}>关闭其他标签页</Context.Item>
                  )}
                </>
              )}
              {persisted && (
                <>
                  <Context.Separator />
                  <Context.Item
                    disabled={row.busy || row.waiting}
                    onSelect={() => action(row, row.archived ? 'unarchive' : 'archive')}
                  >
                    {row.archived ? '恢复' : '归档'}
                  </Context.Item>
                  <Context.Item
                    disabled={row.busy || row.waiting}
                    className="danger"
                    onSelect={() => action(row, 'delete')}
                  >
                    删除
                  </Context.Item>
                </>
              )}
            </Context.Content>
          </Context.Portal>
        )}
      </Context.Root>
    )
  }
  const terminalOpen = tabs.some((t) => t.id === terminalTab.id)
  return (
    <>
      <Popover.Root
        open={open}
        onOpenChange={(v) => {
          set(v)
          change(undefined)
          more(false)
          if (v && !readOnly && sideEnabled) write({ op: 'sides' })
        }}
      >
        {slot &&
          createPortal(
            <Popover.Trigger
              className="icon small thread-open-side"
              aria-label="对话面板"
              data-waiting={pending.length > 0 || undefined}
              data-unread={(!pending.length && unread) || undefined}
              title={pending.length ? '侧聊等待确认' : unread ? '有未读侧聊' : '对话面板'}
            >
              <List size={18} />
            </Popover.Trigger>,
            slot,
          )}
        <Popover.Portal>
          <Popover.Content
            className="pt-directory menu"
            side="bottom"
            align="end"
            sideOffset={8}
            collisionPadding={10}
          >
            {edit && !readOnly ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  write({ op: 'side', action: edit.action, id: edit.row.id, name: edit.value.trim() })
                  change(undefined)
                  set(false)
                }}
              >
                <p>{edit.action === 'delete' ? '删除侧聊及其原始记录？' : '重命名侧边聊天'}</p>
                {edit.action !== 'delete' && (
                  <input
                    autoFocus
                    value={edit.value}
                    onChange={(e) => change({ ...edit, value: e.target.value })}
                  />
                )}
                <div>
                  <button type="button" onClick={() => change(undefined)}>
                    取消
                  </button>
                  <button
                    className={edit.action === 'delete' ? 'danger' : ''}
                    type="submit"
                    disabled={!edit.value.trim()}
                  >
                    {edit.action === 'delete' ? '确认删除' : '保存'}
                  </button>
                </div>
              </form>
            ) : (
              <>
                {sideEnabled && !readOnly && (
                  <button onClick={() => select('')}>
                    <MessageCirclePlus size={16} />
                    新建侧边聊天
                  </button>
                )}
                {shell && !readOnly && (
                  <button onClick={() => select(terminalTab.id)}>
                    <TerminalSquare size={16} />
                    {terminalOpen ? '显示终端' : '打开终端'}
                  </button>
                )}
                {!!live.length && (
                  <>
                    {!readOnly && <hr />}
                    <div>侧边聊天</div>
                    {live.slice(0, all ? live.length : 6).map((r) => context(r))}
                    {live.length > 6 && (
                      <button onClick={() => more(!all)}>{all ? '收起' : '查看全部'}</button>
                    )}
                  </>
                )}
                {!!archived.length && (
                  <Disclosure className="archived-threads" title="已归档">
                    {archived.map((r) => context(r))}
                  </Disclosure>
                )}
                {!!agents.length && (
                  <>
                    <hr />
                    <button
                      className="pt-summary"
                      aria-label="打开子智能体列表"
                      onClick={() => {
                        set(false)
                        inspect()
                      }}
                    >
                      {agents.slice(0, 3).map((a) => (
                        <Mark key={a.id} id={a.id} />
                      ))}
                      <span>子代理 · {agents.length}</span>
                      <ChevronRight size={14} />
                    </button>
                  </>
                )}
              </>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {visible && (
        <div className="pt-tabs">
          <div role="tablist" aria-label="辅助面板标签" ref={list}>
            {tabs.map((row) => (
              <div key={row.id} className="pt-tab-slot">
                {context(row, true)}
                <button
                  aria-label={row.id === current ? '关闭当前标签' : '关闭标签 ' + row.name}
                  title="关闭标签页"
                  onClick={() => closeTab(row.id)}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
          {!readOnly && (
            <Menu.Root modal={false}>
              <Menu.Trigger
                data-waiting={unseen.length > 0 || undefined}
                className="icon pt-new-tab"
                aria-label="新建标签页"
                title="新建标签页"
              >
                <Plus size={17} />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="menu" sideOffset={7} collisionPadding={10} align="start">
                  {unseen.map((r) => (
                    <Menu.Item key={r.id} onSelect={() => select(r.id)}>
                      <i className="pt-waiting" />
                      {r.name}
                    </Menu.Item>
                  ))}
                  {unseen.length > 0 && <Menu.Separator />}
                  <Menu.Item onSelect={() => select('')}>
                    <MessageCirclePlus size={15} />
                    侧边聊天
                  </Menu.Item>
                  {shell && (
                    <Menu.Item onSelect={() => select(terminalTab.id)}>
                      <TerminalSquare size={15} />
                      终端
                    </Menu.Item>
                  )}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          )}
          <button
            className="icon pt-expand"
            aria-label={expanded ? '还原侧聊' : '放大侧聊'}
            onClick={zoom}
          >
            {expanded ? <Minimize size={15} /> : <Maximize size={15} />}
          </button>
          <button
            className="icon"
            aria-label="收起侧聊"
            title={mainWaiting ? '主聊等待确认' : '收起侧聊'}
            data-waiting={mainWaiting || undefined}
            onClick={close}
          >
            <PanelRight size={16} />
          </button>
        </div>
      )}
    </>
  )
}
