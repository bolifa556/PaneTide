import { serverProxy, readServer, type ServerProxy } from './serverInfo'
import type { Machine } from './useStations'
import { InlineError } from './Feedback'
import { Arrow, FoldPanel, Reveal } from './Disclosure'
import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Explain } from './RuntimeChecks'
import { onServer } from './routes'
import { LoaderCircle } from 'lucide-react'
import type { Model } from './useWorkspace'
import { SettingChoice, SettingLine } from './SettingLine'

type Link = {
  id: string
  name: string
  route: string
  peer?: Machine
  proxy?: ServerProxy
  tunnel?: boolean
}
type Timing = { total: number; ssh: number }
const ms = (value?: number) => (value == null ? '—' : value + ' ms')
function pathLabel(peer: Machine, hosts: Model['servers']['list']) {
  return peer.viaServer
    ? '经 ' +
        (hosts.find((h) => h.c.device.route === peer.viaServer)?.c.target.host || '服务器') +
        ' 中转'
    : [peer.transport, peer.path].filter(Boolean).join(' · ') || '设备连接'
}

function ConnectionLine({
  name,
  summary,
  latency,
  open,
  toggle,
}: {
  name: string
  summary: string
  latency?: number
  open?: boolean
  toggle?: () => void
}) {
  const body = (
    <>
      <span className="connection-name">
        {name}
        {toggle && <Arrow open={!!open} />}
      </span>
      <span className="connection-info">
        {summary} ·{' '}
        <span
          className={toggle ? 'server-time' : undefined}
          data-hint={toggle ? '通过当前连接测得的服务器响应时间，包含通道建立时间' : undefined}
        >
          {ms(latency)}
        </span>
      </span>
    </>
  )
  return toggle ? (
    <button type="button" className="connection-line fold-trigger" aria-expanded={open} onClick={toggle}>
      {body}
    </button>
  ) : (
    <div className="connection-line">{body}</div>
  )
}

