import { useState } from 'react'
import { MessageCircle, ChevronRight, FolderClosed, LoaderCircle, Plus, Server } from 'lucide-react'
import { HoverCard } from 'radix-ui'
import type { Model } from './useWorkspace'
import { agentTitle, serverAddress } from './agents'
import { sharedHost, useServerInfo } from './serverInfo'
import type { Chat } from './types'
import { agentName } from './useServers'
import { slotOf } from './routes'
import './servers.css'

export function Location({ m, id, path, chat }: { m: Model; id: string; path: string; chat?: Chat }) {
  const slot = slotOf(id)
  const c = m.servers.get(slot)?.c
  const saved = m.servers.saved.find((v) => v.id === slot)
  const user = c?.registration?.user || saved?.user || (!c?.station ? c?.workspace : '')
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

export function ServerStatus({ m, id }: { m: Model; id: string }) {
  const s = m.servers
  const c = s.get(id)?.c
  const opening = s.loading.includes(id)
  const error = s.errors[id]
  const auth = error?.includes('需要验证')
  const shared = sharedHost(m, id)
  return opening ? (
    <span className="connecting">
      <LoaderCircle className="spin" />
      连接中
    </span>
  ) : c || shared ? (
    <span className="online">{c?.direct && !c.station ? '临时模式' : '已连接'}</span>
  ) : (
    <span className="offline" data-status={auth ? 'auth' : error ? 'failed' : ''}>
      {auth ? '等待验证' : error ? '连接失败' : '未连接'}
    </span>
  )
}

function ServerRow({ m, id }: { m: Model; id: string }) {
  const s = m.servers
  const { saved, system } = useServerInfo(m, id)
  const c = s.get(id)?.c
  const r = s.records.get(id)
  const address = r ? serverAddress(r) : saved?.address
  const user = r?.user || c?.workspace || saved?.user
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
        <small>
          {[
            system?.name,
            address && address !== s.name(id) && user ? user + '@' + address : user || 'SSH',
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </span>
      <ServerStatus m={m} id={id} />
      <ChevronRight />
    </button>
  )
}
export function Servers({ m }: { m: Model }) {
  const [busy, setBusy] = useState(false)
  const servers = [
    ...new Set([
      ...m.servers.saved.filter((x) => !x.station).map((x) => m.servers.locations.get(x.id) ?? x.id),
      ...m.servers.records.keys(),
    ]),
  ]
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
        {!servers.length && <p className="quiet">尚未添加服务器</p>}
        {servers.map((id) => (
          <ServerRow key={id} m={m} id={id} />
        ))}
      </div>
    </>
  )
}

export function PaneInfo({ m, chat, children }: { m: Model; chat: Chat; children: React.ReactElement }) {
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
