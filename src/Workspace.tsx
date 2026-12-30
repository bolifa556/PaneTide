import { AppUpdate } from './AppUpdate'
import { routeTransport, type TransportUpdate } from './connectionHealth'
import { LayoutMenu } from './LayoutMenu'
import { useDiscoverPrograms } from './newChat'
import { SSHVerification } from './HostForm'
import { useEffect, useState, useLayoutEffect, useRef } from 'react'
import { listen } from '@tauri-apps/api/event'
import type { CSSProperties } from 'react'
import type { Connection } from './types'
import { PanelLeftOpen, X } from 'lucide-react'
import { useWorkspace, type Model } from './useWorkspace'
import { useDrag, fitAfterLayout } from './drag'
import { Sidebar } from './Sidebar'
import { lazy, Suspense } from 'react'
const Board = lazy(() => import('./Board').then((module) => ({ default: module.Board })))
import { Dialogs } from './Dialogs'
const Settings = lazy(() => import('./Settings').then((module) => ({ default: module.Settings })))
import { useBridge } from './bridge'
import { PluginSetup } from './PluginSettings'
import { Approval, RunningTools } from './Approval'
import './workspace.css'
import { dragBackground } from './windowDrag'
import type { useWallpaper } from './wallpaper'

export default function Workspace({
  connection,
  wallpaper,
  layoutKey,
}: {
  wallpaper: ReturnType<typeof useWallpaper>
  layoutKey: string
  connection: Connection
}) {
  // Ignore late hide/wake notifications without tearing down the board.
  const [{ hidden }, setWindowState] = useState({ hidden: false, generation: 0 })
  useEffect(() => {
    const update = (generation: number, hidden: boolean) =>
      setWindowState((old) => (generation > old.generation ? { generation, hidden } : old))
    const events = [
      listen<TransportUpdate>('panetide-transport', ({ payload }) => routeTransport(payload)),
      listen<number>('panetide-park', ({ payload }) => update(payload, true)),
      listen<{ generation: number }>('panetide-wake', ({ payload }) =>
        update(payload.generation, false),
      ),
    ]
    return () => {
      for (const event of events) void event.then((remove) => remove())
    }
  }, [])
  const model = useWorkspace(connection, hidden, wallpaper, layoutKey)
  useDiscoverPrograms(model.programs(), model.profile.account, hidden)

  useEffect(() => {
    const state = window as Window & { panetideJobs?: number }
    state.panetideJobs = new Set([
      ...model.launches,
      ...Object.entries(model.activity.values)
        .filter(([, v]) => v === 'working' || v === 'waiting')
        .map(([id]) => id),
    ]).size
    return () => {
      delete state.panetideJobs
    }
  }, [model.activity.values, model.launches])
  const drag = useDrag(model)
  const rail = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const slot = rail.current!
    const slide = slot
      .getAnimations()
      .find((a) => 'transitionProperty' in a && a.transitionProperty === 'width')
    if (!slide) return
    const app = slot.parentElement!
    app.dataset.slidingRail = ''
    let live = true
    const finish = () => {
      if (!live) return
      delete app.dataset.slidingRail
      fitAfterLayout()
    }
    void slide.finished.then(finish, finish)
    return () => {
      live = false
      delete app.dataset.slidingRail
    }
  }, [model.saved.sidebar])
  const available = model.servers.list.filter((s) => !s.c.direct && !s.c.station)
  const device = useBridge(model.setToast, model.localDevice.id, hidden, false, '@device')
  const settingsSlot =
    model.view === 'remote' ? available.find((s) => s.id === model.scope)?.id : undefined
  const [requests, setRequests] = useState<string[]>([])
  const next = device.approval ? '@device' : requests.find((id) => available.some((x) => x.id === id))
  return (
    <div
      data-parked-window={hidden || undefined}
      onPointerDown={dragBackground}
      className={
        'app' +
        (!model.saved.sidebar ? ' collapsed' : '') +
        (model.look.compact ? ' compact' : '') +
        (model.keys.mac ? ' mac' : '')
      }
      style={
        {
          '--rail': model.saved.width + 'px',
        } as CSSProperties
      }
    >
      <SSHVerification />
      <div
        ref={rail}
        className="rail-slot"
        inert={!model.saved.sidebar || !!model.servers.editor}
        aria-hidden={!model.saved.sidebar}
      >
        <Sidebar m={model} drag={drag} />
      </div>
      <main data-page={model.view ?? (model.home ? 'home' : 'chat')}>
        {!model.saved.sidebar && (
          <div className="window-area" data-tauri-drag-region>
            {model.home && !model.view && <LayoutMenu m={model} />}
            {(model.home || model.view) && (
              <button className="icon" onClick={model.toggleSide} aria-label="展开侧栏">
                <PanelLeftOpen />
              </button>
            )}
          </div>
        )}
        {model.home && !model.view && (
          <div className="empty">
            <span className="brand-mark" aria-hidden="true" />
            <h1>
              欢迎来到 <span>PaneTide</span>
            </h1>
            {!model.servers.saved.length && model.stations.snapshot?.local && (
              <button
                className="secondary welcome-local"
                onClick={() => {
                  model.showView('remote')
                  model.stations.inspect(model.stations.snapshot!.local.id)
                }}
              >
                使用本机
              </button>
            )}
            {!model.servers.saved.length && (
              <button className="secondary welcome-add" onClick={() => void model.addServer()}>
                ＋ 添加服务器
              </button>
            )}
            {model.servers.saved.length > 0 &&
              !model.servers.list.length &&
              !model.servers.loading.length && (
                <button className="secondary welcome-add" onClick={() => model.showView('remote')}>
                  管理服务器
                </button>
              )}
          </div>
        )}

        {model.boardOpened && (
          <Suspense fallback={null}>
            <Board m={model} drag={drag} />
          </Suspense>
        )}

        {available.map(({ id, c }) => (
          <ServerBridge
            key={c.device.route + id}
            slot={id}

            c={c}
            m={model}
            hidden={hidden}
            visible={settingsSlot === id}
            first={next === id}
            queue={setRequests}
          />
        ))}
        {model.view && settingsSlot === undefined && (
          <Suspense fallback={null}>
            <Settings key={model.view} m={model} b={device} />
          </Suspense>
        )}
        {/* Finishing an external step must not require keeping its settings page open. */}
        {(['browser', 'desktop'] as const).map((id) => {
          const opts = device.caps.preparing?.[id]
          if (!opts || (model.view === 'plugins' && (!model.pluginPage || model.pluginPage === id)))
            return null
          if (id === 'browser' ? !opts.browsers.length : !Object.keys(opts.apps).length) return null
          return <PluginSetup key={id} id={id} b={device} opts={opts} background />
        })}
        {device.approval && <Approval m={model} b={device} key={device.approval.id} />}
      </main>
      <RunningTools b={device} m={model} />
      <AppUpdate model={model} />
      {model.popup && next === undefined && <Dialogs key={model.popup.kind} m={model} />}
      {model.toast && (
        <div className="toast" role="status">
          {model.toast}
          <button className="icon" aria-label="关闭提示" onClick={() => model.setToast('')}>
            <X />
          </button>
        </div>
      )}
      <div hidden className="drop-shadow" ref={drag.shadow} />
    </div>
  )
}

function ServerBridge({
  slot,
  c,
  m,
  hidden,
  visible,
  first,
  queue,
}: {
  slot: string
  c: Connection
  m: Model
  hidden: boolean
  visible: boolean
  first: boolean
  queue: React.Dispatch<React.SetStateAction<string[]>>
}) {
  const b = useBridge(
    m.setToast,
    c.device.route,
    hidden,
    c.profile.devices.some((d) => d.id !== c.device.id && !!d.route),
    slot,
  )
  const pending = !!b.approval
  useEffect(() => {
    if (!pending) return
    queue((q) => [...q, slot])
    return () => queue((q) => q.filter((x) => x !== slot))
  }, [pending, slot, queue])
  return (
    <>
      {visible && m.view && (
        <Suspense fallback={null}>
          <Settings m={m} b={b} key={m.view} />
        </Suspense>
      )}
      {first && b.approval && <Approval m={m} b={b} key={b.approval.id} />}
    </>
  )
}