function ServerPath({
  link,
  timing,
  hosts,
  local,
}: {
  link: Link
  timing?: Timing
  hosts: Model['servers']['list']
  local: string
}) {
  const { name, peer, tunnel } = link
  const [open, show] = useState(false)
  const protocol = tunnel ? 'SSH 隧道' : 'SSH'
  const summary = peer ? protocol + ' · 经 ' + peer.name + ' 中转' : tunnel ? protocol : 'SSH · 直连'
  return (
    <div className="server-path">
      <ConnectionLine
        name={name}
        summary={summary}
        latency={timing?.total}
        open={open}
        toggle={() => show(!open)}
      />
      <Reveal open={open}>
        <ol className="route-steps" aria-label="连接路径">
          <li>{local}</li>
          {peer && (
            <li>
              <small>
                {pathLabel(peer, hosts)}
                {peer.latency != null && <span>{ms(peer.latency)}</span>}
              </small>
              {peer.name}
            </li>
          )}
          <li>
            <small>
              {protocol}
              {!tunnel && timing && <span>{ms(timing.ssh)}</span>}
            </small>
            {name}
          </li>
        </ol>
      </Reveal>
    </div>
  )
}
export function NetworkSettings({ m }: { m: Model }) {
  const info = m.stations.snapshot?.network
  const [busy, work] = useState(false)
  const [error, fail] = useState('')
  const [editing, edit] = useState(false)
  const [relay, type] = useState(info?.relay || '')
  useEffect(() => {
    if (!editing) type(info?.relay || '')
  }, [info?.relay, editing])
  const restricted = m.stations.snapshot?.privateNetwork
  const [expanded, expand] = useState(false)
  const [revision, retest] = useState(0)
  const [responses, setResponses] = useState<number>()
  const [timings, record] = useState<Record<string, Timing>>({})
  const peers = m.stations.list.filter((d) => d.online && d.id !== m.stations.snapshot?.local.id)
  const hosts = m.servers.list.filter((s) => !s.c.station)
  const links: Link[] = hosts.map(({ id, c }) => ({
    id,
    name: m.servers.name(id),
    route: c.device.route,
    peer: peers.find((p) => p.id === c.viaDevice),
    tunnel: !!c.viaDevice,
  }))
  for (const id of m.servers.records.keys()) {
    const proxy = serverProxy(m, id)
    if (proxy)
      links.push({
        id,
        name: m.servers.name(id),
        route: JSON.stringify(proxy),
        proxy,
        peer: peers.find((p) => p.id === proxy.device),
      })
  }
  const signature = JSON.stringify(
    links.map((l) => [l.id, l.route, l.peer?.id, l.peer?.path, l.peer?.transport, l.peer?.viaServer]),
  )
  const [probing, setProbing] = useState(false)
  useEffect(() => {
    if (!expanded) return
    let cancelled = false
    setProbing(true)
    record({})
    const pending = links.slice()
    const probe = async () => {
      while (!cancelled && pending.length) {
        const { id, route, proxy } = pending.shift()!
        try {
          const start = performance.now()
          const ssh = proxy
            ? await readServer<number>(proxy, 'serverPing')
            : await onServer(id)<number>('server_ping')
          if (cancelled || !Number.isFinite(ssh) || ssh < 0) continue
          const total = proxy ? Math.max(ssh, Math.round(performance.now() - start)) : ssh
          record((old) => ({ ...old, [route]: { total, ssh } }))
        } catch {
          /* A failed measurement is not a disconnect. */
        }
      }
    }
    void Promise.all([probe(), probe()]).finally(() => {
      if (!cancelled) setProbing(false)
    })
    return () => {
      cancelled = true
    }
  }, [expanded, signature, revision])
  async function check() {
    work(true)
    fail('')
    try {
      retest((n) => n + 1)
      setResponses(await invoke<number>('network_check'))
      await m.stations.refresh()
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
    }
  }
  async function apply(mode: string) {
    if (busy) return
    work(true)
    fail('')
    try {
      if (mode === 'toggle') await m.stations.change({ type: 'network', private: !restricted })
      else {
        await invoke('network_relay', {
          url: mode === 'custom' ? relay.trim() : undefined,
          public: mode === 'public',
        })
        await m.stations.refresh()
      }
      edit(false)
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
    }
  }
  return (
    <section className="network-settings" aria-labelledby="network-title">
      <h3 id="network-title">网络</h3>
      <div className="remote-card">
        <SettingLine
          name={
            <span className="check-name">
              跨网直连
              <Explain label="跨网直连">
                <b>自动连接不同网络下的设备</b>
                <span>
                  优先使用局域网和已有 SSH 连接。开启后，两端还可通过公共服务发现地址并尝试直连。
                </span>
              </Explain>
            </span>
          }
        >
          <button
            className="switch"
            role="switch"
            aria-label="跨网直连"
            disabled={busy || !info}
            aria-checked={!!info && !restricted}
            onClick={() => void apply('toggle')}
          >
            <i />
          </button>
        </SettingLine>
        <SettingLine
          name={
            <span className="check-name">
              中继服务
              <Explain label="中继服务">
                <b>备用线路</b>
                <span>
                  直连失败时通过中继建立加密连接，两端都要开启。公共中继由 n0
                  提供，可看到网络地址、连接时间和流量大小。
                </span>
              </Explain>
            </span>
          }
        >
          <SettingChoice
            label="中继服务"
            disabled={restricted || !info || busy}
            value={editing || info?.relay ? 'custom' : info?.public ? 'public' : 'off'}
            options={{ off: '关闭', public: '免费公共中继', custom: '自定义中继' }}
            onChange={(mode) => {
              fail('')
              if (mode === 'custom') edit(true)
              else if (editing || info?.relay || !!info?.public !== (mode === 'public')) void apply(mode)
            }}
          />
        </SettingLine>
        {!restricted && info?.relay && !editing && (
          <SettingLine name="中继地址">
            <button
              type="button"
              className="text-action relay-edit"
              aria-label="编辑中继地址"
              disabled={busy}
              onClick={() => edit(true)}
            >
              {info.relay.replace(/^https:\/\//, '').replace(/\/$/, '')}
            </button>
          </SettingLine>
        )}
        {editing && !restricted && (
          <form
            className="scope-form"
            onSubmit={(e) => {
              e.preventDefault()
              void apply('custom')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.stopPropagation()
                edit(false)
                fail('')
              }
            }}
          >
            <input
              aria-label="中继地址"
              autoFocus
              autoCapitalize="none"
              spellCheck={false}
              autoComplete="off"
              value={relay}
              disabled={busy}
              placeholder="https://relay.example.org"
              onChange={(e) => {
                fail('')
                type(e.target.value)
              }}
            />
            <button
              className="secondary"
              type="button"
              disabled={busy}
              onClick={() => {
                edit(false)
                fail('')
              }}
            >
              取消
            </button>
            <button
              className="primary"
              disabled={busy || !relay.trim() || relay.trim() === (info?.relay || '')}
            >
              {busy ? <LoaderCircle className="spin" /> : '保存'}
            </button>
          </form>
        )}
        {(error || (!restricted && info?.error)) && <InlineError message={error || info?.error} />}
        <FoldPanel
          open={expanded}
          className="network-connections fold-plain"
          header={
            <button
              type="button"
              className="fold-trigger network-expand"
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              <span>当前连接</span>
              <span>{peers.length + links.length} 台</span>
              <Arrow open={expanded} />
            </button>
          }
        >
          <div className="network-paths">
            {links.map((l) => (
              <ServerPath
                key={l.route}
                link={l}
                timing={timings[l.route]}
                hosts={hosts}
                local={m.stations.snapshot?.local.name || '本机'}
              />
            ))}
            {peers.map((d) => (
              <ConnectionLine
                key={d.id}
                name={d.name}
                summary={pathLabel(d, hosts)}
                latency={d.latency}
              />
            ))}
            {!peers.length && !links.length && <small>暂无连接</small>}
            <SettingLine
              name={responses == null ? '连接检测' : '设备响应 ' + responses + ' / ' + peers.length}
            >
              <button disabled={busy || probing} className="text-action" onClick={() => void check()}>
                {(busy || probing) && <LoaderCircle className="spin" />}重新检测
              </button>
            </SettingLine>
          </div>
        </FoldPanel>
      </div>
    </section>
  )
}
