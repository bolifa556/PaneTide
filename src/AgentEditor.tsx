import { displayPath } from './devicePath'
import { cleanFailure } from './feedbackText'
import { InlineError } from './Feedback'
import {
  quotaId,
  quotas,
  quotaMeters,
  loginStatus,
  syncStatus,
  forgetAgentInfo,
  type Quota,
} from './agentInfo'
import { UpdateLine, type Updates } from './AgentUpdates'
import { invoke } from '@tauri-apps/api/core'
import { Explain } from './RuntimeChecks'
import { onServer } from './routes'
import {
  lazy,
  Suspense,
  useSyncExternalStore,
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
} from 'react'
import type { Model } from './useWorkspace'
import { LoaderCircle, RefreshCw, LogIn, LogOut, Trash2, Copy, SquareTerminal } from 'lucide-react'
import type { Agent, Candidate } from './types'

import { addableAgents, supports, registry, serverChoice, deviceChoice } from './agents'
import { Arrow, FoldPanel } from './Disclosure'
import { forgetProgram, useMenuStatus, discoverMenu } from './newChat'
import { CodexSignIn } from './CodexSignIn'
const SignIn = lazy(() => import('./AgentSignIn'))
export function AgentIcon({ kind }: { kind: Agent }) {
  if (kind === 'custom') return <SquareTerminal className="agent-glyph" />
  if (kind === 'opencode') return <span aria-hidden className="agent-glyph opencode" />
  return <img className="agent-glyph" alt="" draggable={false} src={'/agents/' + kind + '-color.svg'} />
}

