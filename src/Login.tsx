import { RuntimeSetup, type Report } from './RuntimeSetup'
import type { Model } from './useWorkspace'
import { preferences } from './desktopStore'
import { onServer } from './routes'
import { directApi } from './direct'
import { motionEnabled } from './wheel'
import { useState, useLayoutEffect } from 'react'
import { HostForm } from './HostForm'
import type { Bootstrap, Connection, Host, Target } from './types'
import { loginApi } from './api'
import './login.css'

// Keep the settings header stable while the fields change height.
function fitEntry(inner: HTMLDivElement | null) {
  if (!inner) return
  const outer = inner.parentElement!
  let previous = inner.offsetHeight
  let transition: Animation | undefined
  const observer = new ResizeObserver(() => {
    const height = inner.offsetHeight
    if (!height || height === previous) return
    const start = transition?.playState === 'running' ? outer.getBoundingClientRect().height : previous
    transition?.cancel()
    previous = height
    // Keep auto height as the layout source even if WebKit suspends a
    // background window before delivering the next ResizeObserver event.
    if (!document.hidden && motionEnabled()) {
      transition = outer.animate([{ height: start + 'px' }, { height: height + 'px' }], {
        duration: 245,
        easing: 'cubic-bezier(.2,.85,.3,1)',
      })
    }
  })
  observer.observe(inner)
  return () => {
    observer.disconnect()
    transition?.cancel()
  }
}
const localHost: Host = {
  alias: '',
  host: '',
  user: '',
  port: 22,
  identity: '',
}
function defaultTarget(host: Host): Target {
  return { ...host, launcher: 'auto', codex: 'codex', root: 'auto' }
}
export function Login({
  m,
  slot = '',
  connections = [],
  boot,
  onLogin,
}: {
  m: Model
  slot?: string
  connections?: Connection[]
  boot: Bootstrap
  onLogin: (c: Connection) => void
}) {
  const [setup, showSetup] = useState<Report>()
  const api = loginApi(slot)
  const [target, setTarget] = useState<Target>(
    boot.verified ?? boot.last?.target ?? defaultTarget(boot.hosts[0] ?? localHost),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(boot.restoreError ?? '')
  const reset = () => setError('')
  useLayoutEffect(() => {
    if (boot.verified) void start(boot.verified)
  }, [boot.verified])
  async function start(next: Target, sshPassword?: string) {
    setBusy(true)
    reset()
    try {
      const result = await onServer(slot)<{ direct: boolean; setup?: Report }>('inspect_host', {
        target: next,
        sshPassword,
      })
      if (next.alias) preferences.setItem('panetide.lastHost', next.alias)
      setTarget(next)
      if (result.setup) return showSetup(result.setup)
      if (result.direct)
        return onLogin(
          await directApi(slot, next).enter(slot, { root: 'auto', kind: 'custom', launcher: '' }),
        )
      onLogin(await api.login({ target: next }))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="login-page">
      <div className="login-box">
        <div className="entry-fields">
          <div className="entry-size" ref={fitEntry}>
            {setup ? (
              <RuntimeSetup
                m={m}
                slot={slot}
                destination={{ route: setup.route, host: true }}
                report={setup}
                host={(target.user ? target.user + '@' : '') + (target.alias || target.host)}
                back={() => {
                  setBusy(true)
                  void api
                    .logout()
                    .catch((e) => setError(String(e)))
                    .finally(() => {
                      setBusy(false)
                      showSetup(undefined)
                    })
                }}
                temporary={() => {
                  if (busy) return
                  setBusy(true)
                  void directApi(slot, target)
                    .enter(slot, { root: 'auto', kind: 'custom', launcher: '' })
                    .then(onLogin)
                    .catch((e) => {
                      showSetup(undefined)
                      setError(String(e))
                    })
                    .finally(() => setBusy(false))
                }}
                done={async () => {
                  onLogin(await api.login({ target }))
                }}
              />
            ) : (
              <HostForm {...{ boot, slot, connections, start, busy, error, clear: reset }} />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
