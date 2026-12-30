import { useState, type ReactNode } from 'react'
import { LoaderCircle, Trash2 } from 'lucide-react'

export function InstallPlugin({
  name,
  damaged,
  busy,
  progress,
  ready,
  install,
}: {
  name: string
  damaged?: boolean
  busy: boolean
  progress: boolean
  ready: boolean
  install: () => void
}) {
  const label = damaged ? '重新安装' : '安装'
  return (
    <button
      aria-label={label + name}
      disabled={busy || !ready}
      className="plugin-install"
      onClick={install}
    >
      {progress ? <LoaderCircle className="spin" /> : label}
    </button>
  )
}

export function RemovePlugin({
  name,
  busy,
  remove,
  children,
}: {
  name: string
  busy: boolean
  remove: () => Promise<boolean>
  children?: ReactNode
}) {
  const [confirm, ask] = useState(false)
  return (
    <div className="plugin-removal">
      {confirm ? (
        <div className="plugin-confirm" role="group" aria-label="确认操作">
          <span>{children || '卸载' + name + '并清除本机权限和操作记录？'}</span>
          <button disabled={busy} autoFocus className="secondary" onClick={() => ask(false)}>
            取消
          </button>
          <button
            disabled={busy}
            className="primary destructive"
            onClick={async () => {
              await remove()
            }}
          >
            {busy && <LoaderCircle className="spin" />}确认卸载
          </button>
        </div>
      ) : (
        <button className="remote-action danger" disabled={busy} onClick={() => ask(true)}>
          <Trash2 size={15} />
          卸载插件
        </button>
      )}
    </div>
  )
}
