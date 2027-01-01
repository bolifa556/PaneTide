import { InlineError, FieldError } from './Feedback'
import { preferences } from './desktopStore'
import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { Dialog } from 'radix-ui'
import { Server, ChevronRight, Eye, EyeOff, FolderOpen, LoaderCircle, KeyRound, X } from 'lucide-react'
import { loginApi } from './api'
import type { Bootstrap, Connection, Target, Host } from './types'

export function parseAddress(raw: string, localUser: string) {
  const match = raw.trim().match(/^(?:([\w.-]+)@)?(?:\[([a-fA-F\d:]+)\]|([\w.-]+))(?::(\d{1,5}))?$/)
  if (!match) throw Error('请填写有效地址，例如 user@host:22')
  const [, user = localUser, ipv6, domain, port = '22'] = match
  if (!user) throw Error('请在地址前加上 SSH 用户名，例如 user@host')
  if (!Number(port) || Number(port) > 65535) throw Error('端口范围为 1 到 65535')
  return { user, host: ipv6 || domain, port: Number(port) }
}
function address(t?: Host) {
  if (!t) return ''
  return (
    (t.user ? t.user + '@' : '') +
    (t.host.includes(':') ? '[' + t.host + ']' : t.host) +
    (t.port === 22 ? '' : ':' + t.port)
  )
}
export function HostForm({
  boot,
  slot,
  connections,
  start,
  busy,
  error,
  clear,
  editing = false,
}: {
  editing?: boolean
  boot: Bootstrap
  slot: string
  connections: Connection[]
  start: (t: Target, password?: string) => Promise<void>
  busy: boolean
  error: string
  clear: () => void
}) {
  const last = boot.last?.target
  const [raw, setRaw] = useState(address(last))
  const [keyMode, mode] = useState(editing || !last?.passwordLogin)
  const [identity, key] = useState(last?.alias && !last.explicitKey ? '' : last?.identity || '')
  const [shown, show] = useState(false)
  const [more, expand] = useState(false)
  const [fault, fail] = useState('')
  const [selected, select] = useState('')
  const invalid = !fault ? undefined : /私钥|公钥/.test(fault) ? 'key' : 'address'
  const password = useRef<HTMLInputElement>(null)
  const used = (h: Host) => connections.some((c) => !c.station && c.target.alias === h.alias)
  const recent = preferences.getItem('panetide.lastHost')
  const score = (h: Host) =>
    Number(used(h)) * 8 + Number(h.user === 'git') * 4 - Number(h.alias === recent)
  const hosts = [...boot.hosts].sort((a, b) => score(a) - score(b))
  const run = async (h: Host, secret?: string, explicitKey = false) => {
    if (busy) return
    if (password.current) password.current.value = ''
    select(h.alias)
    fail('')
    clear()
    await start(
      {
        ...h,
        launcher:
          last &&
          last.host === h.host &&
          last.user === h.user &&
          last.port === h.port &&
          last.alias === h.alias
            ? last.launcher
            : 'auto',
        codex: 'codex',
        root: 'auto',
        passwordLogin: secret !== undefined,
        explicitKey,
      },
      secret,
    )
  }
  const choose = async () => {
    try {
      const path = await loginApi(slot).chooseKey()
      if (path) {
        select('')
        key(path)
        fail('')
        clear()
      }
    } catch (e) {
      fail(String(e))
    }
  }
  const reset = () => {
    clear()
    fail('')
    select('')
  }
  return (
    <form
      className="host-form"
      onSubmit={(e) => {
        e.preventDefault()
        reset()
        try {
          const fields = parseAddress(raw, boot.localUser || '')
          const secret = password.current?.value
          const path = keyMode ? identity.trim() : ''
          if (path.endsWith('.pub')) throw Error('请选择私钥文件，不能使用 .pub 公钥')
          const alias = keyMode && last && address(last) === raw ? last.alias : ''
          void run({ ...fields, alias, identity: path }, secret, !!path)
        } catch (err) {
          fail((err as Error).message)
        }
      }}
    >
      <fieldset disabled={busy}>
        {!!hosts.length && (
          <section>
            <div className="server-heading">
              <h3>快速添加</h3>
              {hosts.length > 4 && (
                <button type="button" className="remote-action" onClick={() => expand(!more)}>
                  {more ? '收起' : '显示全部'}
                </button>
              )}
            </div>
            <div className="server-list machines">
              {hosts.slice(0, more ? undefined : 4).map((h) => (
                <button
                  type="button"
                  className="station-row quick-host"
                  disabled={used(h)}
                  key={h.alias}
                  onClick={() => void run(h)}
                >
                  <Server />
                  <span>
                    <b>{h.alias}</b>
                    <small>{[h.user, 'SSH Config'].filter(Boolean).join(' · ')}</small>
                  </span>
                  {used(h) ? (
                    <small>已添加</small>
                  ) : busy && selected === h.alias ? (
                    <LoaderCircle className="spin" />
                  ) : (
                    <ChevronRight />
                  )}
                </button>
              ))}
            </div>
            {selected && error && <InlineError message={error} />}
          </section>
        )}
        <section>
          {!editing && <h3>手动添加</h3>}
          <div className="remote-card host-fields">
            <label>
              地址
              <div className="field">
                <input
                  readOnly={editing}
                  aria-label="地址"
                  aria-invalid={invalid === 'address' || undefined}
                  aria-describedby={invalid === 'address' ? 'host-error' : undefined}
                  spellCheck={false}
                  autoCapitalize="none"
                  required
                  placeholder="user@host:22"
                  value={raw}
                  onChange={(e) => {
                    reset()
                    setRaw(e.target.value)
                  }}
                />
                {raw && !raw.includes('@') && boot.localUser && (
                  <button
                    type="button"
                    className="remote-action"
                    onClick={() => {
                      reset()
                      setRaw(boot.localUser + '@' + raw)
                    }}
                  >
                    {boot.localUser}
                  </button>
                )}
              </div>
              {invalid === 'address' && <FieldError id="host-error" message={fault} />}
            </label>
            <div className="login-group">
              登录方式
              <div className="auth-choice" data-key={keyMode}>
                {['密码登录', '私钥登录'].map((label, i) => (
                  <button
                    key={label}
                    type="button"
                    disabled={editing && !i}
                    aria-pressed={keyMode === !!i}
                    onClick={() => {
                      reset()
                      mode(!!i)
                      show(false)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {keyMode ? (
              <div className="login-group">
                私钥
                <div
                  className="field"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={async (e) => {
                    e.preventDefault()
                    reset()
                    const file = e.dataTransfer.files[0]
                    if (!file) return
                    try {
                      key(await invoke<string>('dropped_key', { name: file.name }))
                    } catch {
                      await choose()
                    }
                  }}
                >
                  <KeyRound />
                  <span className="identity-path" data-selected={!!identity}>
                    <input
                      aria-label="私钥文件"
                      aria-invalid={invalid === 'key' || undefined}
                      aria-describedby={invalid === 'key' ? 'host-error' : undefined}
                      autoComplete="off"
                      spellCheck={false}
                      title={identity}
                      placeholder={
                        last?.alias && raw === address(last)
                          ? '跟随 SSH 配置'
                          : '选择私钥文件或使用默认密钥'
                      }
                      value={identity}
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => {
                        reset()
                        key(e.target.value)
                      }}
                    />
                    {identity && <span>{identity.split(/[\\/]/).pop()}</span>}
                  </span>
                  {identity && (
                    <button
                      className="icon"
                      type="button"
                      aria-label="恢复默认密钥"
                      onClick={() => {
                        key('')
                        reset()
                      }}
                    >
                      <X />
                    </button>
                  )}
                  <button
                    className="icon"
                    type="button"
                    aria-label="指定 SSH 私钥"
                    onClick={() => void choose()}
                  >
                    <FolderOpen />
                  </button>
                </div>
                {invalid === 'key' && <FieldError id="host-error" message={fault} />}
              </div>
            ) : (
              <label>
                密码
                <div className="field">
                  <KeyRound />
                  <input
                    required
                    ref={password}
                    aria-label="SSH 密码"
                    placeholder="服务器密码"
                    autoComplete="off"
                    type={shown ? 'text' : 'password'}
                    onChange={reset}
                  />
                  <button
                    type="button"
                    className="icon"
                    aria-label={shown ? '隐藏密码' : '查看密码'}
                    onClick={() => show(!shown)}
                  >
                    {shown ? <EyeOff /> : <Eye />}
                  </button>
                </div>
              </label>
            )}
          </div>
          {editing && <p className="quiet">私钥更改在下次连接时生效。</p>}
          {!fault && !selected && error && <InlineError message={error} />}
          <button className="submit" type="submit">
            {busy && !selected ? (
              <>
                <LoaderCircle className="spin" />
                正在连接
              </>
            ) : editing ? (
              '保存更改'
            ) : (
              '开始连接'
            )}
          </button>
        </section>
      </fieldset>
    </form>
  )
}

type Challenge = { id: string; host: string; prompt: string; fingerprint?: string }
export function SSHVerification() {
  const [queue, set] = useState<Challenge[]>([])
  const [q] = queue
  useEffect(() => {
    const pending = [
      listen<Challenge>('ssh-challenge', (e) => set((old) => [...old, e.payload])),
      listen<string>('ssh-finished', (e) => set((old) => old.filter((v) => v.id !== e.payload))),
    ]
    return () => pending.forEach((f) => void f.then((off) => off()))
  }, [])
  if (!q) return null
  const reply = (value: string | null) => {
    set((old) => old.filter((v) => v.id !== q.id))
    void invoke('ssh_reply', { id: q.id, value }).catch(() => {})
  }
  const password = /^(?:password:|密码[:：]|.*'s password:|\(.*\) password:)$/i.test(q.prompt.trim())
  const passphrase = /passphrase/i.test(q.prompt)
  const label = passphrase ? '私钥口令' : password ? '服务器密码' : '验证码'
  return (
    <Dialog.Root
      key={q.id}
      open
      onOpenChange={(v) => {
        if (!v) reply(null)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="ssh-shade" />
        <Dialog.Content className="ssh-dialog">
          <Dialog.Title>
            {q.fingerprint ? '核对服务器指纹' : password || passphrase ? 'SSH 验证' : '双重验证'}
          </Dialog.Title>
          <Dialog.Description>{q.host}</Dialog.Description>
          {q.fingerprint ? (
            <>
              <code className="host-fingerprint">SHA256:{q.fingerprint}</code>
              <p>首次连接，请通过可信渠道核对服务器指纹。</p>
              <div className="ssh-buttons">
                <Dialog.Close type="button">取消</Dialog.Close>
                <button type="button" className="primary" onClick={() => reply('yes')}>
                  信任并连接
                </button>
              </div>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                reply(e.currentTarget.answer.value)
              }}
            >
              {!password &&
                !passphrase &&
                !/^(?:\([^)]*\)\s*)?(?:verification code|otp|验证码)[:：]?$/i.test(q.prompt.trim()) &&
                q.prompt && <p className="quiet">{q.prompt}</p>}
              <div className="field">
                <input
                  name="answer"
                  autoFocus
                  required
                  aria-label={label}
                  type="password"
                  placeholder={'输入' + label}
                  autoComplete={password || passphrase ? 'off' : 'one-time-code'}
                />
              </div>
              <div className="ssh-buttons">
                <Dialog.Close type="button">取消</Dialog.Close>
                <button className="primary">验证</button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
