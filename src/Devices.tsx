import { useState } from 'react'
import { Check, RefreshCw, X } from 'lucide-react'
import type { Model } from './useWorkspace'

import type { Device } from './types'

export function DeviceEditor({ m, d, close }: { m: Model; d: Device; close: () => void }) {
  const [name, setName] = useState(d.name)
  return (
    <form
      className="device-editor"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.preventDefault()
          e.stopPropagation()
          if (!m.busy) close()
        }
      }}
      onSubmit={async (e) => {
        e.preventDefault()
        if (m.busy) return
        const value = name.trim() || m.systemDeviceName
        if (value === d.name) {
          close()
          return
        }
        try {
          await m.stations.change({ type: 'rename', value: name.trim() })
        } catch (e) {
          m.setToast(String(e))
          return
        }
        if (!(await m.servers.renameDevice(value)))
          m.setToast('本机名称已保存，部分服务器将在重连后同步')
        close()
      }}
    >
      <input
        aria-label="本机名称"
        value={name}
        onChange={(e) => setName(e.target.value)}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        maxLength={40}
        placeholder={d.name}
        onFocus={(e) => e.target.select()}
        readOnly={m.busy}
      />
      <button className="icon" aria-label="保存本机名称" disabled={m.busy}>
        {m.busy ? <RefreshCw className="spin" /> : <Check />}
      </button>
      <button type="button" className="icon" disabled={m.busy} onClick={close} aria-label="取消">
        <X />
      </button>
    </form>
  )
}
