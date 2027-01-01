import { useSyncExternalStore, useEffect, useRef, useLayoutEffect, useReducer } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Popover } from 'radix-ui'
import { ChevronUp, Server, Monitor } from 'lucide-react'
import { onServer } from './routes'
import {
  programLocation,
  agentTitle,
  supports,
  serverPrograms,
  deviceChoice,
  serverChoice,
  type AgentKind,
} from './agents'
import {
  quotaMeters,
  mergeMeters,
  quotas,
  quotaId,
  nextQuotaPoll,
  refreshQuotas,
  type Meter,
  type QuotaSource,
  type Quota,
} from './agentInfo'
import { preferences } from './desktopStore'
import type { Model } from './useWorkspace'
import { usePeek } from './Peek'
import './quota.css'

type Source = QuotaSource & {
  device: string
  kind: AgentKind
  local: boolean
  route: string
}
const periods = { plan: '套餐额度', month: '每月额度', week: '每周额度', '5h': '5 小时额度' }
const priority = { plan: 0, month: 0, week: 1, '5h': 2 }
type Row = { item: Source; quota: Quota; meters: Meter[]; sources: Source[] }

function sources(m: Model) {
  const out: Source[] = []
  const activeServers = new Set<string>()
  for (const { id: slot, c } of m.servers.list) {
    if (c.station || c.direct) continue
    for (const p of serverPrograms(c)) {
      if (!p.instance || c.unavailable?.includes(p.instance) || !supports(p.kind, 'quota')) continue
      if (activeServers.has('ssh:' + p.instance)) continue
      activeServers.add('ssh:' + p.instance)
      const choice = serverChoice(slot, p.instance)
      if ((m.agentLogins[choice] ?? !p.signedOut) === false) continue
      out.push({
        id: quotaId(m.servers.quotaOwner, choice, p.path),
        choice,
        device: m.servers.name(slot),
        kind: p.kind,
        local: false,
        restoring: m.servers.loading.includes(slot),
        route: c.device.route,
        remember: (info) =>
          m.servers.rememberAccount(
            slot,
            c.device.route,
            p,
            [info.name, info.email].filter(Boolean).join(' · '),
          ),
        query: () => onServer(slot)('server_quota', { route: c.device.route, instance: p.instance }),
      })
    }
  }
  for (const d of m.stations.list) {
    if (!d.online) continue
    for (const p of d.agents) {
      if (p.problem || activeServers.has(p.key) || !supports(p.kind, 'quota')) continue
      const shared = p.key.startsWith('ssh:')
      if (shared) activeServers.add(p.key)
      const choice = deviceChoice(d.id, p.key)
      if (m.agentLogins[choice] === false) continue
      out.push({
        id: quotaId(m.servers.quotaOwner, choice, p.path),
        choice,
        device: programLocation(d.name, p),
        kind: p.kind,
        local: !shared,
        route: shared ? p.key : d.id,
        query: () => invoke('device_quota', { device: d.id, key: p.key }),
      })
    }
  }
  return out
}

