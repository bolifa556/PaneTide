import { useState } from 'react'
import {
  MessageCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  Layers,
  LoaderCircle,
  Plus,
  Settings2,
  Server,
} from 'lucide-react'
import { DropdownMenu as Menu, HoverCard } from 'radix-ui'
import type { Model } from './useWorkspace'
import { agentTitle } from './agents'
import type { Chat } from './types'
import { agentName } from './useServers'
import { slotOf } from './routes'
import './servers.css'

export function Location({ m, id, path, chat }: { m: Model; id: string; path: string; chat?: Chat }) {
  const slot = slotOf(id)
  const c = m.servers.get(slot)?.c
  const saved = m.servers.saved.find((v) => v.id === slot)
  const user = c?.workspace || saved?.user
  const agent = chat ? agentTitle(chat.agent) : c ? agentName(c) : ''
  const ws = chat?.workspace
  const source = ws ? m.workspaceName(ws) : ''
  return (
    <>
      <div className="rule origin">
        <Server style={{ opacity: c ? 1 : 0.54 }} />
        <span>{m.servers.name(slot)}</span>
        <small>{[user, agent].filter(Boolean).join(' · ')}</small>
      </div>
      {path && (
        <div className="origin-path">
          <FolderClosed />
          <span>
            {source ? source + ' · ' : ''}
            {path}
          </span>
        </div>
      )}
    </>
  )
}

export function ServerPicker({
  m,
  value,
  choose,
  all = false,
}: {
  m: Model
  value: string
  choose: (id: string) => void
  all?: boolean
}) {
  const s = m.servers
  const rows = all ? s.saved : s.saved.filter((x) => s.get(x.id) && !x.direct)
  if (rows.length < 2 && (all || s.saved.length < 2)) return null
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        type="button"
        className="server-picker"
        aria-label={all ? '筛选服务器' : '选择项目服务器'}
      >
        {value === '*' ? <Layers /> : <Server />}
        <span>{value === '*' ? '全部服务器' : s.name(value)}</span>
        <ChevronDown />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu server-options" align="start" sideOffset={5}>
          {all && (
            <>
              <Menu.Item onSelect={() => choose('*')}>
                <Layers />
                全部服务器{value === '*' && <Check />}
              </Menu.Item>
              <Menu.Separator />
            </>
          )}
          {rows.map(({ id }) => {
            const c = s.get(id)?.c
            return (
              <Menu.Item
                key={id}
                onSelect={() => {
                  choose(id)
                }}
              >
                <Server />
                <span>
                  {s.name(id)}
                  <small>
                    {c
                      ? c.station
                        ? agentName(c)
                        : c.workspace + '@' + (c.target.host || c.target.alias) + ' · ' + agentName(c)
                      : '已断开'}
                  </small>
                </span>
                {id === value && <Check />}
              </Menu.Item>
            )
          })}
          {all && (
            <>
              <Menu.Separator />
              <Menu.Item
                onSelect={() => {
                  s.inspect(null)
                  if (m.view !== 'remote') m.showView('remote')
                }}
              >
                <Settings2 />
                管理服务器
              </Menu.Item>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}

export function ServerStatus({ m, id }: { m: Model; id: string }) {
  const s = m.servers
  const c = s.get(id)?.c
  const opening = s.loading.includes(id)
  const error = s.errors[id]
  const auth = error?.includes('需要验证')
  return opening ? (
    <span className="connecting">
      <LoaderCircle className="spin" />
      连接中
    </span>
  ) : c ? (
    <span className="online">{c.direct ? '临时模式' : '已连接'}</span>
  ) : (
    <span className="offline" data-status={auth ? 'auth' : error ? 'failed' : ''}>
      {auth ? '等待验证' : error ? '连接失败' : '未连接'}
    </span>
  )
}

export function ServerRow({ m, id }: { m: Model; id: string }) {
  const s = m.servers
  const saved = s.saved.find((x) => x.id === id)
  const c = s.get(id)?.c
  return (
    <button
      className="station-row server-row server-name"
      aria-label={s.name(id)}
      onClick={() => {
        s.inspect(id)
      }}
    >
      <Server />
      <span>
        <b>{s.name(id)}</b>
        <small>{c?.workspace || saved?.user || 'SSH'}</small>
      </span>
      <ServerStatus m={m} id={id} />
      <ChevronRight />
    </button>
  )
}
export function Servers({ m }: { m: Model }) {
  const [busy, setBusy] = useState(false)
  const servers = m.servers.saved.filter((x) => !x.station)
  return (
    <>
      <div className="server-heading">
        <h3>服务器</h3>
        <button
          className={servers.length ? 'remote-action' : 'remote-action welcome-add'}
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await m.addServer()
            } catch (e) {
              m.setToast(String(e))
            } finally {
              setBusy(false)
            }
          }}
        >
          {busy ? <LoaderCircle className="spin" /> : <Plus />}添加服务器
        </button>
      </div>
      <div className="server-list machines">
        {!servers.length && (
          <p className="quiet">尚未配置服务器。连接后可在同一看板并排使用多个 Agent。</p>
        )}
        {servers.map((x) => (
          <ServerRow key={x.id} m={m} id={x.id} />
        ))}
      </div>
    </>
  )
}

export function PaneInfo({
  m,
  chat,
  children,
}: {
  m: Model
  chat: import('./types').Chat
  children: React.ReactElement
}) {
  if (m.servers.list.length === 1 && !chat.workspace) return children
  return (
    <HoverCard.Root openDelay={540} closeDelay={100}>
      <HoverCard.Trigger asChild>{children}</HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          side="bottom"
          align="start"
          sideOffset={6}
          className="project-info"
          collisionPadding={10}
        >
          <div>
            <MessageCircle />
            <strong>{chat.name}</strong>
          </div>
          <Location
            m={m}
            id={chat.id}
            path={
              chat.workspace ? m.workspaceName(chat.workspace) + ' · ' + chat.workspace.path : chat.cwd
            }
          />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  )
}
