import { FieldError } from './Feedback'
import { useState, useEffect } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { UserRound, KeyRound, Eye, EyeOff, LoaderCircle, ArrowRight } from 'lucide-react'
import './login.css'
export function AccountGate({ previous, enter }: { previous: string; enter: () => Promise<void> }) {
  const [name, type] = useState(previous),
    [busy, work] = useState(false),
    [error, fail] = useState(''),
    [show, toggle] = useState(false),
    [fresh, setFresh] = useState('')
  const username = name.trim()
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      if (username)
        void invoke<{ known: boolean }>('local_status', { username })
          .then((r) => {
            if (live) setFresh(r.known ? '' : username)
          })
          .catch((e) => fail(String(e)))
    }, 180)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [username])
  async function submit(form: HTMLFormElement) {
    if (busy || !username) return
    const password = new FormData(form).get('password')
    work(true)
    fail('')
    try {
      await invoke('local_account', { action: 'enter', username, password })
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
            void submit(e.currentTarget)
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
                autoFocus={!previous}
                onChange={(e) => {
                  type(e.target.value)
                  fail('')
                }}
                required
              />
            </div>
            <div className="field">
              <KeyRound />
              <input
                placeholder="密码"
                name="password"
                aria-invalid={error && /密码/.test(error) ? true : undefined}
                aria-describedby={error ? 'account-error' : undefined}
                onChange={() => fail('')}
                aria-label="密码"
                type={show ? 'text' : 'password'}
                autoFocus={!!previous}
                autoComplete="current-password"
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
              />
              <button
                type="button"
                className="icon"
                aria-label={show ? '隐藏密码' : '显示密码'}
                aria-pressed={show}
                title={show ? '隐藏密码' : '显示密码'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => toggle(!show)}
              >
                {show ? <EyeOff /> : <Eye />}
              </button>
            </div>
            {error ? (
              <FieldError id="account-error" message={error} />
            ) : (
              <p className="quiet" role="status">
                {fresh && fresh === username ? '首次使用此用户名，将在本机创建账户。' : ''}
              </p>
            )}
            <button className="submit" disabled={!username}>
              {busy ? (
                <LoaderCircle className="spin" />
              ) : (
                <>
                  进入 <ArrowRight />
                </>
              )}
            </button>
          </fieldset>
        </form>
      </div>
    </div>
  )
}