function meterTime(value?: number) {
  if (!value) return null
  const diff = value * 1000 - Date.now()
  if (diff <= 0) return '等待更新'
  if (diff < 86400000) {
    const m = Math.ceil(diff / 60000)
    return (m >= 60 ? Math.floor(m / 60) + ' 小时 ' : '') + (m % 60 ? (m % 60) + ' 分钟' : '') + '后重置'
  }
  return (
    new Date(value * 1000).toLocaleString('zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }) + ' 重置'
  )
}
function Track({ m }: { m: Meter }) {
  return (
    <span className="quota-track" data-period={m.period}>
      <i style={{ width: m.remaining + '%' }} />
    </span>
  )
}
function Glyph({ kind }: { kind: AgentKind }) {
  return <img className="quota-icon" alt="" draggable={false} src={'/agents/' + kind + '-color.svg'} />
}
function poolMeters(row: Row) {
  // A successful query may report just one of several windows. Fall back
  // per period, never drop another installation's unexpired weekly sample.
  const samples = row.sources
    .map((s) => quotas.peek(s.id))
    .filter((q): q is Quota => !!q && q.poolId === row.quota.poolId)
  return mergeMeters(samples.map((q) => quotaMeters(q))).sort(
    (a, b) => priority[a.period] - priority[b.period],
  )
}
function Details({ row }: { row: Row }) {
  const { item } = row
  const quota = quotas.peek(item.id) ?? row.quota
  const meters = poolMeters(row)
  const groups = [...new Set(meters.map((m) => m.group))]
  const devices = new Map(row.sources.map((s) => [s.local + ':' + s.route, s]))
  const updated = Math.min(...meters.map((m) => m.observed ?? quotas.observed(item.id) ?? 0))
  const [, tick] = useReducer((n) => n + 1, 0)
  useEffect(() => {
    // Refresh the relative time only while the popover is visible.
    const next = [updated + 1800000, ...meters.map((m) => (m.resetsAt ? m.resetsAt * 1000 : 0))]
      .map((t) => t - Date.now())
      .filter((t) => t > 0)
    if (!next.length && !updated) return
    const timer = window.setTimeout(tick, Math.min(60000, ...next) + 1)
    return () => clearTimeout(timer)
  })
  const age = Math.floor((Date.now() - updated) / 60000)
  return (
    <>
      <div className="quota-devices">
        {Array.from(devices.values(), (s) => (
          <div key={s.choice} title={s.device}>
            {s.local ? <Monitor /> : <Server />}
            <span>{s.device}</span>
          </div>
        ))}
      </div>
      <div className="quota-title">
        <Glyph kind={item.kind} />
        <b>{agentTitle(item.kind)}</b>
        <small>{quota.plan}</small>
      </div>
      {(quota.name || quota.email) && (
        <div className="quota-email">{[quota.name, quota.email].filter(Boolean).join(' · ')}</div>
      )}
      {groups.map((group) => (
        <section key={group || '_'}>
          {group && meters.some((m) => m.group === group && m.period !== 'plan') && (
            <small>{group}</small>
          )}
          {meters
            .filter((m) => m.group === group)
            .map((m, i) => (
              <div className="quota-limit" key={i}>
                <span>{m.period === 'plan' && m.group ? m.group : periods[m.period]}</span>
                <b data-low={m.remaining < 10 || undefined}>{m.remaining}%</b>
                <Track m={m} />
                {m.period === 'plan' && (
                  <small>
                    剩余 {m.credits?.toLocaleString()} / {m.total?.toLocaleString()} Credits
                  </small>
                )}
                {m.resetsAt && <small>{meterTime(m.resetsAt)}</small>}
              </div>
            ))}
        </section>
      ))}
      {updated > 0 && age >= 30 && (
        <footer>
          {age < 60
            ? age + ' 分钟前更新'
            : new Date(updated).toLocaleString('zh-CN', {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              }) + ' 更新'}
        </footer>
      )}
    </>
  )
}
function Strip({ row }: { row: Row }) {
  const peek = usePeek()
  const anchor = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const node = anchor.current
    if (node?.hasAttribute('data-peek')) peek.refresh(node, () => <Details row={row} />)
  }, [peek, row])
  const current = row.meters.some((m) => !m.group)
    ? undefined
    : (quotaMeters(row.quota)[0]?.group ?? row.meters[0]?.group)
  const meters = row.meters
    .filter((m) => m.period === 'plan' || m.group === current)
    .sort((a, b) => priority[a.period] - priority[b.period])
  const label =
    agentTitle(row.item.kind) +
    ' ' +
    (row.quota.email || row.item.device) +
    ' ' +
    meters.map((m) => (m.group || periods[m.period]) + '剩余 ' + m.remaining + '%').join('，')
  const show = (target: HTMLElement, fast = false) =>
    peek.show(target, () => <Details row={row} />, 'quota-detail', fast)
  return (
    <button
      ref={anchor}
      className="quota-strip"
      aria-label={label}
      onPointerEnter={(e) => show(e.currentTarget)}
      onPointerLeave={peek.leave}
      onFocus={(e) => show(e.currentTarget, true)}
      onClick={(e) => show(e.currentTarget, true)}
      onBlur={peek.leave}
    >
      {meters.map((m, i) => (
        <Track key={i} m={m} />
      ))}
      <Glyph kind={row.item.kind} />
    </button>
  )
}
// A shared program keeps its position when the same SSH instance becomes
// reachable through another personal device or a direct connection.
function registration(choice: string) {
  const match = choice.match(/^(?:server:[^:]*:|device:[^:]+:ssh:)([^:]+)$/)
  return match ? 'ssh:' + match[1] : choice
}
function previous(key: string): string[] {
  try {
    const a = JSON.parse(preferences.getItem(key) || '[]')
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}
// Allocate about 15% of the actual sidebar to 24px meters with a 2px gap.
const quotaRows = (height: number) => Math.max(1, Math.floor((height * 0.15) / 26))
export function QuotaRail({ m }: { m: Model }) {
  const items = sources(m)
  const rail = useRef<HTMLDivElement>(null)
  const [capacity, resize] = useReducer(
    (_: number, height: number) => quotaRows(height),
    quotaRows(innerHeight),
  )
  const key = 'panetide.quota-order.' + (m.stations.snapshot?.username || m.profile.account)
  const used = items.map((a) => a.choice)
  const deps = JSON.stringify(items.map((a) => [a.id, a.route, a.restoring]))
  const inventory = JSON.stringify([
    m.servers.saved.map((s) => s.id),
    m.stations.snapshot?.local.id,
    m.stations.list.map((d) => [d.id, d.online]),
  ])
  const stored = useRef<{ key: string; list: string[] } | null>(null)
  if (!stored.current || stored.current.key !== key) stored.current = { key, list: previous(key) }
  const order = stored.current.list
  useSyncExternalStore(quotas.subscribe, quotas.snapshot)
  useLayoutEffect(() => {
    const active = new Map(used.map((choice) => [registration(choice), choice]))
    const next = new Map<string, string>()
    // Remove only registrations that are known to have been removed. An
    // offline server may still reconnect in its previous position.
    const valid = new Set(items.map((x) => x.choice))
    for (const { id, c } of m.servers.list)
      if (!c.station)
        for (const p of serverPrograms(c)) if (p.instance) valid.add(serverChoice(id, p.instance))
    for (const d of m.stations.list) for (const p of d.agents) valid.add(deviceChoice(d.id, p.key))
    for (const id of order) {
      const [kind, host] = id.split(':')
      const offline =
        kind === 'server'
          ? m.servers.saved.some((x) => x.id === host) && !m.servers.get(host)
          : m.stations.list.some((x) => x.id === host && !x.online)
      const key = registration(id)
      if (active.has(key) || valid.has(id) || offline || !m.stations.snapshot)
        next.set(key, active.get(key) ?? id)
    }
    for (const [key, id] of active) next.set(key, id)
    const ids = Array.from(next.values())
    if (ids.length !== order.length || ids.some((value, i) => order[i] !== value)) {
      stored.current = { key, list: ids }
      if (ids.length) preferences.setItem(key, JSON.stringify(ids))
      else preferences.removeItem(key)
    }
  }, [key, deps, inventory])
  useEffect(() => {
    if (m.windowHidden || !items.length) return
    let alive = true,
      timer = 0
    const visible = () => alive && !document.hidden
    let polling = false
    const refresh = async () => {
      clearTimeout(timer)
      if (polling || !visible()) return
      polling = true
      await refreshQuotas(items, visible)
      polling = false
      if (!visible()) return
      timer = window.setTimeout(refresh, nextQuotaPoll(items) + 100)
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      alive = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [deps, m.windowHidden])
  const rows = new Map<string, Row>()
  const rank = new Map(order.map((id, i) => [registration(id), i]))
  for (const item of items.sort(
    (a, b) =>
      (rank.get(registration(a.choice)) ?? order.length) -
      (rank.get(registration(b.choice)) ?? order.length),
  )) {
    const quota = quotas.peek(item.id)
    if (!quota) continue
    const meters = quotaMeters(quota).sort((a, b) => priority[a.period] - priority[b.period])
    if (!meters.length) continue
    const id = quota.poolId ? item.kind + '-' + quota.poolId : item.choice
    const prior = rows.get(id)
    if (prior) {
      // Different installations on one device may report complementary
      // windows. Deduplicate the displayed devices only, never the samples.
      prior.sources.push(item)
      if (
        (prior.item.restoring || quotas.stale(prior.item.id)) &&
        !item.restoring &&
        !quotas.stale(item.id)
      ) {
        Object.assign(prior, { item, quota, meters })
      }
      continue
    }
    rows.set(id, { item, quota, meters, sources: [item] })
  }
  const all = [...rows.values()]
  for (const row of all) if (row.sources.length > 1) row.meters = poolMeters(row)
  // Expire individual windows at the reset boundary even between polls.
  const [, expire] = useReducer((n) => n + 1, 0)
  const boundary = Math.min(
    ...all.flatMap((row) => row.meters.map((m) => (m.resetsAt ? m.resetsAt * 1000 : Infinity))),
  )
  useEffect(() => {
    const wait = boundary - Date.now()
    if (m.windowHidden || !Number.isFinite(wait)) return
    const timer = window.setTimeout(expire, Math.min(2147483647, Math.max(0, wait) + 1))
    return () => clearTimeout(timer)
  }, [boundary, m.windowHidden])
  useEffect(() => {
    const host = rail.current?.closest('.rail')
    if (!host) return
    const observer = new ResizeObserver(() => resize(host.clientHeight))
    observer.observe(host)
    return () => observer.disconnect()
  }, [!!all.length])
  if (!all.length) return null
  const show = (row: Row) => <Strip key={row.sources[0].choice} row={row} />
  return (
    <div ref={rail} className="quota-rail">
      {all.length > capacity && (
        <Popover.Root>
          <Popover.Trigger className="quota-more" aria-label="更多额度">
            <ChevronUp size={13} />另 {all.length - capacity} 个
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              side="top"
              sideOffset={4}
              className="menu quota-more-menu"
              collisionPadding={8}
            >
              {all.slice(capacity).reverse().map(show)}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
      {all.slice(0, capacity).reverse().map(show)}
    </div>
  )
}