function AgentAccount({
  id,
  choice,
  read,
  metered,
  fallback,
}: {
  fallback?: string
  id: string
  choice: string
  read: () => Promise<Quota>
  metered: boolean
}) {
  const record = useSyncExternalStore(quotas.subscribe, () => quotas.peek(id))
  // The sidebar owns the five-minute schedule even when collapsed. Details
  // only read once on entry for sources which do not report allowances.
  useEffect(() => {
    if (metered && quotas.peek(id)) return
    void quotas.read(id, choice, read, (v) => !!v && !!Object.keys(v).length).catch(() => {})
  }, [id, choice, metered])
  const label =
    [record?.name, record?.email].filter(Boolean).join(' · ') || (!record ? fallback : undefined)
  const meters = record ? quotaMeters(record) : []
  const meter = meters.find((m) => m.period === 'week') ?? meters[0]
  return (
    <>
      {label && (
        <small className="agent-account" data-hint={label}>
          {label}
        </small>
      )}
      {meter && (
        <small className="agent-allowance">
          {{ plan: meter.group || '套餐', month: '本月', week: '本周', '5h': '5 小时' }[meter.period]}
          剩余 {meter.remaining}%
        </small>
      )}
    </>
  )
}
function History({
  owner,
  device,
  program,
  onChange,
}: {
  owner: string
  device: string
  program: string
  onChange: () => Promise<void>
}) {
  const choice = deviceChoice(device, program)
  const key = JSON.stringify([owner, choice])
  const state = useSyncExternalStore(syncStatus.subscribe, () => syncStatus.peek(key))
  const [busy, work] = useState(false),
    [error, fail] = useState('')
  async function read(mode: string) {
    work(true)
    fail('')
    try {
      const get = () =>
        invoke<{ enabled: boolean; count: number }>('station_index', {
          device,
          input: { op: 'sync', program, mode },
        })
      if (mode === 'status') {
        try {
          await syncStatus.read(key, choice, get)
        } catch (e) {
          // Do not keep a failed initial probe as a successful empty state.
          if (!syncStatus.peek(key)) syncStatus.invalidate(choice)
          throw e
        }
      } else {
        syncStatus.remember(key, choice, await get())
        await onChange()
      }
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
    }
  }
  useEffect(() => {
    if (!syncStatus.fresh(key)) void read('status')
  }, [key])
  return (
    <>
      <div className="agent-actions history-toggle">
        <span className="check-name">
          同步原生项目和对话{' '}
          <Explain label="同步范围">
            <span>
              双向同步项目、对话标题、归档和项目归属。移除项目会同步到
              Codex，保留文件和对话。关闭后隐藏导入项。
            </span>
          </Explain>
        </span>
        {state?.enabled && (
          <>
            <small>{state.count} 条对话</small>
            <button
              disabled={busy}
              className="icon"
              aria-label="刷新原生历史"
              onClick={() => void read('refresh')}
            >
              <RefreshCw size={14} />
            </button>
          </>
        )}
        {!state && error && (
          <button className="secondary" disabled={busy} onClick={() => void read('status')}>
            重试
          </button>
        )}
        <button
          role="switch"
          className="switch"
          aria-label="同步原生项目和对话"
          aria-checked={!!state?.enabled}
          disabled={busy || !state}
          onClick={() => void read(state?.enabled ? 'disable' : 'enable')}
        >
          <i />
        </button>
      </div>
      {error && <InlineError message={error} />}
    </>
  )
}
type Props = {
  updates?: Updates
  history?: () => Promise<void>
  remove?: () => Promise<unknown>
  device?: { id: string; key: string }
  m: Model
  refresh?: () => void
  candidate: Candidate
  instance?: string
  hint?: string
  readOnly?: boolean
}
export function AgentEditor({
  updates,
  remove,
  device,
  history,
  m,
  refresh,
  candidate,
  instance,
  readOnly,
  hint,
}: Props) {
  const [confirm, ask] = useState<'logout' | 'remove'>()
  const [busy, working] = useState(false)
  const [edit, setEdit] = useState(false)
  const entry = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const group =
      entry.current?.closest('.remote-card,.settings-card,.machine-agents') ??
      entry.current?.parentElement
    if (!edit || !group) return
    const close = (e: Event) => {
      if (e.target !== entry.current && !busy) setEdit(false)
    }
    group.addEventListener('pt-agent-open', close)
    return () => group.removeEventListener('pt-agent-open', close)
  }, [edit, busy])
  const [owned, setOwned] = useState(false)
  const [uninstall, setUninstall] = useState(false)

  const [signin, login] = useState(false)
  const [error, fail] = useState('')
  // Peers advertise only the installation key. They may omit the path entirely.
  const { kind } = candidate
  const path = displayPath(candidate.path ?? '')
  const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'), path.length - 18, 0)
  const server = instance ? m : undefined
  const program = instance ?? device?.key
  const route = device?.id || m.c.device.route
  const slot = device ? '@device' : m.scope
  const destination = { route, native: candidate.native }
  const registration = (id: string) => (device ? deviceChoice(device.id, id) : serverChoice(slot, id))
  const identity = program ? registration(program) : ''
  const menuStatus = useMenuStatus(identity)
  const canLogout = kind !== 'custom' && 'logout' in registry[kind]
  const supported =
    !candidate.published?.managed &&
    !readOnly &&
    !!program &&
    kind !== 'custom' &&
    (canLogout || kind === 'qoder') &&
    (!candidate.problem || candidate.signedOut)
  const active =
    m.agentLogins[identity] ??
    (candidate.signedOut || (instance && m.c.signedOut && instance === m.c.instance) ? false : undefined)
  const [lookup, checking] = useState(false)
  const infoId = JSON.stringify([
    m.profile.account,
    device?.id || [m.c.target.host, m.c.target.port, m.c.workspace],
    identity,
    candidate.native,
    path,
    candidate.version,
  ])
  const account = async (action: 'status' | 'logout' | 'refresh') => {
    const request = () =>
      onServer(slot)<{ active: boolean; programs: string[] }>('agent_account', {
        destination,
        key: program,
        action,
      })
    const result =
      action === 'status'
        ? await loginStatus.read(
            infoId,
            identity,
            request,
            (v) => typeof v?.active === 'boolean' && v.programs.includes(program!),
          )
        : await request()
    if (!result && action === 'status') return
    if (typeof result?.active !== 'boolean' || !result.programs.includes(program!))
      throw Error('未能确认账号状态')
    if (action === 'refresh' && !result.active) throw Error('登录尚未完成，请重新登录')
    if (action === 'logout' && result.active) throw Error('账号仍在使用，请重试')
    const keys = result.programs.map(registration)
    if (action !== 'status' || (active !== result.active && !result.active)) {
      for (const [i, key] of keys.entries()) {
        forgetAgentInfo(key)
        forgetProgram(key)
        const id = result.programs[i]
        if (device)
          m.servers.list
            .find((s) => s.c.station?.device === device.id && s.c.station.program === id)
            ?.catalog.reset()
        else
          m.servers
            .get(slot)
            ?.catalog.forProgram(id === m.c.instance ? undefined : id)
            .reset()
      }
    }
    loginStatus.remember(infoId, identity, result)
    m.reportLogin(keys, result.active)
    if (action !== 'status') refresh?.()
  }
  const perform = async (task: () => Promise<unknown>) => {
    working(true)
    fail('')
    try {
      await task()
      ask(undefined)
    } catch (e) {
      fail(String(e).replace(/^Error: /, ''))
    } finally {
      working(false)
    }
  }
  const toggle = () => {
    ask(undefined)
    fail('')
    login(false)
    if (!edit) entry.current?.dispatchEvent(new Event('pt-agent-open', { bubbles: true }))
    setEdit(!edit)
    if (!edit && supported && !lookup && !loginStatus.fresh(infoId)) {
      checking(true)
      void account('status')
        .catch((e) => fail(String(e)))
        .finally(() => checking(false))
    }
  }
  useEffect(() => {
    if (confirm !== 'remove' || !program || readOnly || candidate.published || !updates) return
    let mounted = true
    void onServer(slot)<boolean>('managed_agent', { destination, key: program, uninstall: false })
      .then((ok) => {
        if (mounted) setOwned(ok === true)
      })
      .catch(() => {})
    return () => {
      mounted = false
    }
  }, [confirm, program, slot, route, readOnly, !!candidate.published, !!updates])
  const Login = kind === 'codex' ? CodexSignIn : SignIn
  const release = program ? updates?.rows[program] : undefined
  const version = release?.current || candidate.version
  const expandable = !readOnly || !!(device?.key.startsWith('ssh:') && path)
  const heading = (
    <span className="program-title">
      <b>{candidate.name}</b>
      {version && <span>v{version.replace(/^v/, '')}</span>}
      {hint && <span>{hint}</span>}
      {menuStatus === 'loading' && <span role="status">正在读取配置…</span>}
      {!edit &&
        (release?.error ? (
          <span className="update-warning">需检查</span>
        ) : release?.newer ? (
          <span className="update-available">有更新</span>
        ) : null)}
    </span>
  )
  return (
    <div ref={entry} className="agent-entry">
      <FoldPanel
        className="fold-plain"
        open={edit}
        header={
          <button
            aria-expanded={edit}
            type="button"
            className="agent-line fold-trigger"
            data-hint={path || undefined}
            disabled={!expandable || busy}
            onClick={toggle}
          >
            <AgentIcon kind={kind} />
            <span className="program-info">
              {heading}
              {readOnly && candidate.accountLabel ? (
                <small className="agent-account" data-hint={candidate.accountLabel}>
                  {candidate.accountLabel}
                </small>
              ) : active === false ? (
                <small className="agent-account">未登录</small>
              ) : (
                (!readOnly || device) &&
                supports(kind, 'account') &&
                !candidate.problem &&
                (server && instance ? (
                  <AgentAccount
                    metered={supports(kind, 'quota')}
                    key={infoId}
                    fallback={candidate.accountLabel}
                    choice={identity}
                    id={quotaId(m.servers.quotaOwner, identity, path)}
                    read={() =>
                      onServer(server.scope)('server_quota', { route: server.c.device.route, instance })
                    }
                  />
                ) : device ? (
                  <AgentAccount
                    metered={supports(kind, 'quota')}
                    key={infoId}
                    fallback={candidate.accountLabel}
                    choice={identity}
                    id={quotaId(m.servers.quotaOwner, identity, path)}
                    read={() => invoke('device_quota', { ...device, device: device.id })}
                  />
                ) : null)
              )}
              {candidate.problem && !candidate.signedOut && (
                <small className="danger" data-hint={cleanFailure(candidate.problem)}>
                  {cleanFailure(candidate.problem).split('\n')[0]}
                </small>
              )}
            </span>
            {expandable && <Arrow open={edit} className="program-edit" />}
          </button>
        }
      >
        <div className="program-details">
          <div className="program-location">
            {path && (
              <button
                type="button"
                className="program-path"
                aria-label="复制程序路径"
                data-hint={path || undefined}
                onClick={() =>
                  navigator.clipboard.writeText(path).then(
                    () => m.setToast('已复制程序路径'),
                    () => fail('无法写入剪贴板'),
                  )
                }
              >
                <span>程序位置</span>
                <code>
                  <span>{path.slice(0, split)}</span>
                  <span>{path.slice(split)}</span>
                </code>
                <Copy size={14} />
              </button>
            )}
            {remove && !readOnly && !confirm && !signin && (
              <button
                type="button"
                className="remote-action program-remove"
                disabled={busy || !!updates?.request}
                onClick={() => {
                  fail('')
                  setUninstall(false)
                  setOwned(false)
                  ask('remove')
                }}
              >
                <Trash2 />
                移除
              </button>
            )}
          </div>
          {menuStatus === 'failed' && (
            <div className="agent-actions">
              <small>无法读取配置，可先用默认设置。</small>
              <button
                className="remote-action"
                onClick={() => {
                  const selected = m.programs().find((p) => p.key === identity)
                  if (selected) void discoverMenu(m.profile.account, selected, true)
                }}
              >
                重新读取
              </button>
            </div>
          )}
          {history && device && supports(kind, 'history') && !candidate.problem && (
            <History
              owner={m.profile.account}
              device={device.id}
              program={device.key}
              onChange={history}
            />
          )}
          {signin && kind !== 'custom' && program ? (
            <div className="program-login">
              <Suspense fallback={<LoaderCircle className="spin" />}>
                <Login
                  m={m}
                  slot={slot}
                  destination={destination}
                  plan={{ kind, registered: program }}
                  fail={(e) => {
                    login(false)
                    fail(String(e))
                  }}
                  ended={() => {
                    login(false)
                    void perform(() => account('refresh'))
                  }}
                />
              </Suspense>
              <button className="remote-action" onClick={() => login(false)}>
                取消登录
              </button>
            </div>
          ) : confirm ? (
            <div className="agent-actions confirm-program">
              <span>
                {confirm === 'logout'
                  ? kind === 'codex' && device
                    ? '退出 Codex？共享此登录的 Codex Desktop 和命令行也会退出。保留原生对话。'
                    : '退出 ' + candidate.name + '？共享此登录的程序也需重新登录。保留原生对话。'
                  : '移除 ' + candidate.name + '？保留登录信息和原生对话。'}
                {confirm === 'remove' && owned && (
                  <label className="purge-choice">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={uninstall}
                      onChange={(e) => setUninstall(e.target.checked)}
                    />
                    同时卸载程序
                  </label>
                )}
              </span>
              <button
                className="secondary"
                autoFocus
                disabled={busy}
                onClick={() => {
                  ask(undefined)
                  fail('')
                }}
              >
                取消
              </button>
              <button
                className="primary destructive"
                disabled={busy}
                onClick={() =>
                  void perform(
                    confirm === 'logout'
                      ? () => account('logout')
                      : async () => {
                          if (uninstall && owned && program) {
                            const ok = await onServer(slot)<boolean>('managed_agent', {
                              destination,
                              key: program,
                              uninstall: true,
                            })
                            if (!ok) throw Error('程序未卸载，请重试')
                            setUninstall(false)
                            setOwned(false)
                          }
                          await remove!()
                          forgetAgentInfo(identity)
                        },
                  )
                }
              >
                {busy && <LoaderCircle className="spin" />}
                {confirm === 'logout' ? '确认退出' : owned && uninstall ? '卸载并移除' : '确认移除'}
              </button>
            </div>
          ) : (
            <UpdateLine
              program={program}
              candidate={candidate}
              updates={
                candidate.published || (candidate.problem && !candidate.signedOut) ? undefined : updates
              }
              disabled={busy}
            >
              {supported && (lookup || active === false || (active && canLogout)) && (
                <button
                  className="remote-action program-auth"
                  disabled={lookup || busy || !!updates?.request}
                  onClick={() => {
                    fail('')
                    if (active) ask('logout')
                    else login(true)
                  }}
                >
                  {lookup ? <LoaderCircle className="spin" /> : active ? <LogOut /> : <LogIn />}
                  {lookup ? '正在确认' : active ? '退出账号' : '登录账号'}
                </button>
              )}
            </UpdateLine>
          )}
          {error && <InlineError message={error} />}
        </div>
      </FoldPanel>
    </div>
  )
}

