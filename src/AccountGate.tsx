import { FieldError } from './Feedback'
import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { UserRound, CircleAlert, LoaderCircle } from 'lucide-react'
import { Popover } from 'radix-ui'
import './login.css'
export function AccountGate({ previous, enter }: { previous: string; enter: () => Promise<void> }) {
  const [name, type] = useState(previous),
    [busy, work] = useState(false),
    [error, fail] = useState(''),
    [help, explain] = useState(false)
  const username = name.trim()
  async function submit() {
    if (busy || !username) return
    work(true)
    fail('')
    try {
      await invoke('local_account', { action: 'enter', username })
      await enter()
    } catch (e) {
      fail(String(e))
      work(false)
    }
  }
  return (
    <div className="surface">
      <div className="workspace-backdrop" aria-hidden="true" />
      <div className="login-page account-gate">
        <div className="login-drag" data-tauri-drag-region="true" />
        <form
          className="login-box"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="intro">
            <span className="brand-mark" aria-hidden="true" />
            <h1>PaneTide</h1>
          </div>
          <fieldset disabled={busy}>
            <div className="field">
              <UserRound />
              <input
                placeholder="用户名"
                aria-label="用户名"
                value={name}
                maxLength={48}
                autoComplete="username"
                autoFocus
                aria-invalid={!!error}
                aria-describedby={error ? 'account-error' : undefined}
                onChange={(e) => {
                  type(e.target.value)
                  fail('')
                }}
                required
              />
              <Popover.Root open={help} onOpenChange={explain}>
                <Popover.Anchor asChild>
                  <button
                    type="button"
                    className="icon account-help"
                    aria-label="用户名说明"
                    aria-expanded={help}
                    onMouseEnter={() => explain(true)}
                    onMouseLeave={() => explain(false)}
                    onFocus={() => explain(true)}
                    onBlur={() => explain(false)}
                    onClick={() => explain(true)}
                  >
                    <CircleAlert size={14} />
                  </button>
                </Popover.Anchor>
                <Popover.Portal>
                  <Popover.Content
                    className="account-tip"
                    side="right"
                    sideOffset={14}
                    collisionPadding={12}
                    onOpenAutoFocus={(e) => e.preventDefault()}
                    onCloseAutoFocus={(e) => e.preventDefault()}
                  >
                    使用相同用户名，连接同一服务器或与另一台设备配对后，可同步配置。
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>
            {error && <FieldError id="account-error" message={error} />}
            <button className="submit" disabled={!username || busy}>
              {busy ? <LoaderCircle className="spin" /> : '登录'}
            </button>
          </fieldset>
        </form>
      </div>
    </div>
  )
}
