import { InlineError, ErrorDetails } from './Feedback'
import { Components, RuntimeDirectory, selectedDirectory } from './RuntimeDirectory'
import { onHost, agentTitle } from './agents'
import { cleanFailure } from './InstallFeedback'
import { Disclosure } from './Disclosure'
import { LocationField, type Report } from './RuntimeSetup'
import { useEffect, useState } from 'react'
import { Check, CircleHelp, RefreshCw, ChevronRight, Copy, LoaderCircle } from 'lucide-react'
import { Tooltip } from 'radix-ui'
import { slotOf, onServer } from './routes'
import type { Model } from './useWorkspace'
import { SettingLine } from './SettingLine'
import { RuntimePanel, Result, useInspection, clearInspection } from './RuntimeChecks'
import './environment.css'

export function Temporary({ m, id }: { m: Model; id: string }) {
  const slot = slotOf(id)
  return (
    <span className="temporary" onPointerDown={(e) => e.stopPropagation()}>
      <button
        className="temporary-label"
        onClick={() => {
          m.servers.inspect(slot)
          m.showView('remote')
        }}
      >
        临时模式
      </button>
      <Tooltip.Provider delayDuration={280}>
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <button className="temporary-help" aria-label="临时模式说明">
              <CircleHelp aria-hidden="true" />
            </button>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content
              side="bottom"
              align="start"
              sideOffset={8}
              collisionPadding={12}
              className="temporary-tip"
            >
              <b>断开后不保留会话</b>
              <span>前往「设备管理 → {m.servers.name(slot)}」安装环境</span>
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      </Tooltip.Provider>
    </span>
  )
}