// A temporary SSH terminal has no runtime directory service or saved catalog.
export function DirectProgram({
  save,
  onCancel,
}: {
  save: (kind: Agent, path: string) => Promise<void>
  onCancel: () => void
}) {
  const [busy, working] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const [kind, select] = useState<Agent>('codex')
  const [path, type] = useState('')

  const [error, fail] = useState('')
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.closest('form')?.scrollIntoView({ block: 'nearest' })
  }, [])
  return (
    <form
      className="path-editor"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.stopPropagation()
          if (!busy) onCancel()
        }
      }}
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy || !path.trim()) return
        fail('')
        working(true)
        try {
          await save(kind, path.trim())
        } catch (err) {
          fail(String(err))
          input.current?.focus({ preventScroll: true })
        } finally {
          working(false)
        }
      }}
    >
      <AgentIcon kind={kind} />
      <select
        aria-label="Agent 类型"
        value={kind}
        disabled={busy}
        onChange={(e) => {
          fail('')
          select(e.target.value as Agent)
        }}
      >
        {Object.entries(addableAgents).map(([k, name]) => (
          <option key={k} value={k}>
            {name}
          </option>
        ))}
      </select>
      <div className="program-field">
        <input
          ref={input}
          aria-label="程序路径"
          required
          spellCheck={false}
          autoComplete="off"
          readOnly={busy}
          maxLength={2048}
          value={path}
          placeholder={'/usr/local/bin/' + kind}
          onChange={(e) => {
            fail('')
            type(e.target.value)
          }}
        />
        <button type="button" className="cancel-path" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button type="submit" className="primary" disabled={busy || !path.trim()}>
          {busy ? <LoaderCircle className="spin" /> : null}
          添加
        </button>
      </div>
      <small className="agent-guide">请输入可执行文件的绝对路径。</small>
      {error && <InlineError message={error} />}
    </form>
  )
}
