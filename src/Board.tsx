import { pageKey, draftKey, restoreDraft, type SavedDraft } from './drafts'
import { Temporary } from './Environment'
import { InlineError } from './Feedback'
import { ChatAgent, WorkspaceOffline } from './ChatAgent'
import { PaneInfo } from './Servers'
import { CatalogContext } from './catalog'
import { slotOf } from './routes'
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointer } from 'react'
import {
  Redo2,
  Server,
  History,
  ChevronDown,
  Columns2,
  Rows2,
  PanelsTopLeft,
  Grid2x2,
  LockKeyhole,
} from 'lucide-react'
import { ContextMenu as Context, DropdownMenu as Menu } from 'radix-ui'
import { balance, dividerDrag } from './dividers'
import { arrange, ids, setRatio, type Rect, type Tree } from './layout'
import { finishBoardMotion } from './boardMotion'
import { ChatActions, ChatContext, LayoutActions, HidePane } from './ConversationMenu'
import { Terminal } from './Terminal'
import { lazy, Suspense } from 'react'
import { PaneFrame } from './PaneFrame'
import { DraftHeader } from './ComposePane'
const Conversation = lazy(() => import('./Conversation'))
import type { Model } from './useWorkspace'
import { pointer, fitAfterLayout, type Drag } from './drag'
import type { Chat } from './types'
function apply(el: HTMLElement | null, b: Rect, previous?: Rect) {
  if (!el) return
  const style = el.style
  if (previous?.x !== b.x) style.left = b.x + 'px'
  if (previous?.y !== b.y) style.top = b.y + 'px'
  if (previous?.w !== b.w) style.width = b.w + 'px'
  if (previous?.h !== b.h) style.height = b.h + 'px'
}
function ContextMenu({ m, chat, reconnect }: { m: Model; chat: Chat; reconnect: () => void }) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon small" aria-label="对话操作">
        <ChevronDown />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="menu"
          sideOffset={5}
          align="start"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <ChatActions m={m} chat={chat} reconnect={reconnect} />
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}
export function Board({ m, drag }: { m: Model; drag: Drag }) {
  // Hold only the rendering handles for mounted panes, never an account snapshot.
  const surfaces = useRef(
    new Map<
      string,
      {
        pane?: string
        route: string
        catalog: NonNullable<ReturnType<typeof m.servers.get>>['catalog'] | null
        key: string
        scope?: string
        station?: string
      }
    >(),
  )
  const drafts = useRef(new Map<string, SavedDraft>())
  useLayoutEffect(() => {
    const mounted = new Set([...ids(m.tree), ...m.retained])
    for (const id of surfaces.current.keys()) if (!mounted.has(id)) surfaces.current.delete(id)
    for (const id of drafts.current.keys()) {
      const slot = slotOf(id)
      if (!mounted.has(id) || (!m.servers.get(slot) && !surfaces.current.has(id)))
        drafts.current.delete(id)
    }
  }, [m.tree, m.retained, m.servers.errors, m.servers.loading])
  const [cycles, setCycles] = useState<Record<string, number>>({})
  const reconnectChat = (id: string) => {
    if (m.liveChats.current.get(id)?.resumeTransport()) return
    m.resumeChat(id)
    const slot = slotOf(m.profile.chats.find((c) => c.id === id)?.runtimeId ?? id)
    if (!m.servers.get(slot)) {
      void m.servers.connect(slot).catch((e) => m.setToast(String(e)))
      return
    }
    setCycles((c) => ({ ...c, [id]: (c[id] || 0) + 1 }))
  }
  useLayoutEffect(() => {
    if (m.view || m.home || m.popup) return
    const handle = (e: KeyboardEvent) => {
      if (
        (m.keys.mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) ||
        e.isComposing ||
        e.defaultPrevented ||
        document.querySelector('[role=dialog],.image-viewer')
      )
        return
      const edge = (
        { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' } as const
      )[e.code as 'ArrowLeft']
      if (
        !(edge
          ? e.altKey && !e.shiftKey
          : !e.altKey && (e.shiftKey ? ['KeyL', 'KeyR'].includes(e.code) : e.code === 'KeyJ'))
      )
        return
      const item = document.querySelector<HTMLElement>(
        '.menu[data-state=open] [data-pane-action="' + e.code + '"]',
      )
      if (item) {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) item.click()
        return
      }
      if (document.querySelector('.menu[data-state=open]')) return
      const id = m.active,
        chat = m.profile.chats.find((c) => c.id === id)
      const page = m.page(id)
      if (!chat && (!page || (!edge && e.code !== 'KeyL'))) return
      if (chat && e.code === 'KeyJ' && (chat.structured || chat.direct || chat.agent !== 'codex')) return
      if (e.code === 'KeyL' && m.tree?.kind !== 'split' && !m.locked.includes(id)) return
      e.preventDefault()
      e.stopPropagation()
      if (e.repeat) return
      if (edge) void m.create((chat ?? page!).projectId, edge, id)
      else if (e.code === 'KeyJ') m.toggleInput(id)
      else if (e.code === 'KeyL') m.toggleLock(id)
      else setCycles((c) => ({ ...c, [id]: (c[id] || 0) + 1 }))
    }
    window.addEventListener('keydown', handle, true)
    return () => window.removeEventListener('keydown', handle, true)
  })
  const board = useRef<HTMLDivElement>(null)
  const plane = useRef<HTMLDivElement>(null)
  const guide = useRef<HTMLDivElement>(null)
  const hidden = m.windowHidden || m.home || !!m.view
  const collapsed = !m.saved.sidebar
  const layout = useMemo(() => arrange(m.tree, 0, 0, collapsed), [m.tree, collapsed])
  // CSS fills a single pane synchronously. For splits reposition the children
  // during ResizeObserver delivery, before the very same frame is painted.
  // The observed plane is sized by CSS and never by its absolute children.
  const live = useRef({ tree: m.tree, zoom: m.zoom, collapsed })
  live.current = { tree: m.tree, zoom: m.zoom, collapsed }
  const paint = (w: number, h: number) => {
    const { tree, zoom, collapsed } = live.current
    if (!tree || zoom || tree.kind === 'leaf') return
    const grid = arrange(tree, w, h, collapsed)
    for (const [id, rect] of grid.panes) apply(document.getElementById('pane-' + id), rect)
    for (const sash of grid.sashes) apply(document.getElementById('sash-' + sash.id), sash.box)
  }
  useLayoutEffect(() => {
    const el = plane.current!
    let native = false,
      timer = 0,
      sizing = false
    let w = el.clientWidth,
      h = el.clientHeight
    const start = () => {
      if (sizing || board.current?.hidden || document.body.classList.contains('resizing')) return
      document.body.classList.add('window-sizing')
      sizing = true
    }
    const end = () => {
      native = false
      clearTimeout(timer)
      if (!sizing) return
      sizing = false
      document.body.classList.remove('window-sizing')
      fitAfterLayout()
    }
    const begin = () => {
      native = true
      clearTimeout(timer)
      start()
    }
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (!width || !height || (w === width && h === height)) return
      w = width
      h = height
      start()
      paint(w, h)
      clearTimeout(timer)
      if (!native && sizing) timer = window.setTimeout(end, 105)
    })
    observer.observe(el)
    window.addEventListener('panetide:resize-start', begin)
    window.addEventListener('panetide:resize-end', end)
    window.addEventListener('blur', end)
    return () => {
      finishBoardMotion()
      observer.disconnect()
      clearTimeout(timer)
      window.removeEventListener('panetide:resize-start', begin)
      window.removeEventListener('panetide:resize-end', end)
      window.removeEventListener('blur', end)
      if (sizing) document.body.classList.remove('window-sizing')
    }
  }, [])
  const scroll = useRef<{ x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const el = plane.current!
    const container = board.current!
    const play = m.transition.current
    m.transition.current = null
    if (hidden) {
      finishBoardMotion()
      return
    }
    if (!m.zoom && scroll.current) {
      container.scrollTo(scroll.current.x, scroll.current.y)
    }
    if (m.tree?.kind === 'split' && !m.zoom) paint(el.clientWidth, el.clientHeight)
    play?.(el)
  }, [m.tree, m.zoom, hidden, m.transition, collapsed])
  function resize(e: ReactPointer, id: string) {
    if (!m.tree || e.button !== 0 || !e.isPrimary || e.ctrlKey) return
    finishBoardMotion()
    const size = { w: plane.current!.clientWidth, h: plane.current!.clientHeight }
    const grid = arrange(m.tree, size.w, size.h, collapsed)
    const s = grid.sashes.find((s) => s.id === id)!
    const horizontal = s.axis === 'x'
    const initial = horizontal ? e.clientX : e.clientY
    const adjust = dividerDrag(s, grid.sashes)
    let last = s.offset
    let previous = grid
    // Divider motion only changes box coordinates, never the split tree's
    // membership. Resolve the affected nodes once for this pointer capture.
    const panes = Array.from(
      grid.panes.keys(),
      (key) => [key, document.getElementById('pane-' + key)] as const,
    )
    const sashes = grid.sashes.map((l) => document.getElementById('sash-' + l.id))
    const paint = (tree: Tree) => {
      const next = arrange(tree, size.w, size.h, collapsed)
      for (const [key, el] of panes) apply(el, next.panes.get(key)!, previous.panes.get(key))
      for (let i = 0; i < sashes.length; i++)
        apply(sashes[i], next.sashes[i].box, previous.sashes[i].box)
      previous = next
    }
    let tree = m.tree
    // When the divider moves, a full lower transcript should stay against
    // its editor. Short conversations stay with their header.
    const anchors: [HTMLElement, number][] = []
    if (!horizontal) {
      for (const [key, box] of grid.panes) {
        if (box.y !== s.box.y + 1) continue
        const host = document
          .getElementById('pane-' + key)
          ?.querySelector<HTMLElement>('.termhost:not(.reviewing)')
        const terminal = host?.querySelector<HTMLElement>('.xterm')
        if (!host || !terminal) continue
        const height = host.clientHeight
        const content = parseFloat(terminal.style.maxHeight)
        const footer = parseFloat(host.style.getPropertyValue('--overlap'))
        if (content + footer >= height - 24) anchors.push([host, height])
      }
      for (const [host, height] of anchors)
        host.style.setProperty('--split-top', 'calc(100% - ' + height + 'px)')
    }
    document.body.classList.add('resizing', horizontal ? 'ew' : 'ns')
    pointer(
      e,
      (x, y, free) => {
        const next = adjust(m.tree!, s.offset + (horizontal ? x : y) - initial, free)
        if (guide.current) {
          if (next.guide) apply(guide.current, next.guide)
          guide.current.hidden = !next.guide
        }
        if (next.offset === last) return
        last = next.offset
        tree = next.tree
        paint(tree)
      },
      (cancel) => {
        for (const [host] of anchors) host.style.removeProperty('--split-top')
        document.body.classList.remove('resizing', 'ew', 'ns')
        if (guide.current) guide.current.hidden = true
        if (cancel) paint(m.tree!)
        else if (tree !== m.tree) m.relayout(tree, false)
        fitAfterLayout()
      },
    )
  }
  const all = ids(m.tree)
  const chats = useMemo(() => new Map(m.profile.chats.map((c) => [c.id, c])), [m.profile.chats])
  return (
    <div
      ref={board}
      onScroll={(event) => {
        if (!m.zoom && !hidden)
          scroll.current = { x: event.currentTarget.scrollLeft, y: event.currentTarget.scrollTop }
      }}
      hidden={hidden}
      inert={hidden || !!m.popup}
      className={'board' + (m.zoom ? ' zooming' : '')}
    >
      <div
        ref={plane}
        className={m.tree?.kind === 'split' && !m.zoom ? 'plane split' : 'plane'}
        style={{ minWidth: m.zoom ? 0 : layout.bounds.w, minHeight: m.zoom ? 0 : layout.bounds.h }}
      >
        {[...all, ...m.retained].map((id, idx) => {
          const page = m.page(id)
          if (page) {
            const parked = idx >= all.length || (!!m.zoom && m.zoom !== id)
            return (
              <PaneFrame
                key={id}
                m={m}
                id={id}
                idx={idx}
                count={all.length}
                bar={<DraftHeader m={m} drag={drag} page={page} split={all.length > 1} />}
              >
                <CatalogContext.Provider key="body" value={null}>
                  <Suspense fallback={null}>
                    <Conversation
                      page={page}
                      chat={{
                        id,
                        agent: page.kind ?? 'custom',
                        name: page.label ?? '',
                        projectId: page.projectId,
                        cwd: '',
                        created: 0,
                        updated: 0,
                      }}
                      visible={!parked}
                      route=""
                      generation={0}
                      draft={restoreDraft(pageKey(id))}
                      model={m}
                      connected={false}
                    />
                  </Suspense>
                </CatalogContext.Provider>
              </PaneFrame>
            )
          }
          const chat = chats.get(id)
          const slotId = slotOf(chat?.runtimeId ?? id),
            live = m.servers.get(slotId),
            saved = m.servers.saved.find((s) => s.id === slotId)
          // The execution device may change, but the draft and journal
          // belong to the original chat. Never key them to a fallback agent.
          const rootSlot = slotOf(id)
          const origin = m.servers.get(rootSlot)?.c
          const rootScope = m.servers.saved.find((s) => s.id === rootSlot)?.scope
          const stableKey = origin
            ? draftKey(origin, id)
            : rootScope
              ? m.servers.offlineKey(id, rootScope)
              : undefined
          if (live && stableKey) {
            const key = stableKey
            const prior = surfaces.current.get(id)
            surfaces.current.set(id, {
              pane: m.firstPosts.current.get(id)?.pane ?? (prior?.key === key ? prior.pane : undefined),
              route: live.c.device.route,
              catalog: live.catalog.forProgram(
                chat?.instance !== live.c.instance ? chat?.instance : undefined,
              ),
              key,
              scope: saved?.scope,
              station: live.c.station?.device,
            })
          }
          const surface = surfaces.current.get(id)
          if (!live && (!saved?.scope || surface?.scope !== saved.scope || !chat || idx >= all.length))
            surfaces.current.delete(id)
          if (
            !live &&
            idx < all.length &&
            chat?.structured &&
            saved?.scope &&
            !surfaces.current.has(id)
          ) {
            const key = stableKey
            if (key)
              surfaces.current.set(id, {
                key,
                scope: saved.scope,
                route: '',
                catalog: null,
                station: saved.binding?.device,
              })
          }
          if (!surfaces.current.has(id)) {
            if (idx >= all.length) return null
            const slot = slotId,
              opening = m.servers.loading.includes(slot)
            const issue = m.servers.errors[slot]?.replace(/^Error: /, '')
            const auth = issue?.includes('需要验证')
            const binding = m.servers.saved.find((s) => s.id === slot)?.binding
            const edit = () => m.showDevice({ kind: 'server', id: slot })
            return (
              <PaneFrame
                key={id}
                m={m}
                id={id}
                idx={idx}
                count={all.length}
                offline
                bar={
                  <>
                    {chat && <ChatAgent m={m} chat={chat} />}
                    <div className="handle">
                      <span>{chat?.name || m.servers.name(slot)}</span>
                    </div>
                    <Menu.Root modal={false}>
                      <Menu.Trigger className="icon small" aria-label="对话操作">
                        <ChevronDown />
                      </Menu.Trigger>
                      <Menu.Portal>
                        <Menu.Content className="menu" align="start">
                          <HidePane m={m} id={id} />
                        </Menu.Content>
                      </Menu.Portal>
                    </Menu.Root>
                    <span className="spacer" data-tauri-drag-region />
                  </>
                }
              >
                {opening ? <History aria-hidden /> : <Server />}
                <b>
                  {opening
                    ? '正在恢复对话…'
                    : binding
                      ? '设备已离线'
                      : auth
                        ? '需要验证身份'
                        : issue
                          ? '连接失败'
                          : '连接已断开'}
                </b>
                {!opening && <span>{m.servers.name(slot)}</span>}
                {!opening && (
                  <>
                    {issue && !auth && <InlineError message={issue} />}
                    <button
                      className="secondary"
                      onClick={() => void m.servers.connect(slot).catch(() => {})}
                    >
                      {auth ? '继续连接' : issue ? '重试' : '重新连接'}
                    </button>
                    {issue && !auth && (
                      <button className="remote-action" onClick={edit}>
                        查看详情
                      </button>
                    )}
                  </>
                )}
              </PaneFrame>
            )
          }
          if (!chat || chat.archived) return null
          const source = surfaces.current.get(id)!
          const key = source.key
          let draft = drafts.current.get(id)
          if (!draft || draft.key !== key) {
            draft = restoreDraft(key)
            drafts.current.set(id, draft)
          }
          const device = source.station
          const recovering = device
            ? m.stations.list.some((d) => d.id === device && !d.online)
            : m.servers.loading.includes(slotId)
          const retained = idx >= all.length
          const active = !retained && m.active === id,
            visible = !retained && (!m.zoom || m.zoom === id)

          return (
            <PaneFrame
              key={source.pane ?? id}
              m={m}
              id={id}
              idx={idx}
              count={all.length}
              bar={
                <>
                  {!chat.structured && <ChatAgent m={m} chat={chat} />}
                  <ChatContext m={m} chat={chat} reconnect={() => reconnectChat(id)}>
                    <div
                      className="handle"
                      title={m.servers.list.length === 1 ? chat.cwd : undefined}
                      data-locked={m.locked.includes(id) || undefined}
                      onPointerDown={(e) => {
                        if (!m.locked.includes(id)) drag.chatDrag(e, id)
                      }}
                      onDoubleClick={() => m.toggleZoom(id)}
                    >
                      {m.locked.includes(id) && (
                        <LockKeyhole className="pane-lock" aria-label="已锁定面板" />
                      )}
                      <PaneInfo m={m} chat={chat}>
                        <span>{chat.name}</span>
                      </PaneInfo>
                    </div>
                  </ChatContext>
                  <ContextMenu m={m} chat={chat} reconnect={() => reconnectChat(id)} />
                  {chat.direct && !m.servers.get(slotOf(id))?.c.station && <Temporary m={m} id={id} />}
                  {all.length === 1 && m.redoLayout ? (
                    <Context.Root modal={false}>
                      <Context.Trigger asChild>
                        <span className="spacer" data-tauri-drag-region />
                      </Context.Trigger>
                      <Context.Portal>
                        <Context.Content className="menu divider-menu" collisionPadding={8}>
                          <Context.Item onSelect={m.redoLayout}>
                            <Redo2 />
                            重做布局
                          </Context.Item>
                        </Context.Content>
                      </Context.Portal>
                    </Context.Root>
                  ) : (
                    <span className="spacer" data-tauri-drag-region />
                  )}
                </>
              }
            >
              {!retained && !chat.structured && (
                <>
                  <WorkspaceOffline m={m} chat={chat} />
                </>
              )}
              <CatalogContext.Provider key="body" value={source.catalog}>
                {chat.structured ? (
                  <Suspense fallback={null}>
                    <Conversation
                      visible={visible}
                      key={
                        chat.transfer
                          ? key +
                            ':' +
                            chat.runtimeId +
                            ':' +
                            ('revision' in chat.transfer ? chat.transfer.revision : 0)
                          : source.pane
                            ? undefined
                            : key
                      }
                      route={source.route}
                      generation={cycles[id] || 0}
                      chat={chat}
                      draft={draft}
                      model={m}
                      connected={!!live && !chat.missingRuntime}
                    />
                  </Suspense>
                ) : (
                  <Terminal
                    nativeInput={
                      !chat.direct && chat.agent === 'codex' && m.saved.nativeInput.includes(id)
                    }
                    workspace={chat.workspace}
                    draft={draft}
                    first={m.firstPosts.current.has(id)}
                    finishLaunch={m.finishLaunch}
                    agent={chat.agent}
                    station={!!device}
                    codexStation={!!device && chat.agent === 'codex'}
                    recovering={recovering}
                    route={source.route}
                    offline={!live && !recovering}
                    issue={m.servers.errors[slotId]}
                    reconnect={() => void m.servers.connect(slotId).catch((e) => m.setToast(String(e)))}
                    via={
                      live?.c.viaDevice
                        ? m.stations.list.find((d) => d.id === live.c.viaDevice)?.name
                        : undefined
                    }
                    generic={!!chat.direct || chat.agent !== 'codex'}
                    key={key + '-' + (cycles[id] || 0)}
                    id={id}
                    active={active}
                    retained={retained}
                    parkedWindow={m.windowHidden}
                    settingsHidden={visible && (!!m.view || m.windowHidden) && !recovering}
                    visible={visible && !hidden}
                    blocked={!!m.popup || hidden || recovering || !live}
                    look={m.saved.look}
                    fresh={m.fresh.current.has(id)}
                    onActivity={m.activity.set}
                    onReady={m.onReady}
                    onSubmitted={m.onSubmitted}
                  />
                )}
              </CatalogContext.Provider>
            </PaneFrame>
          )
        })}
        <div className="snap-guide" ref={guide} hidden aria-hidden />
        {!m.zoom &&
          layout.sashes.map((s) => (
            <Context.Root key={s.id} modal={false}>
              <Context.Trigger asChild>
                <div
                  className={'sash ' + s.axis}
                  id={'sash-' + s.id}
                  role="separator"
                  aria-label={s.axis === 'x' ? '调整左右宽度' : '调整上下高度'}
                  aria-orientation={s.axis === 'x' ? 'vertical' : 'horizontal'}
                  onPointerDown={(e) => resize(e, s.id)}
                  onDoubleClick={() => m.relayout(setRatio(m.tree!, s.id, 0.5))}
                />
              </Context.Trigger>
              <Context.Portal>
                <Context.Content
                  className="menu divider-menu"
                  collisionPadding={8}
                  onCloseAutoFocus={(e) => e.preventDefault()}
                >
                  <Context.Item onSelect={() => m.relayout(setRatio(m.tree!, s.id, 0.5))}>
                    {s.axis === 'x' ? <Columns2 /> : <Rows2 />} 均分两侧
                  </Context.Item>
                  <Context.Item onSelect={() => m.relayout(balance(m.tree!, s.id))}>
                    <PanelsTopLeft /> 均分当前组
                  </Context.Item>
                  <Context.Item onSelect={() => m.relayout(balance(m.tree!))}>
                    <Grid2x2 /> 均分整个看板
                  </Context.Item>
                  <LayoutActions m={m} />
                </Context.Content>
              </Context.Portal>
            </Context.Root>
          ))}
      </div>
    </div>
  )
}
