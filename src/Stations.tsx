import { displayPath } from './devicePath'
import { InlineError } from './Feedback'
import { shortLocation } from './agents'
import { LocalRuntime } from './RuntimeDirectory'
import { forgetProgram } from './newChat'
import { CheckUpdates, useAgentUpdates } from './AgentUpdates'
import { Storage } from './Storage'
import { Pairing, RemoveMachine } from './Pairing'
import { Fragment, useState } from 'react'
import { deviceChoice } from './agents'
import { invoke } from '@tauri-apps/api/core'
import { FolderPicker } from './FolderPicker'
import { directorySession } from './directorySession'
import {
  Check,
  ChevronRight,
  ChevronDown,
  Computer,
  Laptop,
  Monitor,
  Pencil,
  Star,
  Plus,
} from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { platformName, type Machine } from './useStations'
import { AgentEditor, AgentIcon } from './AgentEditor'
import { SettingLine } from './SettingLine'
import { DeviceEditor } from './Devices'
import { Explain } from './RuntimeChecks'
import type { Model } from './useWorkspace'
import type { Project } from './types'
import './stations.css'

export function Stations({ m }: { m: Model }) {
  const { stations } = m
  const info = stations.snapshot
  return (
    <>
      <Pairing m={m} />
      <div className="server-list machines">
        {!info &&
          (stations.error ? (
            <InlineError message={stations.error} />
          ) : (
            <p className="quiet" role="status">
              正在读取设备…
            </p>
          ))}
        {stations.list.map((d) => {
          const self = d.id === info?.local.id
          const Icon = self ? Computer : d.platform === 'macos' ? Laptop : Monitor
          const label = d.name
          return (
            <button
              className={self ? 'station-row welcome-local' : 'station-row'}
              key={d.id}
              onClick={() => {
                stations.inspect(d.id)
              }}
            >
              <Icon />
              <span>
                <b>{label}</b>
                <small>
                  {[
                    platformName(d.platform),
                    ...d.agents.filter((a) => !a.problem).map((a) => a.name),
                  ].join(' · ')}
                </small>
              </span>
              {self && <em>本机</em>}
              <span className={d.online ? 'online' : 'offline'}>{d.online ? '在线' : '离线'}</span>
              <ChevronRight />
            </button>
          )
        })}
      </div>
    </>
  )
}
export function MachineDetail({ m, d, add }: { m: Model; d: Machine; add: () => void }) {
  const [editing, edit] = useState(false)
  const [folders, pick] = useState<ReturnType<typeof directorySession>>()
  const [busy, work] = useState(false)
  const { stations, localDevice } = m
  const info = stations.snapshot!
  const self = d.id === info.local.id
  const updates = useAgentUpdates('@device', d.id, () => stations.change({ type: 'scan' }))
  const name = d.name
  const cpu = d.cpu === 'aarch64' && d.platform === 'macos' ? 'Apple Silicon' : d.cpu
  async function run(fn: () => Promise<unknown>) {
    if (busy) return
    work(true)
    try {
      await fn()
    } catch (e) {
      m.setToast(String(e))
    } finally {
      work(false)
    }
  }
  return (
    <div className="remote-detail machine-detail">
      <section className="remote-group">
        <h3>设备信息</h3>
        <div className="remote-card">
          <SettingLine name="设备名称">
            {!self ? (
              name
            ) : editing ? (
              <DeviceEditor m={m} d={localDevice} close={() => edit(false)} />
            ) : (
              <button
                className="link-row machine-name"
                aria-label="编辑本机名称"
                onClick={() => edit(true)}
              >
                <span>{name}</span>
                <Pencil />
              </button>
            )}
          </SettingLine>
          <SettingLine name="操作系统">{platformName(d.platform)}</SettingLine>
          {cpu && <SettingLine name="处理器">{cpu}</SettingLine>}
          {self && (
            <>
              {' '}
              <SettingLine
                name={
                  <span className="check-name">
                    允许其他个人设备使用本机 Agent
                    <Explain label="共享 Agent">
                      <b>使用本机登录和工作环境</b>
                      <span>
                        已关联的个人设备可启动本机
                        Agent，并以你的系统用户身份工作。关闭后停止共享的终端。
                      </span>
                    </Explain>
                  </span>
                }
              >
                <button
                  className="switch"
                  role="switch"
                  aria-label="允许其他个人设备使用本机 Agent"
                  aria-checked={d.shareAgents}
                  disabled={busy}
                  onClick={() =>
                    void run(() => stations.change({ type: 'share', enabled: !d.shareAgents }))
                  }
                >
                  <i />
                </button>
              </SettingLine>
              <SettingLine
                name={
                  <span className="check-name">
                    允许本机作为中转
                    <Explain label="本机中转">
                      <b>通过本机访问服务器</b>
                      <span>允许已关联的个人设备经本机连接已登记的服务器，使用本机网络流量。</span>
                    </Explain>
                  </span>
                }
              >
                <button
                  className="switch"
                  role="switch"
                  aria-label="允许本机作为中转"
                  aria-checked={!!info.transit}
                  disabled={busy}
                  onClick={() =>
                    void run(() => stations.change({ type: 'transit', enabled: !info.transit }))
                  }
                >
                  <i />
                </button>
              </SettingLine>
            </>
          )}
          {!self && (
            <SettingLine name="连接状态">
              <span
                className={d.online ? 'online' : ''}
                title={[d.path, d.latency != null ? d.latency + ' ms' : ''].filter(Boolean).join(' · ')}
              >
                {d.online ? (d.path ? d.path + ' · 在线' : '在线') : '离线'}
              </span>
            </SettingLine>
          )}
          {!self && !info.network?.installed && (
            <SettingLine
              name={
                <span className="check-name">
                  跨网直连
                  <Explain label="设备跨网直连">
                    <b>两台设备都开启后生效</b>
                    <span>启用「插件管理」中的「网络增强」后，会自动尝试多种直连方式。</span>
                  </Explain>
                </span>
              }
            >
              <button
                className="switch"
                role="switch"
                aria-label="跨网直连"
                aria-checked={!info.privateNetwork && !!d.directEnabled}
                disabled={busy || info.privateNetwork}
                onClick={() =>
                  void run(async () => {
                    await invoke('station_pair', {
                      action: d.directEnabled ? 'direct-off' : 'direct-on',
                      device: d.id,
                    })
                    await stations.refresh()
                  })
                }
              >
                <i />
              </button>
            </SettingLine>
          )}
        </div>
      </section>
      <section className="remote-group">
        <div className="server-heading">
          <h3>Agent 列表</h3>
          {self &&
            d.agents.length > 1 &&
            d.agents.some((a) => !a.problem && !a.path.includes('.app/')) && (
              <CheckUpdates updates={updates} />
            )}
          {self && (
            <button className="remote-action" onClick={add}>
              <Plus />
              添加 Agent
            </button>
          )}
        </div>
        <div className="remote-card">
          {self && updates.error && <InlineError className="update-error" message={updates.error} />}
          {self && !d.agents.length && <p className="quiet">尚未添加 Agent</p>}
          {!self && !d.agents.length && <p className="quiet">此设备未共享 Agent</p>}
          {d.agents.map((a) => (
            <div className="machine-agent" key={a.key || a.path}>
              <AgentEditor
                m={m}
                candidate={a}
                hint={
                  d.agents.some(
                    (other) =>
                      other !== a && other.kind === a.kind && other.accountLabel === a.accountLabel,
                  )
                    ? shortLocation(a.path)
                    : undefined
                }
                updates={self ? updates : undefined}
                device={self || d.online ? { id: d.id, key: a.key } : undefined}
                history={self ? () => m.servers.reloadNative(d.id, a.key) : undefined}
                remove={async () => {
                  await stations.change({ type: 'removeProgram', key: a.key })
                  forgetProgram(deviceChoice(d.id, a.key))
                  if (m.shared.resolve(m.programs(), m.saved.defaultAgent) === deviceChoice(d.id, a.key))
                    m.patch({ defaultAgent: undefined })
                  const slot = m.servers.list.find(
                    (s) => s.c.station?.device === d.id && s.c.station.program === a.key,
                  )
                  if (slot) await m.servers.disconnect(slot.id, true)
                }}
                readOnly={!self}
              />
            </div>
          ))}
        </div>
      </section>
      {!self && d.online && d.capabilities.length > 0 ? (
        <section className="remote-group">
          <h3>可用能力</h3>
          <div className="remote-card">
            {d.capabilities.map((k) => (
              <SettingLine
                name={
                  (
                    { terminal: '终端控制', browser: '浏览器控制', desktop: '电脑控制' } as Record<
                      string,
                      string
                    >
                  )[k] || k
                }
                key={k}
              >
                <Check />
                可用
              </SettingLine>
            ))}
          </div>
        </section>
      ) : null}
      {self && (
        <section className="remote-group">
          <h3>运行环境</h3>
          <div className="remote-card">
            <LocalRuntime m={m} device={d} />
            <button
              className="directory-row"
              onClick={() => pick(directorySession(d.id, '@device', d.id))}
            >
              默认工作目录<span title={displayPath(info.directory)}>{displayPath(info.directory)}</span>
              <ChevronRight />
            </button>
            {folders && (
              <FolderPicker
                m={m}
                device={d.id}
                initial={info.directory || '~'}
                session={folders}
                purpose="default"
                close={() => {
                  folders.close()
                  pick(undefined)
                }}
                choose={async (value) => {
                  await stations.change({ type: 'directory', value })
                  folders.close()
                  pick(undefined)
                }}
              />
            )}
          </div>
        </section>
      )}
      <Storage model={m} device={d.id} self={self} online={self || !!d.online} />
      {!self && <RemoveMachine m={m} d={d} />}
    </div>
  )
}

