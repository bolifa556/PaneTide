import { PeekProvider } from './Peek'
import { createRoot } from 'react-dom/client'
import { useEffect, useState, type CSSProperties } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { applyLook, lastAppearance } from './preferences'
import { useWallpaper } from './wallpaper'
import { initDesktop, type DesktopInfo } from './useServers'
import type { Connection } from './types'
import Workspace from './Workspace'
import './base.css'
import './motion.css'

import { AccountGate } from './AccountGate'
import { prepareStore } from './desktopStore'
function Healthy() {
  const [failed, rollback] = useState(false)
  useEffect(() => {
    void invoke<boolean>('update_health')
      .then((rolledBack) => {
        if (rolledBack === true) rollback(true)
      })
      .catch(() => {})
  }, [])
  return failed ? (
    <div className="toast" role="alert">
      新版本未能启动，已恢复原版本。<button onClick={() => rollback(false)}>关闭</button>
    </div>
  ) : null
}
function App() {
  const [initial] = useState(() => lastAppearance())
  const [desktop, setDesktop] = useState<{ local: Connection; key: string }>()
  const [error, setError] = useState('')
  const wallpaper = useWallpaper(initial.wall || 'panetide.desktop.wall', !!initial.wall)
  useEffect(() => {
    invoke<DesktopInfo>('desktop_info')
      .then((info) => setDesktop(initDesktop(info)))
      .catch((e) => setError(String(e)))
  }, [])
  return (
    <div
      className="surface"
      style={
        wallpaper.url ? ({ '--local-wall': 'url(' + wallpaper.url + ')' } as CSSProperties) : undefined
      }
    >
      <div className="workspace-backdrop" aria-hidden="true" />
      {desktop ? (
        <>
          <Workspace connection={desktop.local} layoutKey={desktop.key} wallpaper={wallpaper} />
          <Healthy />
        </>
      ) : (
        <div className="splash">
          {error || <span className="brand-mark" role="img" aria-label="PaneTide" />}
        </div>
      )}
    </div>
  )
}
applyLook(lastAppearance().look)
const root = createRoot(document.getElementById('root')!)
function enter() {
  return prepareStore().then(() => {
    applyLook(lastAppearance().look)
    root.render(
      <PeekProvider>
        <App />
      </PeekProvider>,
    )
  })
}
void invoke<{ active: boolean; previous?: string }>('local_status')
  .then((status) => {
    if (status.active) return enter()
    applyLook(lastAppearance().look)
    root.render(
      <>
        <AccountGate previous={status.previous ?? ''} enter={enter} />
        <Healthy />
      </>,
    )
  })
  .catch((e) =>
    root.render(
      <div className="splash" role="alert">
        无法读取本机数据 · {String(e)}
      </div>,
    ),
  )
