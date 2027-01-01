import { expect, test, vi } from 'vitest'
import {
  mergeMeters,
  quotaMeters,
  AgentInfo,
  quotas,
  quotaId,
  freshness,
  receiveQuota,
  refreshQuotas,
} from '../src/agentInfo'

test('login uses only the remaining TTL and protects newer observations while reconnecting', async () => {
  vi.useFakeTimers()
  const choice = 'server:seed:codex'
  const id = quotaId('seed', choice, '/bin/codex')
  const sample = (ageMs: number, remaining: number) => ({
    ageMs,
    email: 'test@example.com',
    meters: [{ period: 'week' as const, remaining }],
  })
  const query = vi.fn(async () => sample(0, 42))
  const run = () => refreshQuotas([{ choice, id, query }], () => true)
  try {
    quotas.prime(id, choice, sample(240000, 61))
    expect(quotas.due(id)).toBe(60010)
    await run()
    expect(query).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60001)
    await run()
    expect(query).toHaveBeenCalledOnce()
    quotas.prime(id, choice, sample(450000, 79))
    expect(quotas.peek(id)?.remaining).toBe(42)
    quotas.invalidate(choice)
    quotas.prime(id, choice, sample(3600000, 75))
    expect(quotas.observed(id)).toBe(Date.now() - 3600000)
    const pending = run()
    expect(quotas.peek(id)?.remaining).toBe(75)
    receiveQuota('seed', choice, [{ period: 'week', remaining: 39 }])
    await pending
    expect(quotas.peek(id)?.remaining).toBe(39)
    expect(query).toHaveBeenCalledTimes(2)
  } finally {
    quotas.invalidate(choice)
    vi.useRealTimers()
  }
})