export function agentGroups(m: Model, project?: Project) {
  // Keep the underlying routes addressable for open chats and unsent drafts.
  // Only collapse them when presenting a new choice.
  const options = m.programs(project)
  const seen = new Set(
    options.flatMap((a) => (a.type === 'server' && a.instance ? ['ssh:' + a.instance] : [])),
  )
  const choices = options.filter((a) => {
    if (a.type !== 'device' || !a.program.key.startsWith('ssh:')) return true
    if (seen.has(a.program.key)) return false
    seen.add(a.program.key)
    return true
  })
  return [...new Set(choices.map((a) => a.group))].map((key) => {
    const list = choices.filter((a) => a.group === key)
    return {
      key,
      name: list[0].host,
      agents: list.map((a) => ({
        ...a,
        select: () => m.create(project?.id ?? null, 'center', m.active, a.key),
      })),
    }
  })
}
export function OtherDrafts({ m, project }: { m: Model; project?: Project }) {
  const extra = m.saved.pages.filter(
    (p) =>
      p.dirty &&
      (project
        ? p.projectId === project.id && p.separate
        : p.separate || (p.projectId && !m.profile.projects.some((t) => t.id === p.projectId))) &&
      !m.launches.includes(p.id),
  )
  if (!extra.length) return null
  return (
    <>
      <Menu.Label>继续草稿</Menu.Label>
      {extra.map((p, i) => (
        <Menu.Item key={p.id} onSelect={() => m.select(p.id)}>
          <span className="choice-caption">
            {p.projectName || '新对话'} · {p.label || '草稿'}
            {extra.length > 1 ? ' · 分屏 ' + (i + 1) : ''}
          </span>
        </Menu.Item>
      ))}
      <Menu.Separator />
    </>
  )
}
export function programItems(
  groups: ReturnType<typeof agentGroups>,
  selected?: string,
  choose?: (key: string) => void,
  favorite?: (key?: string) => void,
) {
  return groups.map(({ key, name, agents }, index) => (
    <Fragment key={key}>
      {index > 0 && <Menu.Separator />}
      <Menu.Group aria-label={name}>
        <Menu.Label title={name}>{name}</Menu.Label>
        {agents.map((a) => {
          const active = selected === a.key
          const label = active ? '取消默认' : '设为默认'
          return (
            <div className="program-option" key={a.key}>
              <Menu.Item title={a.path || a.name} onSelect={choose ? () => choose(a.key) : a.select}>
                <AgentIcon kind={a.kind} />
                <span className="choice-caption">{a.name}</span>
                {!favorite && active && <Check className="end" aria-label="已选择" />}
              </Menu.Item>
              {favorite && (
                <Menu.CheckboxItem
                  className="favorite-agent"
                  checked={active}
                  title={label}
                  aria-label={label + ' · ' + a.host + ' · ' + a.name}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(v) => favorite(v ? a.key : undefined)}
                >
                  <Star size={15} fill={active ? 'currentColor' : 'none'} />
                </Menu.CheckboxItem>
              )}
            </div>
          )
        })}
      </Menu.Group>
    </Fragment>
  ))
}
function NewChatChoices({ m }: { m: Model }) {
  const groups = agentGroups(m)
  const all = groups.flatMap((g) => g.agents)
  const selected = m.shared.resolve(all, m.saved.defaultAgent)
  const missing = !!selected && !all.some((a) => a.key === selected)
  const favorite = (key?: string) => m.patch({ defaultAgent: key })
  return (
    <>
      <OtherDrafts m={m} />
      {programItems(
        groups,
        all.length > 1 || missing ? selected : undefined,
        undefined,
        all.length > 1 || missing ? favorite : undefined,
      )}
      {missing && (
        <>
          {!!groups.length && <Menu.Separator />}
          <Menu.Item onSelect={() => favorite()} title="取消默认，恢复自动选择">
            <Star size={15} />
            取消离线默认项
          </Menu.Item>
        </>
      )}
      {!all.length && (
        <Menu.Item
          onSelect={() => {
            m.stations.inspect(null)
            m.servers.inspect(null)
            m.showView('remote')
          }}
        >
          <Plus />
          添加 Agent
        </Menu.Item>
      )}
    </>
  )
}
export function AgentMenu({ m }: { m: Model }) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger aria-label="选择 Agent 新建对话" className="icon choose-agent">
        <ChevronDown />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu agent-options" align="end" sideOffset={4} collisionPadding={8}>
          <NewChatChoices m={m} />
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}
