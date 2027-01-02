import { InlineError } from './Feedback'
import { parentPath } from './devicePath'
import { Channel } from '@tauri-apps/api/core'
import { preferences } from './desktopStore'
import { installScope, selectedDirectory } from './RuntimeDirectory'
import {
  Progress,
  Failure,
  markJob,
  useJob,
  cleanFailure,
  locationProblem,
  type Report as DownloadProgress,
} from './InstallFeedback'
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import { ChevronDown, Check, LoaderCircle, AppWindow, LogIn, Download } from 'lucide-react'
import { CodexSignIn } from './CodexSignIn'
import { onServer } from './routes'
import { AgentIcon } from './AgentEditor'
import { agentNames, catalog, environmentName } from './agents'
import { RuntimePicker } from './FolderPicker'
import { programInventory, type RuntimeLocation } from './directorySession'
import { Explain } from './RuntimeChecks'
import type { Model } from './useWorkspace'
import { RuntimeSetup, LocationField, type Report } from './RuntimeSetup'

type Kind = (typeof catalog)[number]
const SignIn = lazy(() => import('./AgentSignIn'))
export type Props = {
  m: Model
  slot: string
  destination: RuntimeLocation
  home: string
  save: (kind: Kind, path: string, native?: boolean) => Promise<void>
  close?: () => void
}
export type Plan = {
  kind: Kind
  version: string
  home: string
  directory: string
  environment: string
  programPath: string
  environmentPath: string
  missing: string[]
  installed: boolean
  conflict?: string | null
  conflictTarget?: Location | null
}
type Location = 'directory' | 'environment'
type Status = { authorized: boolean }

function Action({
  kind,
  link,
  installed,
  disabled,
  onClick,
}: {
  kind: Kind
  link?: boolean
  installed?: boolean
  disabled: boolean
  onClick: () => void
}) {
  const name = agentNames[kind]
  const text = link ? '关联已有应用' : installed ? '授权' : '下载并授权'
  return (
    <span className="agent-choice">
      <button type="button" disabled={disabled} onClick={onClick} aria-label={text + ' ' + name}>
        {link ? <AppWindow /> : installed ? <LogIn /> : <Download />}
        {text}
      </button>
      {(link || !installed) && (
        <Explain label={name + ' ' + text}>
          {link && <b>使用已安装的应用</b>}
          <span>
            {link
              ? '选择 Agent 应用或其所在文件夹，沿用其登录信息。'
              : '选择安装位置，下载后登录 Agent。'}
          </span>
        </Explain>
      )}
    </span>
  )
}

