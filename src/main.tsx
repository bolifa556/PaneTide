import { createRoot } from 'react-dom/client'
import { useEffect, useState, type CSSProperties } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { applyLook, lastAppearance } from './preferences'
import { prepareStore } from './desktopStore'
import { AccountGate } from './AccountGate'
import { InlineError, Toast } from './Feedback'
import { WindowControls } from './WindowControls'
import { localOS } from './devicePath'
import type { DesktopInfo } from './useServers'
import './base.css'
import './motion.css'

document.documentElement.dataset.platform = localOS()

// Some webviews switch :focus-visible on when a modifier alone is pressed.
// Keep pointer focus quiet until the user navigates with the keyboard.
document.addEventListener(
  'pointerdown',
  () => {
    document.documentElement.dataset.pointerFocus = 'true'
  },
  true,
)
document.addEventListener(
  'keydown',
  (event) => {
    if (
      event.key === 'Tab' ||
      (!event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.startsWith('Arrow') &&
        !(
          event.target instanceof Element &&
          event.target.closest('input,textarea,[contenteditable=true]')
        ))
    )
      delete document.documentElement.dataset.pointerFocus
  },
  true,
)

function Ready({ failed = false, platform = localOS() }: { failed?: boolean; platform?: string }) {
  const [rolledBack, set] = useState(false)
  useEffect(() => {
    // The window starts hidden. Do not wait for a frame callback in a hidden
    // WebView, where the OS can pause painting until after show().
    void invoke('window_ready').catch(() => {})
    if (!failed)
      void invoke<boolean>('update_health')
        .then((result) => {
          if (result === true) set(true)
        })
        .catch(() => {})
  }, [failed])
  return (
    <>
      {(platform === 'windows' || platform === 'linux') && <WindowControls />}
      {rolledBack && <Toast error message="新版本未能启动，已恢复原版本。" close={() => set(false)} />}
    </>
  )
}
const root = createRoot(document.getElementById('root')!, { onUncaughtError: (error) => failed(error) })
function failed(reason: unknown) {
  root.render(
    <div className="surface">
      <div className="workspace-backdrop" aria-hidden="true" />
      <div className="launch-error" data-tauri-drag-region>
        <section>
          <h1>无法打开 PaneTide</h1>
          <InlineError message={reason || '无法读取本机数据'} />
          <button className="primary" onClick={() => location.reload()}>
            重试
          </button>
        </section>
      </div>
      <Ready failed />
    </div>,
  )
}
async function enter(primary?: boolean) {
  try {
    const [{ default: Workspace }, { initDesktop }, { PeekProvider }, { useWallpaper }, info] =
      await Promise.all([
        import('./Workspace'),
        import('./useServers'),
        import('./Peek'),
        import('./wallpaper'),
        invoke<DesktopInfo>('desktop_info'),
        prepareStore(primary),
      ])
    const desktop = initDesktop(info)
    const initial = lastAppearance()
    applyLook(initial.look)
    function Desktop() {
      const wallpaper = useWallpaper(initial.wall || 'panetide.desktop.wall', !!initial.wall)
      return (
        <div
          className="surface"
          style={
            wallpaper.url
              ? ({ '--local-wall': 'url(' + wallpaper.url + ')' } as CSSProperties)
              : undefined
          }
        >
          <div className="workspace-backdrop" aria-hidden="true" />
          <Workspace connection={desktop.local} layoutKey={desktop.key} wallpaper={wallpaper} />
          <Ready platform={info.platform} />
        </div>
      )
    }
    root.render(
      <PeekProvider>
        <Desktop />
      </PeekProvider>,
    )
  } catch (e) {
    failed(e)
  }
}
applyLook(lastAppearance().look)
void invoke<{ active: boolean; previous?: string; primary?: boolean; platform?: string }>('local_status')
  .then((status) => {
    if (status.active) return enter(status.primary)
    root.render(
      <>
        <AccountGate previous={status.previous ?? ''} enter={enter} />
        <Ready platform={status.platform} />
      </>,
    )
  })
  .catch(failed)
