// Ephemeral display data, scoped to one account, installation and runtime.
// No credential, periodic update check, persisted quota or transport id here.
export type Meter = {
  period: 'month' | 'week' | '5h' | 'plan'
  credits?: number
  total?: number
  remaining: number
  resetsAt?: number
  group?: string
  observed?: number
}
export type Quota = {
  ageMs?: number
  name?: string
  email?: string
  remaining?: number
  meters?: Meter[]
  poolId?: string
  plan?: string
}
export function quotaId(account: string, choice: string, path = '') {
  return JSON.stringify([account, choice]) + '\0' + path
}
export function quotaMeters(q: Quota, now = Date.now()) {
  const list = q.meters ?? []
  return list.filter(
    (m) =>
      (!m.resetsAt || m.resetsAt * 1000 > now) &&
      (['month', 'week', '5h'].includes(m.period) ||
        (m.period === 'plan' &&
          Number.isFinite(m.total) &&
          m.total! > 0 &&
          Number.isFinite(m.credits) &&
          m.credits! >= 0 &&
          m.credits! <= m.total!)) &&
      Number.isFinite(m.remaining) &&
      m.remaining >= 0 &&
      m.remaining <= 100,
  )
}
type Status = { active: boolean; programs: string[] }
export const freshness = 300000
type Patch<T> = (value: T | undefined) => T
type Entry<T> = {
  choice: string
  value?: T
  pending?: Promise<T | undefined>
  until: number
  stale?: boolean
  observed?: number
  overlay?: Map<string, Patch<T>>
}
export class AgentInfo<T> {
  constructor(
    private readonly merge?: (next: T, started: number, prev?: T, priorTime?: number) => T,
    private readonly age?: (value: T) => number,
    private readonly sampled?: (value: T) => number | undefined,
  ) {}
  private rows = new Map<string, Entry<T>>()
  private listeners = new Set<() => void>()
  private version = 0
  private sweptAt = 0
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  snapshot = () => this.version
  remember(id: string, choice: string, value: T) {
    const now = Date.now()
    this.rows.set(id, { choice, value, until: now + freshness, observed: now })
    this.changed()
  }
  // Seed the first online frame from the server without restarting its TTL.
  // A reconnect can race with a fresher live turn or an in-flight refresh.
  prime(id: string, choice: string, snapshot: T) {
    const now = Date.now()
    const age = this.age?.(snapshot) ?? 0
    const prior = this.rows.get(id)
    if (prior?.pending || (prior?.observed ?? 0) >= now - age) return
    const value = this.merge ? this.merge(snapshot, now, prior?.value, prior?.observed) : snapshot
    this.rows.set(id, {
      choice,
      value,
      observed: this.sampled?.(value) ?? now - age,
      until: now + Math.max(0, freshness - age),
      stale: age >= freshness,
    })
    this.changed()
  }
  private changed() {
    this.version++
    for (const notify of this.listeners) notify()
  }
  // A live meter can arrive while account/read is still running. Keep only
  // the last update for each period and reapply it to the identity and plan.
  update(idPrefix: string, changes: Map<string, Patch<T>>) {
    let modified = false
    for (const [id, entry] of this.rows) {
      if (!id.startsWith(idPrefix)) continue
      for (const [period, apply] of changes) {
        entry.value = apply(entry.value)
        if (entry.pending) (entry.overlay ??= new Map()).set(period, apply)
      }
      entry.observed = Date.now()
      entry.stale = false
      modified = true
    }
    if (modified) this.changed()
  }
  observed(id: string) {
    return this.rows.get(id)?.observed
  }
  stale(id: string) {
    return !!this.rows.get(id)?.stale
  }
  peek(id: string) {
    return this.rows.get(id)?.value
  }
  due(id: string) {
    const row = this.rows.get(id)
    return row?.until ? Math.max(10, row.until - Date.now() + 10) : freshness
  }
  fresh(id: string) {
    return (this.rows.get(id)?.until || 0) > Date.now()
  }
  invalidate(choice: string) {
    let modified = false
    for (const [key, e] of this.rows)
      if (e.choice === choice) {
        this.rows.delete(key)
        modified = true
      }
    if (modified) this.changed()
  }
  read(
    id: string,
    choice: string,
    request: () => Promise<T>,
    valid: (v: T) => boolean = () => true,
  ): Promise<T | undefined> {
    const row = this.rows.get(id)
    if (row?.pending) return row.pending
    if (row && this.fresh(id)) return Promise.resolve(row.value)
    // Expire only idle snapshots. Busy installations must never evict each other.
    const now = Date.now()
    if (now - this.sweptAt >= freshness) {
      for (const [k, r] of this.rows) {
        if (!r.pending && r.until + freshness < now) this.rows.delete(k)
      }
      this.sweptAt = now
    }
    const next: Entry<T> = {
      choice,
      value: row?.value,
      observed: row?.observed,
      stale: row?.stale,
      until: 0,
    }
    this.rows.set(id, next)
    next.pending = Promise.resolve()
      .then(request)
      .then((v) => {
        if (this.rows.get(id) !== next) return
        if (valid(v)) {
          next.value = this.merge ? this.merge(v, now, row?.value, row?.observed) : v
          if (next.overlay) for (const apply of next.overlay.values()) next.value = apply(next.value)
          next.observed =
            this.sampled?.(next.value) ?? Math.max(next.observed ?? 0, now - (this.age?.(v) ?? 0))
          next.stale = false
          // A new client joining a shared cache gets the remaining window,
          // not another full five minutes starting when it connected.
          next.until = Date.now() + Math.max(1000, freshness - (this.age?.(v) ?? 0))
          this.changed()
        }
        return next.value
      })
      .finally(() => {
        next.pending = undefined
        if (this.rows.get(id) === next && !next.until) {
          next.until = Date.now() + freshness
          if (next.value !== undefined && !next.overlay) {
            next.stale = true
            this.changed()
          }
        }
        next.overlay = undefined
      })
    return next.pending
  }
}
// Compare observation times on this client. Never compare clocks on different hosts.
export function mergeMeters(groups: Meter[][]) {
  const byWindow = new Map<string, Meter>()
  for (const meters of groups) {
    for (const meter of meters) {
      const key = meter.period + ':' + (meter.group ?? '')
      const old = byWindow.get(key)
      if (!old || (meter.observed ?? 0) >= (old.observed ?? 0)) byWindow.set(key, meter)
    }
  }
  return Array.from(byWindow.values())
}

