import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useState } from 'react'
import { Toast } from './Feedback'
import './windowControls.css'

// These controls belong to the application window. They stay in the same
// position while the sidebar, account gate and individual panels move.
export function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  const [failure, fail] = useState('')
  useEffect(() => {
    let live = true
    let timer = 0
    const read = async () => {
      try {
        const next = await getCurrentWindow().isMaximized()
        if (live) setMaximized(next)
      } catch {
        // A window being closed may no longer respond to state queries.
      }
    }
    const changed = () => {
      clearTimeout(timer)
      timer = window.setTimeout(read, 120)
    }
    void read()
    window.addEventListener('resize', changed)
    return () => {
      live = false
      clearTimeout(timer)
      window.removeEventListener('resize', changed)
    }
  }, [])
  const zoom = maximized ? '还原窗口' : '最大化窗口'
  const act = async (name: 'close' | 'minimize' | 'toggleMaximize', title: string) => {
    try {
      // close emits CloseRequested just like Alt+F4. The backend decides
      // whether to park the workspace or actually close a signed-out window.
      await getCurrentWindow()[name]()
      fail('')
    } catch {
      fail('无法' + title + '，请重试')
    }
  }
  return (
    <>
      <div
        className="window-lights"
        role="group"
        aria-label="窗口控制"
        onMouseDown={(e) => e.preventDefault()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="light-close"
          aria-label="关闭窗口"
          title="关闭窗口"
          onClick={() => void act('close', '关闭窗口')}
        >
          <span>
            <svg viewBox="0 0 14 14" aria-hidden>
              <path d="m4.35 4.35 5.3 5.3m0-5.3-5.3 5.3" />
            </svg>
          </span>
        </button>
        <button
          type="button"
          className="light-minimize"
          aria-label="最小化窗口"
          title="最小化窗口"
          onClick={() => void act('minimize', '最小化窗口')}
        >
          <span>
            <svg viewBox="0 0 14 14" aria-hidden>
              <path d="M3.75 7h6.5" />
            </svg>
          </span>
        </button>
        <button
          type="button"
          className="light-zoom"
          aria-label={zoom}
          title={zoom}
          onClick={() => void act('toggleMaximize', zoom)}
        >
          <span>
            <svg viewBox="0 0 14 14" aria-hidden>
              <path
                d={
                  maximized
                    ? 'M3.2 6.45h3.25V3.2zM10.8 7.55H7.55v3.25z'
                    : 'M4.2 4.2h4.15L4.2 8.35zM9.8 9.8H5.65L9.8 5.65z'
                }
              />
            </svg>
          </span>
        </button>
      </div>
      {failure && <Toast message={failure} close={() => fail('')} />}
    </>
  )
}
