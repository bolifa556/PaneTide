import { LayoutMenu } from './LayoutMenu'
import { usePeek } from './Peek'
import { QuotaRail } from './QuotaRail'
import { slotOf } from './routes'
import { AgentMenu, agentGroups, programItems, OtherDrafts } from './Stations'
import { Location, ServerPicker } from './Servers'
import { smoothList } from './wheel'
import { watchHints } from './shortcuts'
import { ChatStatus } from './ChatStatus'
import { useMemo, useState, useLayoutEffect, useRef } from 'react'
import { Collapsible, ContextMenu as Context, DropdownMenu as Menu } from 'radix-ui'
import {
  Copy,
  FolderMinus,
  ChevronDown,
  Ellipsis,
  FolderClosed,
  FolderOpen,
  MessageCircle,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Plug,
  RefreshCw,
  Search,
  Server,
  Pencil,
  SquarePen,
  Palette,
} from 'lucide-react'
import { ChatActions, ChatContext, copyText } from './ConversationMenu'
import type { Chat, Project } from './types'
import type { Model } from './useWorkspace'
import type { Drag } from './drag'
import { ids } from './layout'

type Props = { m: Model; drag: Drag }
// Let Radix retain the collapsing content until its exit animation ends.
// Each section is isolated from the terminal layout and remains keyboard-safe.
function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <Collapsible.Root open={open} className="nav-fold">
      <Collapsible.Content className="nav-fold-content" inert={!open}>
        {children}
      </Collapsible.Content>
    </Collapsible.Root>
  )
}
function Group({
  m,
  id,
  label,
  children,
}: {
  m: Model
  id: string
  label: string
  children?: React.ReactNode
}) {
  const open = !m.saved.folded.includes(id)
  const waiting =
    !open &&
    m.profile.chats.some(
      (chat) =>
        !chat.archived &&
        (id === 'projects' ? !!chat.projectId : !chat.projectId) &&
        m.activity.values[chat.id] === 'waiting',
    )
  return (
    <div className="group" data-recent={id === 'recent' ? 'true' : undefined}>
      <button aria-expanded={open} onClick={() => m.fold(id)}>
        {label}
        {waiting && <ChatStatus phase="waiting" unread={false} />}
        <ChevronDown className="group-chevron" />
      </button>
      <span className="spacer" />
      {children}
    </div>
  )
}
function ChatLine({
  m,
  chat,
  drag,
  sub = false,
  shortcut,
  primaryVisible = false,
}: {
  m: Model
  chat: Chat
  drag: Drag
  sub?: boolean
  shortcut?: number
  primaryVisible?: boolean
}) {
  const [open, setOpen] = useState(false)
  const peek = usePeek()

  const isActive = chat.id === m.active && !m.view && !m.home && (sub || !primaryVisible)
  return (
    <ChatContext m={m} chat={chat}>
      <div
        className={
          'nav-line chat' + (isActive ? ' current' : '') + (sub ? ' nested' : '') + (open ? ' held' : '')
        }
      >
        <button
          className="nav-name"
          aria-current={isActive ? 'page' : undefined}
          data-chat={chat.id}
          onPointerEnter={(e) => {
            if (!open)
              peek.show(e.currentTarget, () => (
                <>
                  <div>
                    <MessageCircle />
                    <strong>{chat.name}</strong>
                  </div>
                  <Location m={m} id={chat.id} path={chat.workspace?.path || chat.cwd} chat={chat} />
                </>
              ))
          }}
          onPointerLeave={peek.leave}
          onClick={() => {
            if (chat.archived)
              void m.save({ type: 'chat', chat: { ...chat, archived: false } }).then((ok) => {
                if (ok) m.select(chat.id)
              })
            else m.select(chat.id)
          }}
          onPointerDown={(e) => {
            peek.hide()
            if (!chat.archived) drag.chatDrag(e, chat.id)
          }}
        >
          {chat.pinned && <Pin className="tiny" />}
          <span>{chat.name}</span>
          {m.servers.get(slotOf(chat.id)) && (
            <ChatStatus phase={m.activity.values[chat.id]} unread={m.unread.includes(chat.id)} />
          )}
          {shortcut && (
            <kbd className="key-hint" aria-hidden>
              {m.keys.hint(String(shortcut))}
            </kbd>
          )}
        </button>

        <div className="row-tools">
          <Menu.Root modal={false} open={open} onOpenChange={setOpen}>
            <Menu.Trigger aria-label={'管理对话 ' + chat.name} className="icon small">
              <Ellipsis />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content
                className="menu"
                align="start"
                side="right"
                sideOffset={6}
                onCloseAutoFocus={(e) => e.preventDefault()}
              >
                <ChatActions m={m} chat={chat} />
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </div>
    </ChatContext>
  )
}
function ProjectRow({
  p,
  m,
  drag,
  chats,
  shortcuts,
}: { p: Project; chats: Chat[]; shortcuts: ReadonlyMap<string, number> } & Props) {
  const [menu, setMenu] = useState(false)
  const peek = usePeek()
  let count = 0
  let waiting = false
  let failed = false
  for (const chat of chats) {
    const phase = m.activity.values[chat.id]
    if (phase === 'waiting') waiting = true
    if (phase === 'failed') failed = true
    if (phase === 'waiting' || phase === 'working' || phase === 'opening') count++
  }
  const opened = !m.saved.folded.includes(p.id)
  const [choosing, choose] = useState(false)
  const groups = agentGroups(m, p)
  const options = groups.flatMap((g) => g.agents)
  const selected = m.shared.resolve(options, m.saved.projectAgents[p.id], p.id)
  const last = options.find((o) => o.key === selected)
  const start = () => {
    if (!options.length || m.saved.pages.some((v) => v.projectId === p.id && !v.separate)) m.create(p.id)
    else if (last || options.length === 1) (last || options[0]).select()
    else choose(true)
  }
  const edit = () => {
    peek.hide()
    m.setPopup({ kind: 'project', project: p })
  }
  const pin = () => {
    peek.hide()
    void m.save({ type: 'project', project: { ...p, pinned: !p.pinned } })
  }
  const actions = (context: boolean) => {
    const M = context ? Context : Menu
    return (
      <>
        <M.Item onSelect={() => requestAnimationFrame(() => choose(true))}>
          <SquarePen />
          新建对话
        </M.Item>
        <M.Item onSelect={() => m.setPopup({ kind: 'search', project: p })}>
          <Search />
          在项目中搜索
        </M.Item>
        <M.Separator />
        <M.Item onSelect={pin}>
          {p.pinned ? <PinOff /> : <Pin />}
          {p.pinned ? '取消置顶' : '置顶项目'}
        </M.Item>
        <M.Item onSelect={edit}>
          <Pencil />
          重命名项目
        </M.Item>
        <M.Item onSelect={() => void copyText(m, p.path)}>
          <Copy />
          复制工作目录
        </M.Item>
        <M.Item className="danger" onSelect={() => m.setPopup({ kind: 'removeProject', project: p })}>
          <FolderMinus />
          移除项目
        </M.Item>
      </>
    )
  }
  return (
    <>
      <Context.Root
        modal={false}
        onOpenChange={(v) => {
          if (v) peek.hide()
        }}
      >
        <Context.Trigger asChild>
          <div className={'nav-line project' + (menu ? ' held' : '')} data-project={p.id}>
            <button
              className="nav-name"
              data-has-draft={m.saved.pages.some((v) => v.dirty && v.projectId === p.id) || undefined}
              aria-expanded={opened}
              onPointerEnter={(e) => {
                if (!menu)
                  peek.show(e.currentTarget, () => (
                    <>
                      {' '}
                      <div>
                        <FolderClosed />
                        <strong>{p.name}</strong>
                        <button aria-label="置顶项目" className="icon" onClick={pin}>
                          {p.pinned ? <PinOff /> : <Pin />}
                        </button>
                      </div>
                      <div>
                        <MessageCircle />
                        {chats.length} 次聊天{count > 0 ? ' · ' + count + ' 个活跃聊天' : ''}
                      </div>
                      {p.device ? (
                        <div className="origin-path">
                          <FolderClosed />
                          {m.stations.list.find((d) => d.id === p.device)?.name} · {p.path}
                        </div>
                      ) : (
                        <Location m={m} id={p.id} path={p.path} />
                      )}
                      <button className="rule" onClick={edit}>
                        <Pencil />
                        重命名项目
                      </button>
                    </>
                  ))
              }}
              onPointerLeave={peek.leave}
              onClick={() => {
                m.fold(p.id)
                peek.hide()
              }}
            >
              {opened ? <FolderOpen /> : <FolderClosed />}
              <span>{p.name}</span>
              {p.pinned && <Pin className="tiny" />}
              {!opened && (waiting || failed || count > 0) && (
                <ChatStatus phase={waiting ? 'waiting' : failed ? 'failed' : 'working'} unread={false} />
              )}
            </button>

            <div className="row-tools">
              <Menu.Root
                open={menu}
                onOpenChange={(v) => {
                  setMenu(v)
                  peek.hide()
                }}
                modal={false}
              >
                <Menu.Trigger className="icon small" aria-label={'更多操作 ' + p.name}>
                  <Ellipsis />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content
                    side="right"
                    sideOffset={8}
                    align="start"
                    className="menu"
                    onCloseAutoFocus={(e) => e.preventDefault()}
                  >
                    {actions(false)}
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
              <Menu.Root open={choosing} onOpenChange={choose} modal={false}>
                <Menu.Trigger
                  asChild
                  onPointerDown={(e) => {
                    if (e.button === 0) {
                      e.preventDefault()
                      drag.newDrag(e, p.id)
                    }
                  }}
                >
                  <button
                    className="icon small"
                    data-has-draft={
                      m.saved.pages.some((v) => v.dirty && v.projectId === p.id) || undefined
                    }
                    title="在这个项目中新建对话"
                    aria-label={'新建对话 ' + p.name}
                    onClick={start}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      choose(true)
                    }}
                  >
                    <SquarePen />
                  </button>
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content className="menu agent-options" side="right" align="start" sideOffset={6}>
                    <OtherDrafts m={m} project={p} />
                    {!options.length && <Menu.Label>暂无可用 Agent</Menu.Label>}
                    {programItems(groups, last?.key)}
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            </div>
          </div>
        </Context.Trigger>
        <Context.Portal>
          <Context.Content
            className="menu"
            collisionPadding={10}
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {actions(true)}
          </Context.Content>
        </Context.Portal>
      </Context.Root>
      <Fold open={opened}>
        {chats.slice(0, 6).map((h) => (
          <ChatLine m={m} drag={drag} key={h.id} chat={h} sub shortcut={shortcuts.get(h.id)} />
        ))}
        {chats.length > 6 && (
          <button className="showall" onClick={() => m.setPopup({ kind: 'search', project: p })}>
            查看全部 {chats.length} 条
          </button>
        )}
      </Fold>
    </>
  )
}
// Keep the native scroll extent and Radix fold height exact while long
// histories only mount the menus and status controls near the viewport.
const chunkSize = 18
function ChatBlock({
  index,
  items,
  draw,
}: {
  index: number
  items: Chat[]
  draw: (chat: Chat) => React.ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(index === 0)
  useLayoutEffect(() => {
    const el = box.current!
    const root = el.closest('.nav-scroll, .results')
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
      root,
      rootMargin: '600px 0px',
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      className="chat-block"
      ref={box}
      style={{ height: 'calc(var(--row-h) * ' + items.length + ')' }}
    >
      {visible && items.map(draw)}
    </div>
  )
}
export function RecentChats({
  items,
  children,
}: {
  items: Chat[]
  children: (chat: Chat) => React.ReactNode
}) {
  if (items.length <= chunkSize * 3) return items.map(children)
  return Array.from({ length: Math.ceil(items.length / chunkSize) }, (_, i) => (
    <ChatBlock
      key={i}
      index={i}
      items={items.slice(i * chunkSize, (i + 1) * chunkSize)}
      draw={children}
    />
  ))
}
function sortRecent(a: Chat, b: Chat) {
  return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updated - a.updated
}
export function Sidebar({ m, drag }: Props) {
  const rail = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (!m.popup) return watchHints(rail.current!, m.keys)
  }, [m.saved.sidebar, m.popup, m.keys])
  const { projects, recent, byProject } = useMemo(() => {
    const projects = m.profile.projects
      .filter(
        (p) =>
          p.device ||
          m.servers.visible(p.id) ||
          Object.entries(m.saved.bindings).some(
            ([id, b]) => b.project === p.id && m.servers.visible(id),
          ),
      )
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
    const recent = m.profile.chats.filter((h) => !h.archived && m.servers.visible(h.id)).sort(sortRecent)
    const byProject = new Map(projects.map((p) => [p.id, [] as Chat[]]))
    for (const chat of recent) if (chat.projectId) byProject.get(chat.projectId)?.push(chat)
    return { projects, recent, byProject }
  }, [m.profile, m.servers.filter])
  const open = new Map(
    ids(m.boardOpened ? m.visibleTree : null)
      .slice(0, 9)
      .map((id, i) => [id, i + 1]),
  )
  const expanded = !m.saved.folded.includes('projects')
  return (
    <aside className="rail" ref={rail}>
      <div className="rail-drag" data-tauri-drag-region>
        {m.saved.sidebar && !m.view && <LayoutMenu m={m} />}
        <button aria-label="折叠侧栏" className="icon" onClick={m.toggleSide}>
          <PanelLeftClose />
        </button>
      </div>
      <div className="rail-heading">
        <button aria-label="返回首页" title="PaneTide" className="brand-home" onClick={m.goHome}>
          <span className="wordmark" />
        </button>
        <span className="spacer" />
        <button
          className="icon sync-history"
          aria-label="同步历史"
          title="同步历史"
          disabled={m.syncing}
          onClick={() => void m.refresh()}
        >
          <RefreshCw className={m.syncing ? 'spin' : ''} />
        </button>
        <button
          className="icon search-chats"
          aria-label="搜索聊天"
          title="搜索聊天"
          aria-keyshortcuts={m.keys.mac ? 'Meta+K' : 'Control+Shift+K'}
          onClick={() => m.setPopup({ kind: 'search' })}
        >
          <Search />
          <kbd className="key-hint" aria-hidden>
            {m.keys.hint('K')}
          </kbd>
        </button>
      </div>
      <ServerPicker m={m} value={m.servers.filter} choose={m.servers.select} all />
      <div className="nav-actions">
        <button
          aria-keyshortcuts={m.keys.mac ? 'Meta+N' : 'Control+Shift+N'}
          data-has-draft={m.saved.pages.some((p) => !p.projectId && p.dirty) || undefined}
          title={m.saved.pages.some((p) => !p.projectId && p.dirty) ? '继续草稿' : undefined}
          onPointerDown={(e) => drag.newDrag(e)}
          onClick={() => void m.create()}
        >
          <SquarePen />
          {m.servers.get(m.destination)?.c.direct && !m.servers.get(m.destination)?.c.station
            ? '新建终端'
            : '新建对话'}
          <kbd className="key-hint" aria-hidden>
            {m.keys.hint('N')}
          </kbd>
        </button>
        <AgentMenu m={m} />
      </div>
      <div ref={smoothList} className="nav-scroll">
        {(m.stations.snapshot || m.servers.list.some((x) => !x.c.direct)) && (
          <Group m={m} id="projects" label="项目">
            <button
              className="icon small"
              aria-label="新增项目"
              onClick={() => {
                m.setPopup({ kind: 'project' })
              }}
            >
              <Plus />
            </button>
          </Group>
        )}
        <Fold open={expanded}>
          {projects.map((p) => (
            <ProjectRow
              key={p.id}
              p={p}
              m={m}
              drag={drag}
              chats={byProject.get(p.id)!}
              shortcuts={open}
            />
          ))}
        </Fold>
        <Group m={m} id="recent" label="最近" />
        <Fold open={!m.saved.folded.includes('recent')}>
          <RecentChats items={recent}>
            {(v) => {
              // Project and Recent can contain the same chat. Keep its
              // shortcut beside the primary row and show it just once.
              const visible =
                (v.id === m.active || open.has(v.id)) &&
                v.projectId !== null &&
                expanded &&
                !m.saved.folded.includes(v.projectId) &&
                !!byProject
                  .get(v.projectId)
                  ?.slice(0, 6)
                  .some((item) => item.id === v.id)
              return (
                <ChatLine
                  m={m}
                  drag={drag}
                  key={v.id}
                  chat={v}
                  shortcut={visible ? undefined : open.get(v.id)}
                  primaryVisible={visible}
                />
              )
            }}
          </RecentChats>
        </Fold>
      </div>
      <QuotaRail m={m} />
      <div className="nav-actions tools">
        {
          <button aria-pressed={m.view === 'plugins'} onClick={() => m.showView('plugins')}>
            <Plug />
            插件管理
          </button>
        }
        <button
          aria-pressed={m.view === 'remote'}
          onClick={() => {
            m.servers.inspect(null)
            m.showView('remote')
          }}
        >
          <Server />
          设备管理
        </button>
        <button aria-pressed={m.view === 'appearance'} onClick={() => m.showView('appearance')}>
          <Palette />
          外观设置
        </button>
        <div className="profile-nav">
          <button aria-pressed={m.view === 'identity'} onClick={() => m.showView('identity')}>
            <span className="avatar">
              {(m.stations.snapshot?.username || '本').slice(0, 1).toUpperCase()}
            </span>
            <span>{m.stations.snapshot?.username || '本地账户'}</span>
          </button>
        </div>
      </div>
      <div
        className="side-sash"
        onPointerDown={drag.sideDrag}
        role="separator"
        aria-orientation="vertical"
      />
    </aside>
  )
}