function InstallMenu({
  kind,
  jobKey,
  slot,
  destination,
  disabled,
  prepare,
}: {
  kind: Kind
  disabled: boolean
  jobKey: string
  slot: string
  destination: RuntimeLocation
  prepare: (k: Kind, link?: boolean) => Promise<void>
}) {
  const [open, set] = useState(false)
  const job = useJob(jobKey)
  const directory = preferences.getItem(jobKey)
  const [checked, check] = useState<{ key: string; installed: boolean }>()
  const installed = checked?.key === jobKey ? checked.installed : !!directory
  useEffect(() => {
    if (!open || !directory || job?.busy) return
    let active = true
    void onServer(slot)<Plan>('agent_setup', {
      destination,
      progress: new Channel<DownloadProgress>(),
      request: { action: 'plan', kind, directory },
    })
      .then((result) => {
        if (!active || preferences.getItem(jobKey) !== directory) return
        check({ key: jobKey, installed: result.installed })
        if (!result.installed && result.directory === directory) preferences.removeItem(jobKey)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [jobKey, slot, kind, open, directory, job?.busy])
  if (job?.busy)
    return job.progress ? (
      <Progress brief value={job.progress} />
    ) : (
      <span className="catalog-status">正在安装</span>
    )
  const choose = (link: boolean) => {
    set(false)
    void prepare(kind, link)
  }
  return (
    <Popover.Root open={open} onOpenChange={set}>
      {job?.error && (
        <button
          type="button"
          disabled={disabled}
          className="remote-action danger"
          data-hint={cleanFailure(job.error)}
          onClick={() => void prepare(kind)}
        >
          安装失败 ›
        </button>
      )}
      <Popover.Trigger
        type="button"
        className="install-trigger"
        disabled={disabled}
        aria-label={'添加 ' + agentNames[kind]}
      >
        添加
        <ChevronDown size={13} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="menu install-options"
          align="end"
          sideOffset={6}
          collisionPadding={10}
        >
          <Action kind={kind} installed={installed} disabled={disabled} onClick={() => choose(false)} />
          <Action link kind={kind} disabled={disabled} onClick={() => choose(true)} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

type Intent = {
  kind: Kind
  link: boolean
  destination: RuntimeLocation
  path?: string
  paths?: Partial<Plan>
}
export function AgentCatalog(props: Props) {
  const { m, slot, home, save } = props
  const [inventory] = useState(() => programInventory())
  const [pending, set] = useState<Intent>()
  const [failed, setFailed] = useState<Intent>()
  const [setup, showSetup] = useState<{ report: Report; error?: string }>()
  const [busy, work] = useState<Kind>()
  const [error, fail] = useState('')
  const target = pending?.destination ?? props.destination
  const key = (kind: Kind, d: RuntimeLocation) => installScope(m, slot, d) + '.' + kind
  const close = () => {
    set(undefined)
    showSetup(undefined)
    fail('')
  }
  async function start(next: Intent) {
    if (next.link && next.path) {
      await save(next.kind, next.path, next.destination.native)
      close()
      return
    }
    set(next)
    showSetup(undefined)
  }
  async function inspect(next: Intent) {
    const { kind, link, destination } = next
    const runtimeKind = (link && next.path) || kind === 'claude' ? kind : undefined
    const report = await onServer(slot)<Report>('program_environment', {
      destination,
      kind: runtimeKind,
      program: next.path,
    })
    if (report.missing.length && !report.command && !report.missing.includes('tmux')) {
      try {
        const r = await onServer(slot)<Report>('program_environment', {
          destination,
          kind: runtimeKind,
          program: next.path,
          confirm: {
            missing: report.missing,
            directory:
              next.paths?.environment || selectedDirectory(m, slot, destination) || report.directory,
            command: null,
          },
        })
        if (r.missing.length) throw Error('运行环境未就绪 · ' + r.missing.join('、'))
      } catch (e) {
        set(next)
        showSetup({ report, error: cleanFailure(e) })
        return
      }
      await start(next)
    } else if (report.missing.length) {
      set(next)
      showSetup({ report })
    } else await start(next)
  }
  async function prepare(kind: Kind, link = false, destination = target) {
    fail('')
    work(kind)
    setFailed(undefined)
    try {
      if (link) await start({ kind, link, destination })
      else await inspect({ kind, link, destination })
    } catch (e) {
      setFailed({ kind, link, destination })
      fail(cleanFailure(e))
    } finally {
      work(undefined)
    }
  }
  if (pending && setup)
    return (
      <RuntimeSetup
        key={String(target.native)}
        m={m}
        slot={slot}
        destination={target}
        report={setup.report}
        initialError={setup.error}
        initialFolder={pending.paths?.environment || selectedDirectory(m, slot, target)}
        kind={(pending.link && pending.path) || pending.kind === 'claude' ? pending.kind : undefined}
        program={pending.path}
        onDirectory={(path) => preferences.setItem(installScope(m, slot, target) + '.runtime', path)}
        back={close}
        switchLocation={async (destination, path) => {
          await inspect({
            kind: pending.kind,
            link: pending.link,
            destination,
            paths: { environment: path },
          })
        }}
        done={() => start(pending)}
      />
    )
  if (pending && !pending.link)
    return (
      <Install
        key={pending.kind + String(target.native)}
        {...props}
        kind={pending.kind}
        destination={target}
        initial={pending.paths}
        switchLocation={(destination, paths) =>
          inspect({ kind: pending.kind, link: false, destination, paths })
        }
        close={close}
      />
    )
  return (
    <div className="agent-catalog">
      {catalog.map((k) => (
        <Fragment key={k}>
          <div className="catalog-row">
            <AgentIcon kind={k} />
            <span className="catalog-name">{agentNames[k]}</span>
            {busy === k ? (
              <span className="catalog-status">
                <LoaderCircle size={14} className="spin" /> 正在验证
              </span>
            ) : (
              <InstallMenu
                slot={slot}
                destination={target}
                jobKey={key(k, target)}
                kind={k}
                disabled={!!busy}
                prepare={prepare}
              />
            )}
          </div>
          {error && failed?.kind === k && (
            <InlineError className="catalog-error" message={error}>
              {environmentName(failed.destination.runtime) && (
                <button
                  className="remote-action"
                  type="button"
                  onClick={() =>
                    void prepare(failed.kind, failed.link, {
                      ...failed.destination,
                      native: !failed.destination.native,
                    })
                  }
                >
                  切换到{environmentName(failed.destination.runtime, !failed.destination.native)}
                </button>
              )}
            </InlineError>
          )}
        </Fragment>
      ))}
      {pending?.link && (
        <RuntimePicker
          m={m}
          slot={slot}
          destination={target}
          initial={environmentName(target.runtime) ? '~' : home || '~'}
          purpose="program"
          program={pending.kind}
          inventory={inventory}
          close={close}
          choose={async (path, destination) => {
            const next = { ...pending, destination, path }
            await inspect(next)
          }}
        />
      )}
    </div>
  )
}

function Install({
  m,
  slot,
  destination,
  kind,
  save,
  close,
  initial,
  switchLocation,
}: Props & {
  kind: Kind
  initial?: Partial<Plan>
  switchLocation: (destination: RuntimeLocation, paths: Partial<Plan>) => Promise<void>
}) {
  const jobKey = installScope(m, slot, destination) + '.' + kind
  const job = useJob(jobKey)
  const [progress, notify] = useState<DownloadProgress | undefined>(job?.progress)
  const lastStep = useRef<DownloadProgress | undefined>(job?.progress)
  const [plan, setPlan] = useState<Plan>()
  const [auth, setAuth] = useState<'key' | 'terminal'>()
  const [busy, work] = useState('正在检测环境')
  const [error, fail] = useState('')
  const [ready, setReady] = useState(false)
  const [again, retry] = useState(0)
  const current = useRef(false)
  const name = agentNames[kind]
  const Login = kind === 'codex' ? CodexSignIn : SignIn
  const backgroundFailure = name + ' 安装失败，可在「添加 Agent」查看详情'
  const input = useRef<HTMLInputElement>(null)
  function request<T>(action: string, p?: Partial<Plan>, secret?: string) {
    const channel = new Channel<DownloadProgress>()
    channel.onmessage = (step) => {
      if (action === 'install') {
        lastStep.current = step
        markJob(jobKey, { busy: true, progress: step })
        if (current.current) notify(step)
      }
    }
    return onServer(slot)<T>('agent_setup', {
      progress: channel,
      destination,
      request: {
        action,
        kind,
        directory: p?.directory,
        environment: p?.environment || selectedDirectory(m, slot, destination),
        secret,
      },
    })
  }
  function handle(e: unknown) {
    if (!current.current) return
    fail(cleanFailure(e))
    work('')
  }
  async function inspect(paths?: Partial<Plan>, opening = false) {
    fail('')
    work('正在检测环境')
    try {
      const p = await request<Plan>('plan', paths)
      if (!current.current) return
      setPlan(p)
      if (p.installed) {
        preferences.setItem(jobKey, p.directory)
        if (!paths?.environment && !(opening && job?.error)) {
          await check(p, true)
          return
        }
      } else if (preferences.getItem(jobKey) === p.directory) preferences.removeItem(jobKey)
      if (opening && job?.error) fail(job.error)
      else if (!opening && job?.error) {
        markJob(jobKey)
        notify(undefined)
      }
    } catch (e) {
      handle(e)
    } finally {
      if (current.current) work('')
    }
  }
  useEffect(() => {
    current.current = true
    if (job?.error && m.toast === backgroundFailure) m.setToast('')
    const saved = preferences.getItem(jobKey)
    void inspect(initial || job?.paths || (saved ? { directory: saved } : undefined), true)
    return () => {
      current.current = false
    }
  }, [])
  async function finish(p: Plan) {
    if (!current.current) return
    setAuth(undefined)
    setReady(true)
    work('正在添加')
    try {
      await save(kind, p.programPath, destination.native)
      close?.()
    } catch (e) {
      handle(e)
    }
  }
  async function check(p: Plan, initial = false) {
    if (!current.current) return
    fail('')
    work('正在确认登录')
    try {
      const { authorized } = await request<Status>('status', p)
      if (!current.current) return
      if (authorized) return finish(p)
      work('')
      if (kind === 'dsh') {
        setAuth('key')
        return
      }
      if (initial) {
        setAuth('terminal')
        retry((n) => n + 1)
      } else {
        setAuth(undefined)
        fail('尚未完成登录，可继续授权。')
      }
    } catch (e) {
      setAuth(undefined)
      handle(e)
    }
  }
  async function install() {
    if (!plan || busy || plan.conflict) return
    fail('')
    if (ready) return finish(plan)
    if (plan.installed) return check(plan, true)
    work('正在准备下载')
    lastStep.current = undefined
    notify(undefined)
    markJob(jobKey, { busy: true })
    try {
      const p = await request<Plan>('install', plan)
      if (!p.installed) throw Error('安装验证未通过')
      preferences.setItem(jobKey, p.directory)
      markJob(jobKey)
      if (!current.current) return
      notify(undefined)
      setPlan(p)
      await check(p, true)
    } catch (e) {
      markJob(jobKey, {
        busy: false,
        error: cleanFailure(e),
        progress: lastStep.current,
        paths: { directory: plan.directory, environment: plan.environment },
      })
      if (!current.current) m.setToast(backgroundFailure)
      handle(e)
    }
  }
  async function submitKey() {
    if (!input.current || !plan || busy) return
    const value = input.current.value.trim()
    if (!value) return input.current.focus()
    input.current.value = ''
    work('正在验证密钥')
    fail('')
    try {
      const status = await request<Status>('credential', plan, value)
      if (!status.authorized) throw Error('未能确认密钥')
      await finish(plan)
    } catch (e) {
      handle(e)
    }
  }
  function location(field: Location) {
    if (!plan) return null
    const program = field === 'directory'
    const path = program ? parentPath(plan.programPath) : plan.environmentPath
    return (
      <LocationField
        {...{ m, slot, destination, program, path }}
        home={plan.home}
        invalid={
          plan.conflictTarget === field ||
          (locationProblem(error) && (progress?.component === 'node' ? !program : program))
        }
        disabled={!!busy || !!auth || ready}
        choose={async (path, next) => {
          if (field === 'environment')
            preferences.setItem(installScope(m, slot, next) + '.runtime', path)
          if (!!next.native !== !!destination.native) await switchLocation(next, { [field]: path })
          else await inspect({ ...plan, [field]: path })
        }}
      />
    )
  }
  return (
    <div className="agent-install">
      <div className="catalog-header">
        <AgentIcon kind={kind} />
        <strong>{name}</strong>
        {plan && <small>v{plan.version}</small>}
        {environmentName(destination.runtime) && (
          <small>{environmentName(destination.runtime, destination.native)}</small>
        )}
        <button type="button" className="remote-action" onClick={close}>
          {busy || auth ? '关闭' : '更换 Agent'}
        </button>
      </div>
      {plan && (
        <>
          {!auth && !plan.installed && location('directory')}
          {!auth &&
            !plan.installed &&
            (plan.conflictTarget === 'environment' ||
              (!!error &&
                (progress?.component === 'node' || /环境目录|依赖目录|配置环境/.test(error)))) &&
            location('environment')}
          {auth === 'terminal' && (
            <Suspense fallback={<span className="catalog-status">正在打开登录…</span>}>
              <Login
                key={again}
                m={m}
                slot={slot}
                destination={destination}
                plan={plan}
                fail={(e) => {
                  setAuth(undefined)
                  handle(e)
                }}
                ended={() => void check(plan)}
              />
            </Suspense>
          )}
          {auth === 'key' && (
            <label className="catalog-key">
              DeepSeek API Key
              <input
                type="password"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                ref={input}
                disabled={!!busy}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void submitKey()
                  }
                }}
              />
              <small>仅向 DeepSeek 验证，密钥保存在此安装目录，仅当前系统用户可读。</small>
            </label>
          )}
        </>
      )}
      {(error || plan?.conflict) && (
        <Failure
          error={
            error ||
            (plan?.conflictTarget === 'environment'
              ? '运行环境目录不可用，请更换位置。\n' + plan.conflict
              : plan?.conflict || '')
          }
          device={slot === '@device' ? '本机' : m.servers.get(slot) ? m.servers.name(slot) : undefined}
          component={progress?.component === 'node' ? 'Node.js' : name}
          stage={progress?.stage}
          location={
            progress?.component === 'node' || plan?.conflictTarget === 'environment'
              ? plan?.environmentPath
              : plan?.programPath
          }
        />
      )}
      {busy && progress && <Progress value={progress} />}
      <div className="catalog-footer">
        {busy ? (
          progress ? null : (
            <span className="catalog-status" role="status">
              <LoaderCircle size={14} className="spin" />
              {busy}
            </span>
          )
        ) : (
          plan &&
          !plan.conflict &&
          !error && (
            <span className="catalog-status">
              {(ready || plan.installed) && <Check size={14} />}
              {ready ? '已授权' : plan.installed ? '已安装' : ''}
            </span>
          )
        )}
        {!busy &&
          (auth === 'terminal' ? (
            <button type="button" className="secondary" onClick={() => setAuth(undefined)}>
              取消登录
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={!!plan?.conflict}
              onClick={() => {
                if (!plan) void inspect()
                else if (auth === 'key') void submitKey()
                else void install()
              }}
            >
              {!plan
                ? '重新检测'
                : auth === 'key'
                  ? '验证并添加'
                  : ready
                    ? '添加'
                    : plan.installed
                      ? '授权'
                      : error
                        ? '重新下载'
                        : '下载并授权'}
            </button>
          ))}
      </div>
    </div>
  )
}
