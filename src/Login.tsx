import { FieldError, InlineError, ErrorDetails } from './Feedback'
import { environmentName } from './agents'
import { Arrow, Reveal } from './Disclosure'
import { RuntimeSetup, type Report } from './RuntimeSetup'
import type { Model } from './useWorkspace'
import { preferences } from './desktopStore'
import { onServer } from './routes'
import { directApi } from './direct'
import { smoothList, motionEnabled } from './wheel'
import { useState, useEffect, useLayoutEffect, type FormEvent } from 'react'
import { RefreshCw, ArrowRight, Check, FolderOpen, LoaderCircle, Monitor } from 'lucide-react'
import { HostForm } from './HostForm'
import type { Bootstrap, Connection, Host, Target, Agent, Probe, Scan } from './types'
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
  prepare,
}: {
  m: Model
  slot?: string
  connections?: Connection[]
  prepare: () => void
  boot: Bootstrap
  onLogin: (c: Connection) => void
}) {
  const [direct, setDirect] = useState(false)
  const [setup, showSetup] = useState<Report>()
  const api = loginApi(slot)
  const [target, setTarget] = useState<Target>(
    boot.verified ?? boot.last?.target ?? defaultTarget(boot.hosts[0] ?? localHost),
  )
  const [server, setServer] = useState('')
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
      prepare()
      const result = await onServer(slot)<{ direct: boolean; setup?: Report }>('inspect_host', {
        target: next,
        sshPassword,
      })
      if (next.alias) preferences.setItem('panetide.lastHost', next.alias)
      setTarget(next)
      setDirect(result.direct)
      if (result.setup) return showSetup(result.setup)
      setServer(result.direct ? slot || 'direct' : await api.login({ target: defaultTarget(next) }))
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
                  showSetup(undefined)
                  setServer(slot || 'direct')
                }}
                done={async () => {
                  const id = await api.login({ target: defaultTarget(target) })
                  setDirect(false)
                  showSetup(undefined)
                  setServer(id)
                }}
              />
            ) : server ? (
              <AgentPicker
                m={m}
                slot={slot}
                direct={direct}
                api={direct ? directApi(slot, target) : api}
                id={server}
                target={target}
                last={
                  (['alias', 'host', 'user', 'port'] as const).every(
                    (k) => boot.last?.target[k] === target[k],
                  )
                    ? boot.last
                    : null
                }
                onLogin={onLogin}
                back={() => {
                  setServer('')
                  reset()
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

import { AgentCatalog } from './AgentCatalog'
import { AgentIcon } from './AgentEditor'
import { addableAgents as names } from './agents'
function AgentPicker({
  m,
  slot,
  direct,
  api,
  id,
  target,
  last,
  onLogin,
  back,
}: {
  m: Model
  slot: string
  direct: boolean
  api: ReturnType<typeof loginApi>
  id: string
  target: Target
  last: Bootstrap['last']
  onLogin: (c: Connection) => void
  back: () => void
}) {
  const previous = last?.target
  const [advanced, setAdvanced] = useState(false)
  const [options, setOptions] = useState<Scan>({
    launcher: previous?.launcher ?? 'auto',
    root: previous?.root || 'auto',
    kind: last?.agent ?? 'codex',
  })
  const [manual, setManual] = useState(false)
  const [path, setPath] = useState(previous?.codex.startsWith('/') ? previous.codex : '')
  const [probe, setProbe] = useState<Probe>()
  const [host, setHostLocation] = useState(false)
  const [selected, setSelected] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choiceId = (a: { path: string; native?: boolean }) => (a.native ? 'host/' : '') + a.path
  const choice = probe?.agents.find((a) => choiceId(a) === selected && (!a.problem || a.signedOut))
  function invalidate() {
    setHostLocation(false)
    setProbe(undefined)
    setError('')
  }
  async function detect(request: Scan) {
    setLoading(true)
    invalidate()
    try {
      const result = await api.detect(id, {
        ...request,
        preferred:
          request.launcher === previous?.launcher && request.kind === last?.agent
            ? previous.codex
            : undefined,
      })
      const ready = result.agents.filter((a) => !a.problem)
      if (!ready.length) ready.push(...result.agents.filter((a) => a.signedOut))
      setProbe(result)
      setManual(!result.agents.length)
      const next =
        ready.find((a) => choiceId(a) === selected) ??
        ready.find((a) => a.path === previous?.codex && !!a.native === !!last?.native) ??
        ready.find((a) => a.kind === request.kind) ??
        ready[0]
      setSelected(next ? choiceId(next) : '')
    } catch (e) {
      setManual(true)
      setError(String(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    if (direct && !previous?.codex.startsWith('/')) setManual(true)
    else void detect(options)
  }, [])
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (loading || busy || (manual && !direct)) return
    if (!choice) return detect({ ...options, path: manual ? path.trim() : undefined })
    setBusy(true)
    setError('')
    try {
      const connection = await api.enter(id, {
        ...options,
        kind: choice.kind,
        path: choice.path,
        native: choice.native,
      })
      onLogin({ ...connection, detectedAgents: probe?.agents })
    } catch (e) {
      setError(String(e))
      setBusy(false)
    }
  }
  return (
    <>
      <form className="agent-picker" onSubmit={submit}>
        <div className="server-line">
          <i />
          <span>
            {direct ? 'SSH 直连' : '已连接'} · {target.user ? target.user + '@' : ''}
            {target.alias || target.host}
          </span>
          <button
            disabled={busy}
            type="button"
            onClick={async () => {
              try {
                await api.logout()
                back()
              } catch (e) {
                setError(String(e))
              }
            }}
          >
            切换服务器
          </button>
        </div>
        <div className="agent-title">
          <h3>选择 Agent</h3>
          <button
            type="button"
            className="icon"
            disabled={busy || loading}
            aria-label="重新检测"
            onClick={() => {
              setManual(false)
              void detect(options)
            }}
          >
            <RefreshCw className={loading ? 'spin' : ''} />
          </button>
        </div>
        <fieldset disabled={busy || loading}>
          {probe?.runtimeError && !host && (
            <InlineError
              className="runtime-unavailable"
              message={environmentName(probe.runtime) + ' 暂不可用'}
              details={<ErrorDetails message={probe.runtimeError} />}
            >
              {manual && (
                <button type="button" className="remote-action" onClick={() => setHostLocation(true)}>
                  切换到服务器
                </button>
              )}
            </InlineError>
          )}
          {manual && !direct && (
            <AgentCatalog
              key={options.launcher + String(host)}
              m={m}
              slot={slot}
              destination={{
                route: id,
                launcher: options.launcher,
                runtime: probe?.runtime,
                native: host,
              }}
              home={probe?.runtimeHome || '~'}
              save={async (kind, path, native) => {
                onLogin(await api.enter(id, { ...options, kind, path, native }))
              }}
            />
          )}
          {manual && direct && (
            <>
              <div className="field">
                <select
                  aria-label="Agent 类型"
                  value={options.kind}
                  onChange={(e) => {
                    invalidate()
                    setOptions({ ...options, kind: e.target.value as Agent })
                  }}
                >
                  {Object.entries(names)
                    .filter(([k]) => direct || k !== 'custom')
                    .map(([k, name]) => (
                      <option key={k} value={k}>
                        {name}
                      </option>
                    ))}
                </select>
                <input
                  className="code"
                  placeholder={'/usr/bin/' + options.kind}
                  aria-label="程序路径"
                  value={path}
                  required
                  onChange={(e) => {
                    invalidate()
                    setPath(e.target.value)
                  }}
                />
              </div>
              <p className="scan-note">请输入可执行文件的绝对路径。</p>
            </>
          )}
          {loading ? (
            <p className="scan-note" role="status">
              正在验证程序…
            </p>
          ) : (
            !manual &&
            probe &&
            (!probe.agents.length ? null : (
              <div ref={smoothList} className="agent-list">
                {probe.agents.map((a) => {
                  const shared = probe.publicAgents?.find(
                    (p) => p.kind === a.kind && p.path === a.path && !!p.native === !!a.native,
                  )
                  return (
                    <button
                      key={choiceId(a)}
                      type="button"
                      disabled={!!a.problem && (!a.signedOut || shared?.managed)}
                      aria-pressed={choice === a}
                      onClick={() => setSelected(choiceId(a))}
                    >
                      <AgentIcon kind={a.kind} />
                      <span>
                        <b>{a.name}</b> {a.version && <small>v{a.version}</small>}{' '}
                        {probe.agents.some((other) => other !== a && other.kind === a.kind) && (
                          <code title={a.path}>{a.path}</code>
                        )}
                        {a.problem && (
                          <em>{shared?.managed && a.signedOut ? '账号未登录' : a.problem}</em>
                        )}
                      </span>
                      {choice === a && <Check />}
                    </button>
                  )
                })}
              </div>
            ))
          )}
          <div>
            <div className="agent-tools">
              <button
                className="advanced"
                type="button"
                aria-expanded={advanced}
                onClick={() => setAdvanced(!advanced)}
              >
                <Arrow open={advanced} />
                启动设置
              </button>
              {(!manual || !!probe?.agents.length) && (
                <button
                  type="button"
                  onClick={() => {
                    setError('')
                    setSelected('')
                    setManual(!manual)
                    if (manual) void detect(options)
                  }}
                >
                  {manual ? '已添加的程序' : '添加 Agent'}
                </button>
              )}
            </div>
            <Reveal open={advanced}>
              {!direct && (
                <label>
                  服务器启动器（auto 自动检测）
                  <div className="field">
                    <Monitor />
                    <input
                      className="code"
                      placeholder="留空在服务器上运行"
                      value={options.launcher}
                      onChange={(e) => {
                        invalidate()
                        setOptions({ ...options, launcher: e.target.value })
                      }}
                    />
                  </div>
                </label>
              )}
              <label>
                {direct ? '工作目录（auto 使用家目录）' : '默认工作目录（auto 自动创建）'}
                <div className="field">
                  <FolderOpen />
                  <input
                    className="code"
                    required={advanced}
                    value={options.root}
                    onChange={(e) => {
                      invalidate()
                      setOptions({ ...options, root: e.target.value })
                    }}
                  />
                </div>
              </label>
            </Reveal>
          </div>
          {error && <FieldError message={error} />}
          {(!manual || direct) && (
            <button type="submit" className="submit">
              {busy
                ? '正在进入…'
                : loading
                  ? '检测中…'
                  : choice
                    ? '进入'
                    : manual
                      ? '验证路径'
                      : '重新检测'}
              {busy ? <LoaderCircle className="spin" /> : <ArrowRight />}
            </button>
          )}
        </fieldset>
      </form>
    </>
  )
}