const ageOf = (q: Quota) => Math.max(0, q.ageMs || 0)
function observedAt(q: Quota) {
  const times = quotaMeters(q).map((m) => m.observed || 0)
  return Math.max(0, ...times) || undefined
}
// A successful account lookup without a window can still be a failed
// allowance lookup. Preserve the prior windows only for the same identity.
export const quotas = new AgentInfo<Quota>(
  (value, started, previous, priorTime) => {
    if (!value.meters?.length) {
      if (
        value.remaining === undefined &&
        previous &&
        quotaMeters(previous).length &&
        (value.poolId
          ? value.poolId === previous.poolId
          : !!value.email &&
            value.email === previous.email &&
            (!value.plan || value.plan === previous.plan))
      ) {
        return {
          ...previous,
          ...value,
          meters: quotaMeters(previous).map((m) => ({ ...m, observed: m.observed ?? priorTime })),
        }
      }
      return value
    }
    const observed = started - ageOf(value)
    const current = value.meters.map((meter) => ({ ...meter, observed }))
    // A slower cache hit must not roll back a period just updated by a live turn.
    const prior =
      previous && previous.poolId === value.poolId && previous.email === value.email
        ? quotaMeters(previous).filter((m) => (m.observed ?? 0) > observed)
        : []
    const meters = mergeMeters([current, prior])
    return { ...value, meters, remaining: meters.find((m) => m.period === 'week')?.remaining }
  },
  ageOf,
  observedAt,
)
export const loginStatus = new AgentInfo<Status>()
export const syncStatus = new AgentInfo<{ enabled: boolean; count: number }>()
export function forgetAgentInfo(choice: string) {
  quotas.invalidate(choice)
  loginStatus.invalidate(choice)
  syncStatus.invalidate(choice)
}

