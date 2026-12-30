import { test, vi, expect } from 'vitest'
import { HealthWindow, monitor, noteTraffic } from '../src/connectionHealth'
test('inbound data defers idle probes only on its own SSH link, explicit wake always wins', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(1700000000000))
    const a = new HealthWindow(),
      b = new HealthWindow(),
      close = monitor('server')
    vi.advanceTimersByTime(24000)
    noteTraffic('server')
    vi.advanceTimersByTime(3000)
    expect(a.due('server', 'idle')).toBe(22000)
    expect(b.due('work', 'idle')).toBe(0)
    expect(a.due('server', 'focus')).toBe(9000)
    expect(a.due('server', 'forced')).toBe(0)
    a.observed(true)
    expect(a.due('server', 'idle')).toBe(50000)
    a.observed(true)
    expect(a.due('server', 'idle')).toBe(90000)
    vi.advanceTimersByTime(120000)
    noteTraffic('server')
    expect(a.due('server', 'idle')).toBe(0)
    a.observed(false)
    expect(a.due('server', 'idle')).toBe(25000)
    close()
  } finally {
    vi.useRealTimers()
  }
})
