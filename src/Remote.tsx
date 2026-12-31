import { InlineError, ErrorDetails } from './Feedback'
import { ServerStatus } from './Servers'
import { forgetProgram } from './newChat'
import { CheckUpdates, useAgentUpdates } from './AgentUpdates'
import { Storage } from './Storage'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { quotaId, quotas } from './agentInfo'
import { Check, ChevronRight, Plus, RefreshCw } from 'lucide-react'
import { serverChoice, serverPrograms, shortLocation } from './agents'
import { AgentEditor } from './AgentEditor'
import { type Model } from './useWorkspace'
import { type Bridge } from './bridge'
import type { Candidate, Probe } from './types'
import { SettingLine } from './SettingLine'
import { Environment } from './Environment'
import { Explain, useInspection } from './RuntimeChecks'
import { Preview } from './PluginSettings'
import { onServer, wireSlot } from './routes'
import './remote.css'

function Agents({ m, add }: { m: Model; add: () => void }) {
  const { c, scope, servers } = m
  const registrations = serverPrograms(c)
  const previous = servers.saved.find((row) => row.id === scope)?.details?.agents
  const prior = registrations.map((program) =>
    previous?.find(
      (a) => a.path === program.path && a.kind === program.kind && !!a.native === !!program.native,
    ),
  )
  const scan = useInspection<Probe>(
    m,
    'available_agents',
    JSON.stringify([
      c.target.codex,
      c.unavailable,
      ...registrations.map((p) => [p.instance, p.path, p.kind, p.native, p.signedOut]),
    ]),
  )
  const updates = useAgentUpdates(scope, c.device.route, () => {
    scan.refresh()
  })
  const canUpdate = !c.direct && !c.viaDevice && registrations.some((a) => a.instance && !a.published)
  const accountLabel = (program: (typeof registrations)[number]) => {
    if (!program.instance) return ''
    const choice = serverChoice(scope, program.instance)
    if (m.agentLogins[choice] === false) return ''
    const info = quotas.peek(quotaId(m.servers.quotaOwner, choice, program.path))
    return (
      [info?.name, info?.email].filter(Boolean).join(' · ') ||
      (!info && !program.signedOut ? prior[registrations.indexOf(program)]?.accountLabel || '' : '')
    )
  }
  // Persist only the two display fields in the existing account-scoped
  // server summary. Live meter changes must never cause a disk write.
  const names = useSyncExternalStore(quotas.subscribe, () =>
    JSON.stringify(registrations.map(accountLabel)),
  )
  const rows: Candidate[] = registrations.map((program, i) => ({
    ...(scan.data?.agents.find(
      (a) => a.path === program.path && a.kind === program.kind && !!program.native === !!a.native,
    ) ?? {
      kind: program.kind,
      name: program.name,
      path: program.path,
      version:
        (program.instance === c.instance && c.codexVersion.match(/\d+\.\d+\.\d+[^ ]*/)?.[0]) ||
        prior[i]?.version ||
        '',
      signedOut: program.signedOut || prior[i]?.signedOut,
      problem:
        scan.data?.runtimeError && !program.native
          ? '原运行环境暂不可用'
          : scan.data && !c.direct
            ? '找不到程序，请检查安装位置'
            : '',
    }),
    ...(program.instance && c.unavailable?.includes(program.instance)
      ? { problem: '原运行环境暂不可用', signedOut: false }
      : {}),
    accountLabel: accountLabel(program),
    published: program.published,
    native: program.native,
    environment: program.environment,
  }))
  useEffect(() => {
    if (!scan.data) return
    const inactive = registrations.flatMap((p, i) =>
      p.instance && rows[i].signedOut ? [serverChoice(scope, p.instance)] : [],
    )
    if (inactive.length) m.reportLogin(inactive, false)
    servers.describe(
      scope,
      c.device.route,
      {
        agents: rows.map(
          ({ name, path, kind, version, published, native, environment, signedOut }, i) => ({
            name,
            path,
            kind,
            version,
            published,
            native,
            environment,
            accountLabel: signedOut ? undefined : accountLabel(registrations[i]) || undefined,
            problem: '',
          }),
        ),
      },
      c.profile.defaultWorkspace,
    )
  }, [scope, c.device.route, c.profile.defaultWorkspace, scan.data, names])
  return (
    <section className="remote-group">
      <div className="server-heading">
        <h3>Agent 列表</h3>
        {canUpdate && registrations.length > 1 && <CheckUpdates updates={updates} />}
        <button className="remote-action" onClick={add}>
          <Plus />
          添加 Agent
        </button>
      </div>
      <div className="remote-card">
        {canUpdate && updates.error && <InlineError className="update-error" message={updates.error} />}
        {rows.map((a, i) => (
          <AgentEditor
            m={m}
            refresh={() => {
              scan.refresh()
            }}
            key={registrations[i].instance ?? a.path}
            candidate={a}
            hint={
              registrations.some(
                (other, j) =>
                  j !== i &&
                  other.kind === a.kind &&
                  accountLabel(other) === accountLabel(registrations[i]),
              )
                ? shortLocation(a.path)
                : undefined
            }
            updates={canUpdate && !a.published ? updates : undefined}
            remove={async () => {
              const instance = registrations[i].instance
              if (c.direct) return servers.disconnect(scope, true)
              if (!instance) throw Error('未找到已登记的程序')
              const next = await onServer(scope)<typeof c>('remove_program', { instance })
              forgetProgram(serverChoice(scope, instance))
              servers.refreshAgentList(scope, next)
              if (m.shared.resolve(m.programs(), m.saved.defaultAgent) === serverChoice(scope, instance))
                m.patch({ defaultAgent: undefined })
            }}
            instance={registrations[i].instance}
          />
        ))}
        {!rows.length && <p className="quiet">尚未添加 Agent</p>}
        {scan.error && (
          <button className="remote-action" onClick={scan.refresh}>
            <RefreshCw />
            重新读取 Agent 列表
          </button>
        )}
      </div>
    </section>
  )
}
export function Remote({ m, b, add }: { m: Model; b: Bridge; add: () => void }) {
  const { c, scope, servers } = m
  const [revision, recheck] = useState(0)
  const saved = servers.saved.find((x) => x.id === scope)
  const active = servers.get(scope)
  const relay = !m.stations.snapshot?.noRelay?.includes(wireSlot(scope))
  const t = c.target
  const [removing, remove] = useState(false)
  const [fault, fail] = useState('')
  const busy = servers.loading.includes(scope)
  const reason = !busy && servers.errors[scope]?.replace(/^Error: /, '')
  const launcherError = reason && /^(bash|sh|zsh):|No such file or directory/i.test(reason)
  async function act(fn: () => Promise<unknown>) {
    try {
      fail('')
      await fn()
    } catch (e) {
      fail(String(e))
    }
  }
  return (
    <div className="remote-detail">
      <section className="remote-group">
        <div className="server-heading">
          <h3>SSH 连接</h3>
          <ServerStatus m={m} id={scope} />
        </div>
        <div className="remote-card">
          <SettingLine name="主机">
            {active
              ? (t.host || t.alias) + (t.port === 22 ? '' : ':' + t.port)
              : saved?.address || servers.name(scope)}
          </SettingLine>
          <SettingLine name="SSH 用户">{active ? c.workspace : saved?.user || '—'}</SettingLine>
          {!saved?.direct && (
            <SettingLine
              name={
                <span className="check-name">
                  自动连接
                  <Explain label="自动连接">
                    <b>自动连接</b>
                    <span>启动时自动连接，必要时提示输入验证码。</span>
                  </Explain>
                </span>
              }
            >
              <button
                className="switch"
                role="switch"
                aria-label="自动连接"
                aria-checked={!!saved?.auto}
                onClick={() => servers.autoConnect(scope, !saved?.auto)}
              >
                <i />
              </button>
            </SettingLine>
          )}
          {!saved?.direct && (
            <SettingLine
              name={
                <span className="check-name">
                  允许通过此服务器中转
                  <Explain label="服务器中转">
                    <b>个人设备互联</b>
                    <span>设备之间无法直连时，可借用这台服务器传输加密数据，可能产生服务器流量。</span>
                  </Explain>
                </span>
              }
            >
              <button
                className="switch"
                role="switch"
                aria-label="允许通过此服务器中转"
                aria-checked={relay}
                disabled={busy || !m.stations.snapshot}
                onClick={() =>
                  void act(() =>
                    m.stations.change({ type: 'serverRelay', id: wireSlot(scope), enabled: !relay }),
                  )
                }
              >
                <i />
              </button>
            </SettingLine>
          )}
          {active && !c.direct && !c.station && (
            <>
              {b.fault && <InlineError className="plugin-error" message={b.fault} />}
              {b.caps.online && b.caps.installed.browser && <Preview m={m} b={b} />}
            </>
          )}
        </div>
      </section>
      {!active && (
        <>
          <div className="server-heading">
            {reason ? (
              <InlineError
                className="server-diagnostic"
                message={launcherError ? '启动环境不可用' : reason}
                details={
                  launcherError && (
                    <ErrorDetails key={reason} message={reason} headline="启动环境不可用" />
                  )
                }
              />
            ) : (
              <span />
            )}
            <button
              className="primary"
              disabled={busy}
              onClick={() => void servers.connect(scope).catch(() => {})}
            >
              {busy ? '连接中…' : servers.errors[scope]?.includes('需要验证') ? '继续连接' : '重新连接'}
            </button>
          </div>
          <section className="remote-group dormant">
            <div className="server-heading">
              <h3>Agent 列表</h3>
              <button className="remote-action" disabled>
                <Plus />
                添加 Agent
              </button>
            </div>
            <div className="remote-card">
              {saved?.details?.agents.map((a) => (
                <AgentEditor
                  key={(a.native ? 'host' : '') + a.kind + a.path}
                  m={m}
                  candidate={a}
                  readOnly
                  refresh={() => {}}
                />
              ))}
              {!saved?.details?.agents.length && <p className="quiet">连接后可查看 Agent</p>}
            </div>
            <h3>运行环境</h3>
            <div className="remote-card">
              <SettingLine name="环境状态">
                {saved?.details?.checked ? (
                  <span title="上次检测通过" className="offline-pass">
                    <Check />
                    已就绪
                  </span>
                ) : saved?.details?.checked === false ? (
                  <span className="offline-pass">需检查</span>
                ) : (
                  '未连接'
                )}
              </SettingLine>
              {saved?.details?.location && (
                <SettingLine name="安装位置">{saved.details.location}</SettingLine>
              )}
              <SettingLine name="默认工作目录">{saved?.directory || '—'}</SettingLine>
            </div>
          </section>
        </>
      )}
      {active && (
        <>
          <Agents key={revision} m={m} add={add} />
          <section className="remote-group">
            <h3>运行环境</h3>
            <div className="remote-card">
              <Environment m={m} onReady={() => recheck((x) => x + 1)} />
              {c.direct ? (
                <SettingLine name="默认工作目录">{c.profile.defaultWorkspace}</SettingLine>
              ) : (
                <button className="directory-row" onClick={() => m.setPopup({ kind: 'directory' })}>
                  默认工作目录<span>{c.profile.defaultWorkspace}</span>
                  <ChevronRight />
                </button>
              )}
            </div>
          </section>
        </>
      )}
      {servers.syncErrors[scope] && (
        <div className="server-heading">
          {servers.syncErrors[scope]}
          <button className="secondary" onClick={() => void act(() => servers.sync(scope))}>
            重试同步
          </button>
        </div>
      )}
      {fault && <InlineError message={fault} />}
      {!saved?.direct && (
        <Storage
          slot={scope}
          identity={active?.c.device.route}
          online={!!active?.c.device.route}
          disconnected={() => servers.disconnect(scope)}
        />
      )}
      <div className="connection-actions">
        {!saved?.direct && (
          <button
            className="remote-action"
            disabled={busy}
            onClick={() => void act(() => servers.editConnection(scope))}
          >
            编辑连接
          </button>
        )}
        <div className="spacer" />
        {active && !c.direct && (
          <button className="remote-action" onClick={() => m.setPopup({ kind: 'logout' })}>
            清除 SSH 登录凭据
          </button>
        )}
        {active && (
          <button className="remote-action" onClick={() => void act(() => servers.disconnect(scope))}>
            断开连接
          </button>
        )}
        {!saved?.direct && (
          <button className="remote-action danger" disabled={busy} onClick={() => remove(true)}>
            移除服务器
          </button>
        )}
      </div>
      {removing && (
        <div className="plugin-confirm">
          移除本机连接？服务器上的对话和文件会保留。
          <button className="secondary" onClick={() => remove(false)}>
            取消
          </button>
          <button
            className="primary destructive"
            onClick={() => void act(() => servers.disconnect(scope, true))}
          >
            确认移除
          </button>
        </div>
      )}
    </div>
  )
}