export function receiveQuota(account: string, choice: string, payload: unknown, primaryOnly = false) {
  if (!Array.isArray(payload)) return
  const meters = quotaMeters({
    meters: payload.slice(0, 32).filter((x) => x && typeof x === 'object'),
  }).map(({ period, remaining, resetsAt, group }) => ({
    group: typeof group === 'string' ? group.slice(0, 72) : undefined,
    period,
    remaining,
    ...(Number.isSafeInteger(resetsAt) && resetsAt! > 0 ? { resetsAt } : {}),
  }))
  if (!meters.length) return
  // A plan and several model-specific pools can expose the same window.
  // Keep a separate overlay for each even during a slow account lookup.
  const observed = Date.now()
  const changes = new Map<string, Patch<Quota>>()
  for (const meter of meters.slice().reverse()) {
    const key = meter.group ? JSON.stringify([meter.group, meter.period]) : meter.period
    if (changes.has(key)) continue
    changes.set(key, (current = {}) => {
      const old = quotaMeters(current)
      const group =
        meter.group ||
        (primaryOnly && old.length && old.every((v) => v.group === old[0].group)
          ? old[0].group
          : undefined)
      return {
        ...current,
        remaining:
          meter.period === 'week' && (!group || primaryOnly) ? meter.remaining : current.remaining,
        meters: [
          { ...meter, group, observed },
          ...old.filter((x) => x.group !== group || x.period !== meter.period),
        ],
      }
    })
  }
  quotas.update(quotaId(account, choice, ''), changes)
}

export type QuotaSource = {
  remember?: (q: Quota) => void
  id: string
  choice: string
  restoring?: boolean
  query: () => Promise<Quota>
}
// A matching address alone never proves that two registrations share a
// subscription. Only an explicit provider pool with the same windows can
// share a poll. Different periods are merged for display, not for fetching.
function poolKey(q?: Quota) {
  if (!q?.poolId) return
  const windows = quotaMeters(q)
    .map((m) => [m.period, m.group || ''].join(':'))
    .sort()
  if (windows.length) return JSON.stringify([q.poolId, q.email, q.plan, windows])
}
function batches(items: QuotaSource[]) {
  const groups = new Map<string, QuotaSource[]>()
  for (const item of items) {
    if (item.restoring) continue
    const key = poolKey(quotas.peek(item.id)) ?? item.id
    const peers = groups.get(key)
    if (peers) peers.push(item)
    else groups.set(key, [item])
  }
  return Array.from(groups.values())
}
export function nextQuotaPoll(items: QuotaSource[]) {
  return Math.min(
    freshness,
    ...batches(items).map((group) => Math.max(...group.map((item) => quotas.due(item.id)))),
  )
}

// Take turns reading the source installation. A failed source falls through
// to its peers. Never replace a login label or credentials with another's.
async function refreshGroup(group: QuotaSource[], visible: () => boolean) {
  if (group.some((item) => quotas.fresh(item.id))) return
  const start = Math.floor(Date.now() / freshness) % group.length
  let shared: Quota | undefined
  for (let i = 0; i < group.length && visible(); i++) {
    const item = group[(i + start) % group.length]
    const old = quotas.peek(item.id)
    const key = poolKey(old)
    const fromPool = !!key && shared && key === poolKey(shared) ? shared : undefined
    try {
      const info = await quotas.read(
        item.id,
        item.choice,
        fromPool
          ? async () => ({
              ...old,
              ageMs: Math.max(0, Date.now() - (observedAt(fromPool) ?? Date.now())),
              remaining: fromPool.remaining,
              meters: fromPool.meters,
            })
          : item.query,
        (v) => !!v && Object.keys(v).length > 0,
      )
      if (!info || quotas.stale(item.id)) continue
      if (!fromPool && key && key === poolKey(info) && observedAt(info) !== (old && observedAt(old)))
        shared = info
      item.remember?.(info)
    } catch {
      // Keep the last valid windows until their own reset boundaries.
    }
  }
}
export async function refreshQuotas(items: QuotaSource[], visible: () => boolean) {
  let cursor = 0
  const groups = batches(items)
  async function pull() {
    while (visible() && cursor < groups.length) await refreshGroup(groups[cursor++], visible)
  }
  await Promise.all(Array.from({ length: Math.min(groups.length, 3) }, pull))
}