test('an active account is not evicted by other online accounts; only inactive snapshots expire', async () => {
  vi.useFakeTimers()
  try {
    const snapshots = new AgentInfo<number>()
    for (let i = 0; i < 75; i++) await snapshots.read('agent' + i, 'id' + i, async () => i)
    expect(snapshots.peek('agent0')).toBe(0)
    expect(snapshots.peek('agent74')).toBe(74)
    vi.advanceTimersByTime(freshness * 2 + 500)
    await snapshots.read('new', 'new', async () => 76)
    expect(snapshots.peek('agent0')).toBeUndefined()
    expect(snapshots.peek('agent74')).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

test('live quota is reconciled with late identity, untouched intervals and only the active profile', async () => {
  const choice = 'server::A'
  const q = quotaId('work', choice, '/bin/codex')
  const other = quotaId('home', choice, '/bin/codex')
  try {
    await quotas.read(other, choice, async () => ({ remaining: 50 }))
    const pending = quotas.read(q, choice, async () => ({
      name: 'Alex',
      remaining: 80,
      meters: [
        { period: '5h', remaining: 74 },
        { period: 'week', remaining: 80 },
      ],
    }))
    receiveQuota('work', choice, [{ period: 'week', remaining: 45 }])
    expect(quotas.peek(q)?.remaining).toBe(45)
    await pending
    expect(quotas.peek(q)).toMatchObject({
      name: 'Alex',
      remaining: 45,
      meters: [
        { period: 'week', remaining: 45 },
        { period: '5h', remaining: 74 },
      ],
    })
    expect(quotas.peek(other)?.remaining).toBe(50)
    receiveQuota('work', choice, [
      { period: 'balance', remaining: 77 },
      { period: 'week', remaining: -6 },
    ])
    expect(quotas.peek(q)?.remaining).toBe(45)
    quotas.invalidate(choice)
    receiveQuota('work', choice, [{ period: 'week', remaining: 60 }])
    expect(quotas.peek(q)).toBeUndefined()
  } finally {
    quotas.invalidate(choice)
  }
})

test('a temporary failure keeps the observation timestamp without polling more frequently', async () => {
  vi.useFakeTimers()
  try {
    const data = new AgentInfo<number>()
    await data.read('a', 'i', async () => 16)
    const original = data.observed('a')
    vi.advanceTimersByTime(freshness + 1)
    const failed = vi.fn(async () => {
      throw Error('offline')
    })
    await expect(data.read('a', 'i', failed)).rejects.toThrow('offline')
    expect(data.stale('a')).toBe(true)
    expect(data.observed('a')).toBe(original)
    expect(await data.read('a', 'i', failed)).toBe(16)
    expect(failed).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(freshness + 1)
    await data.read('a', 'i', async () => 12)
    expect(data.stale('a')).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

test('independent live periods arriving during an account lookup both survive the reply', async () => {
  const choice = 'server::multiple'
  const id = quotaId('local', choice, '/bin/codex')
  try {
    const request = quotas.read(id, choice, async () => ({ name: 'Offline', remaining: 98 }))
    receiveQuota('local', choice, [{ period: 'week', remaining: 76 }])
    receiveQuota('local', choice, [{ period: '5h', remaining: 37 }])
    receiveQuota('local', choice, [{ period: 'week', remaining: 70 }])
    await request
    const data = quotas.peek(id)
    expect(data?.name).toBe('Offline')
    expect(data?.remaining).toBe(70)
    expect(data?.meters).toHaveLength(2)
    expect(data?.meters).toContainEqual(expect.objectContaining({ period: '5h', remaining: 37 }))
  } finally {
    quotas.invalidate(choice)
  }
})

test('many connected agents finish in small batches and a hidden rail starts no more queries', async () => {
  let active = 0,
    max = 0,
    total = 0
  const items = Array.from({ length: 48 }, (_, i) => ({
    id: 'background:' + i,
    choice: 'device:' + i,
    restoring: i === 1,
    query: async () => {
      total++
      max = Math.max(max, ++active)
      await Promise.resolve()
      active--
      if (i === 4) throw Error('offline')
      return { remaining: 85 }
    },
  }))
  try {
    await refreshQuotas(items, () => total < 3)
    expect(total).toBe(3)
    await refreshQuotas(items, () => true)
    expect(max).toBe(3)
    expect(total).toBe(47)
    expect(quotas.peek(items[47].id)).toEqual({ remaining: 85 })
    await refreshQuotas(items, () => true)
    expect(total).toBe(47)
  } finally {
    for (const item of items) quotas.invalidate(item.choice)
  }
})

test('same-pool meters use independent observations, including the remote cache age', async () => {
  vi.useFakeTimers()
  const source = 'server::pool-a'
  const id = quotaId('me', source, 'one')
  const other = quotaId('me', 'server::pool-b', 'two')
  try {
    await quotas.read(id, source, async () => ({
      poolId: 'p',
      meters: [
        { period: 'week', remaining: 90 },
        { period: '5h', remaining: 50 },
      ],
    }))
    vi.advanceTimersByTime(1000)
    receiveQuota('me', source, [{ period: 'week', remaining: 71 }])
    vi.advanceTimersByTime(1000)
    await quotas.read(other, 'server::pool-b', async () => ({
      poolId: 'p',
      ageMs: 1500,
      meters: [
        { period: 'week', remaining: 88 },
        { period: '5h', remaining: 42 },
      ],
    }))
    expect(quotas.due(other)).toBe(freshness - 1500 + 10)
    const merged = mergeMeters([quotaMeters(quotas.peek(id)!), quotaMeters(quotas.peek(other)!)])
    expect(merged.map((m) => m.remaining)).toEqual([71, 42])
    vi.advanceTimersByTime(freshness - 1500)
    await quotas.read(id, source, async () => ({
      poolId: 'p',
      ageMs: freshness - 10,
      meters: [{ period: 'week', remaining: 90 }],
    }))
    expect(quotas.peek(id)?.remaining).toBe(71)
  } finally {
    quotas.invalidate(source)
    quotas.invalidate('server::pool-b')
    vi.useRealTimers()
  }
})

test('expiration hides only the elapsed allowance and never treats credits as a limit', () => {
  const meters = [
    { period: '5h' as const, remaining: 0, resetsAt: 30 },
    { period: 'week' as const, remaining: 68, resetsAt: 100 },
  ]
  expect(quotaMeters({ meters }, 29999)).toHaveLength(2)
  expect(quotaMeters({ meters }, 30000)).toEqual([meters[1]])
  expect(quotaMeters({ meters }, 100000)).toEqual([])
})

test('an account-only response never advances the age of older meters or carries them to a new identity', async () => {
  vi.useFakeTimers()
  const choice = 'host:partial'
  const id = quotaId('local', choice, '/bin/tool')
  try {
    await quotas.read(id, choice, async () => ({
      poolId: 'private',
      email: 'qa@example.org',
      plan: 'Pro',
      ageMs: 60000,
      meters: [
        { period: '5h', remaining: 41 },
        { period: 'week', remaining: 78 },
      ],
    }))
    const t = quotas.observed(id)
    vi.advanceTimersByTime(freshness + 200)
    await quotas.read(id, choice, async () => ({ email: 'qa@example.org' }))
    expect(quotas.observed(id)).toBe(t)
    expect(quotaMeters(quotas.peek(id)!)).toHaveLength(2)
    vi.advanceTimersByTime(freshness + 200)
    await quotas.read(id, choice, async () => ({ poolId: 'other', email: 'qa@example.org' }))
    expect(quotaMeters(quotas.peek(id)!)).toHaveLength(0)
  } finally {
    quotas.invalidate(choice)
    vi.useRealTimers()
  }
})

test('only confirmed pools with matching windows share a refresh, with a fallback for failed sources', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(freshness * 100)
  const sources = ['first', 'second', 'separate', 'unknown'].map((key) => ({
    id: 'pool:' + key,
    choice: 'install:' + key,
    query: vi.fn(async () => ({
      email: 'pool@example.org',
      poolId: key === 'unknown' ? undefined : 'verified',
      name: key,
      meters: [
        {
          period: key === 'separate' ? ('5h' as const) : ('week' as const),
          remaining: vi.getMockedSystemTime()!.getTime() === freshness * 100 ? 75 : 55,
        },
      ],
    })),
  }))
  const run = () => refreshQuotas(sources, () => true)
  try {
    await run()
    expect(sources.map((s) => s.query.mock.calls.length)).toEqual([1, 1, 1, 1])
    vi.advanceTimersByTime(freshness + 500)
    await run()
    expect(sources.map((s) => s.query.mock.calls.length)).toEqual([1, 2, 2, 2])
    for (const s of sources) {
      expect(quotas.peek(s.id)?.name).toBe(s.id.slice(5))
      expect(quotas.peek(s.id)?.meters?.[0].remaining).toBe(55)
    }
    vi.advanceTimersByTime(freshness + 500)
    sources[0].query.mockRejectedValueOnce(Error('disconnected'))
    await run()
    expect(sources.map((s) => s.query.mock.calls.length)).toEqual([2, 3, 3, 3])
    expect(quotas.stale(sources[0].id)).toBe(true)
    expect(quotas.stale(sources[1].id)).toBe(false)
  } finally {
    sources.forEach((s) => quotas.invalidate(s.choice))
    vi.useRealTimers()
  }
})

test('a base weekly window and two model pools never overwrite one another, even on a cold account read', () => {
  const choice = 'device:claude:live'
  const id = quotaId('claude', choice)
  quotas.remember(id, choice, { email: 'fixture@example.com' })
  try {
    receiveQuota('claude', choice, [
      { period: 'week', remaining: 57 },
      { period: '5h', remaining: 89 },
      { group: 'Opus weekly', period: 'week', remaining: 18 },
      { group: 'Sonnet weekly', period: 'week', remaining: 69 },
    ])
    receiveQuota('claude', choice, [{ group: 'Opus weekly', period: 'week', remaining: 11 }])
    const q = quotas.peek(id)!
    expect(q.remaining).toBe(57)
    expect(q.meters).toHaveLength(4)
    expect(q.meters?.find((m) => m.group === 'Opus weekly')?.remaining).toBe(11)
    expect(q.meters?.find((m) => m.group === 'Sonnet weekly')?.remaining).toBe(69)
    expect(q.meters?.find((m) => m.period === 'week' && !m.group)?.remaining).toBe(57)
  } finally {
    quotas.invalidate(choice)
  }
})

test('a bare legacy balance does not invent a weekly window', () => {
  expect(quotaMeters({ remaining: 86 })).toEqual([])
})