type State = { report?: Report; busy?: 'check' | 'install'; issue?: string; detail?: string }
// Track installs across page switches. Never share a pending operation between connections.
const jobs = new Map<string, Promise<State>>()
export function Environment({ m, onReady }: { m: Model; onReady: () => void }) {
  const slot = m.scope
  const jobKey = JSON.stringify([slot, m.c.device.route])
  const direct = !!m.c.direct
  const [state, set] = useState<State>({})
  const [expanded, expand] = useState(false)
  const [copied, copy] = useState(false)
  const [opening, open] = useState(false)
  const { report, busy, issue, detail } = state
  const probe = useInspection<Report>(m, 'environment_setup')
  const info = report ?? probe.data
  const test = useInspection<{
    program?: boolean
    codex?: boolean
    login?: boolean
    directory: boolean
    executor?: boolean
    sandbox?: string
    diagnostic?: string
  }>(m, 'diagnose', JSON.stringify([m.c.profile.defaultWorkspace, m.c.target.codex]))
  const check = test.data
  const target = { route: m.c.device.route, native: onHost(m.c) }
  const details = check
    ? [
        [
          agentTitle(m.c.agent),
          m.c.target.codex && (check.program ?? check.codex) === false ? false : undefined,
        ],
        ['工作区执行组件', check.executor],
        ['登录', check.login === false ? false : undefined],
        ['工作目录', check.directory],
        ['命令沙箱', check.sandbox === undefined ? undefined : check.sandbox === 'ok'],
      ].filter((v): v is [string, boolean] => typeof v[1] === 'boolean')
    : []
  const failed = details.filter((v) => !v[1])
  const refreshing = test.refreshing || probe.refreshing
  const ready = info && !info.missing.length && !!check && !failed.length
  const failure = failed.length
    ? failed.map(([label]) => label).join('、') + '需检查'
    : (!info && probe.error) || test.error
      ? '检测失败'
      : undefined
  const diagnosis = check?.diagnostic || test.error || (!info && probe.error)
  const expandable = !!info && !direct && !busy && !info.missing.length
  const retry = () => {
    if (refreshing) return
    set({})
    probe.refresh()
    test.refresh()
  }

  const directory = selectedDirectory(m, slot, target) || info?.directory
  useEffect(() => {
    if (info && check)
      m.servers.describe(
        slot,
        m.c.device.route,
        { checked: !!ready, location: directory },
        m.c.profile.defaultWorkspace,
      )
  }, [slot, info, check, ready, directory, m.c.device.route, m.c.profile.defaultWorkspace])
  const privateTools = report?.missing.some((v) => v !== 'tmux')
  const possible = !report?.missing.includes('tmux') || !!report.command
  const manual = report?.command?.replace(/^sudo -n /, 'sudo ')
  useEffect(() => {
    let live = true
    const job = jobs.get(jobKey)
    if (job) {
      set({ busy: 'install' })
      void job.then((next) => {
        if (live) {
          set(next)
          if (next.report && !next.report.missing.length) {
            test.refresh()
            onReady()
          }
        }
      })
    }
    return () => {
      live = false
    }
  }, [jobKey])
  async function run(approved?: Report) {
    if (busy || jobs.has(jobKey)) return
    copy(false)
    set({ busy: approved ? 'install' : 'check', report: approved })
    const job = onServer(slot)<Report>(
      'environment_setup',
      approved
        ? {
            confirm: {
              missing: approved.missing,
              command: approved.command,
              directory: approved.directory,
            },
            route: approved.route,
          }
        : {},
    )
      .then((r): State => ({
        report: r,
        issue: r.missing.length && approved ? '仍有依赖未就绪，请检查软件源或版本。' : undefined,
      }))
      .catch((e): State => {
        const message = cleanFailure(e)
        const password = /sudo:.*(password|terminal|tty|密码)|not in the sudoers/i.test(message)
        return {
          report: approved,
          issue: password
            ? '需要管理员授权。请在服务器终端运行下方命令。'
            : approved
              ? message
              : '无法检测环境，请重试。',
          detail: password || !approved ? message : undefined,
        }
      })
    if (approved) jobs.set(jobKey, job)
    const next = await job
    if (jobs.get(jobKey) === job) jobs.delete(jobKey)
    clearInspection(m)
    if (next.report && !next.report.missing.length) {
      test.refresh()
      onReady()
    }
    set(next)
  }
  return (
    <section className="env-setup">
      <RuntimePanel
        expanded={expanded}
        toggle={() => expand((v) => !v)}
        help={
          <>
            <b>运行环境</b>
            <span>检查 Agent 启动和工作区操作所需的组件。</span>
          </>
        }
        tip={info?.missing.length ? '缺少 ' + info.missing.join('、') : undefined}
        refresh={expandable || (!busy && failure && !info?.missing.length) ? retry : undefined}
        pending={refreshing}
        details={
          expandable && (
            <>
              <Components components={info.components} />
              {details.map(([label, ok]) => (
                <SettingLine name={label} key={label}>
                  {ok ? <Check size={15} className="good" /> : <span className="danger">未通过</span>}
                </SettingLine>
              ))}
              <Launcher m={m} key={m.c.device.route} />
              {diagnosis && <InlineError className="env-error" message={cleanFailure(diagnosis)} />}
            </>
          )
        }
      >
        {!busy && !info?.missing.length && <Result ok={!!ready} failed={failure} />}
        {busy ? (
          <span className="env-busy" role="status">
            <LoaderCircle className="spin" />
            {busy === 'check' ? '正在检测' : '正在安装'}
          </span>
        ) : ready && direct ? (
          <button
            className="secondary"
            disabled={opening}
            onClick={async () => {
              open(true)
              try {
                await m.servers.connect(crypto.randomUUID(), false, m.c.target)
              } catch (e) {
                m.setToast(String(e))
              } finally {
                open(false)
              }
            }}
          >
            连接完整工作区
            <ChevronRight />
          </button>
        ) : report?.missing.length ? (
          <div className="env-actions">
            <button className="secondary" onClick={() => set({})}>
              取消
            </button>
            {possible && !issue ? (
              <button className="primary" onClick={() => void run(report)}>
                确认安装
              </button>
            ) : (
              <button className="secondary" onClick={() => void run()}>
                重新检测
              </button>
            )}
          </div>
        ) : info?.missing.length ? (
          <div className="env-actions">
            <button
              className="secondary"
              onClick={() => set({ report: { ...info, directory: directory || info.directory } })}
            >
              安装环境
            </button>
            <button className="icon small" aria-label="重新检测依赖" onClick={probe.refresh}>
              <RefreshCw />
            </button>
          </div>
        ) : null}
      </RuntimePanel>
      {!expandable && diagnosis && !busy && !issue && (
        <InlineError className="env-error" message={cleanFailure(diagnosis)} />
      )}
      {expandable && (
        <RuntimeDirectory
          m={m}
          slot={slot}
          target={target}
          home={info.home}
          fallback={info.directory}
          onChange={(path) => m.servers.describe(slot, m.c.device.route, { location: path })}
        />
      )}
      {ready && direct && <p className="quiet">登录后新开完整工作区，当前临时终端保持运行。</p>}
      {issue || (report?.missing.length && !busy) ? (
        <div className="env-plan">
          {privateTools && report && (
            <LocationField
              m={m}
              slot={slot}
              destination={{ route: report.route }}
              path={report.directory}
              home={report.home}
              choose={(path) => set({ report: { ...report, directory: path } })}
            />
          )}
          {issue ? (
            <InlineError
              className="env-error"
              message={issue}
              details={detail && <ErrorDetails message={detail} />}
            />
          ) : (
            (manual || !possible) && (
              <p>{manual ? 'tmux 由服务器系统包管理器安装。' : '请先在服务器安装 tmux。'}</p>
            )
          )}
          {manual && (
            <Disclosure key={issue ? 'issue' : 'plan'} title="安装命令" defaultOpen={!!issue}>
              <div className="env-code">
                <code>{issue ? manual : report?.command}</code>
                <button
                  className="icon"
                  aria-label="复制安装命令"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(issue ? manual : report!.command!)
                      copy(true)
                    } catch {
                      m.setToast('无法复制，请选中命令后复制')
                    }
                  }}
                >
                  {copied ? <Check /> : <Copy />}
                </button>
              </div>
            </Disclosure>
          )}
        </div>
      ) : null}
    </section>
  )
}

function Launcher({ m }: { m: Model }) {
  const route = m.c.device.route
  const [value, set] = useState<string>()
  const [draft, edit] = useState('')
  const [saving, busy] = useState(false)
  const [error, fail] = useState('')
  const request = (value?: string) => onServer(m.scope)<string>('server_launcher', { route, value })
  useEffect(() => {
    let live = true
    void request()
      .then((v) => {
        if (live) {
          set(v)
          edit(v)
        }
      })
      .catch((e) => {
        if (live) fail(String(e))
      })
    return () => {
      live = false
    }
  }, [route])
  return (
    <>
      <SettingLine name="启动器">
        <form
          className="launcher-form"
          onSubmit={async (e) => {
            e.preventDefault()
            if (saving || draft === value) return
            busy(true)
            fail('')
            try {
              const v = await request(draft.trim())
              set(v)
              edit(v)
              m.setToast('启动器将在下次连接时生效')
            } catch (e) {
              fail(String(e))
            } finally {
              busy(false)
            }
          }}
        >
          <input
            aria-label="服务器启动器"
            placeholder="不使用启动器"
            disabled={saving || value === undefined}
            value={draft}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && draft !== value) {
                e.stopPropagation()
                edit(value ?? '')
                fail('')
              }
            }}
          />
          {value !== undefined && draft !== value && (
            <button disabled={saving} className="secondary">
              保存
            </button>
          )}
        </form>
      </SettingLine>
      <p className="quiet">auto 自动检测，也可填写启动器路径。留空使用服务器原生环境。</p>
      {error && <InlineError message={error} />}
    </>
  )
}
