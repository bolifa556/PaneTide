import { Failure, cleanFailure } from './InstallFeedback'
import { forgetProgram } from './newChat'
import { deviceChoice, serverChoice } from './agents'
import { registry } from './agents'
import { useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, Check, LoaderCircle, RefreshCw } from 'lucide-react'
import { onServer } from './routes'
import type { Candidate } from './types'
import { openWebLink } from './webLinks'

// A short-lived result for this device detail. Checking and applying are two
// distinct clicks. Rendering a device or changing the agent never sends a probe.
type Release = {
  source?: 'desktop' | 'managed' | 'external'
  current?: string
  latest?: string
  newer?: boolean
  updated?: boolean
  error?: string
}
type Report = Record<string, Release>
type Request = { key?: string; version?: string }
export function useAgentUpdates(slot: string, route: string, refresh: () => unknown) {
  const [result, set] = useState<{ route: string; rows: Report; error?: string }>()
  const [checked, checkedAll] = useState<string>()
  const [request, pending] = useState<Request>()
  const busy = useRef(false)
  const rows = result?.route === route ? result.rows : {}
  async function run(key?: string, version?: string) {
    if (busy.current) return
    busy.current = true
    pending({ key, version })
    try {
      const next = await onServer(slot)<Report>('agent_updates', {
        destination: { route },
        key,
        version,
      })
      if (!key) checkedAll(route)
      set({ route, rows: key ? { ...rows, ...next } : next })
      if (version && key && next[key]?.updated) {
        forgetProgram(slot === '@device' ? deviceChoice(route, key) : serverChoice(slot, key))
        try {
          await refresh()
        } catch {
          set({ route, rows: { ...rows, ...next }, error: '更新已完成，请重新打开设备详情刷新列表' })
        }
      }
    } catch (e) {
      if (key) set({ route, rows: { ...rows, [key]: { ...rows[key], error: cleanFailure(e) } } })
      else set({ route, rows, error: cleanFailure(e) })
    } finally {
      pending(undefined)
      busy.current = false
    }
  }
  return {
    run,
    request,
    rows,
    all: checked === route,
    error: result?.route === route ? result.error : undefined,
  }
}
export type Updates = ReturnType<typeof useAgentUpdates>
export function CheckUpdates({ updates: u }: { updates: Updates }) {
  const all = u.request && !u.request.key
  const rows = Object.values(u.rows)
  const done = u.all && !u.error && rows.some((r) => r.latest) && rows.every((r) => !r.error && !r.newer)
  const Icon = all ? LoaderCircle : done ? Check : RefreshCw
  return (
    <button
      className="remote-action"
      disabled={!!u.request}
      onClick={() => void u.run()}
      aria-label="检查更新"
    >
      <Icon className={all ? 'spin' : ''} />
      {all ? '正在检查' : done ? '已是最新' : '检查更新'}
    </button>
  )
}
export function UpdateLine({
  program,
  candidate,
  updates: u,
  children,
  disabled,
}: {
  program?: string
  candidate: Candidate
  updates?: Updates
  children?: ReactNode
  disabled?: boolean
}) {
  const [linkError, fail] = useState('')
  const r = program ? u?.rows[program] : undefined
  const desktop = r?.source === 'desktop' || candidate.path.includes('.app/')
  const working = u?.request && (u.request.key === program || !u.request.key)
  const managed = r?.source === 'managed'
  const url = candidate.kind !== 'custom' && registry[candidate.kind].official
  const status =
    r?.error ||
    (r?.updated
      ? '已更新至 v' + r.current
      : r?.newer
        ? managed
          ? '可更新至 v' + r.latest
          : 'v' + r.latest + ' · 通过原安装来源更新'
        : r?.latest
          ? '已是最新版本'
          : '')
  const canCheck = !!(u && program && !desktop)
  if (!canCheck && !children && !desktop && !working && !status && !linkError) return null
  return (
    <div className="update-line">
      {r?.error && !working ? (
        <Failure component={candidate.name} location={candidate.path} stage="update" error={r.error} />
      ) : (
        (desktop || working || status) && (
          <small role="status">
            {desktop
              ? '随桌面应用更新'
              : working
                ? u?.request?.version
                  ? '正在更新…'
                  : '正在检查…'
                : status}
          </small>
        )
      )}
      {(canCheck || children) && (
        <div className="update-options">
          {canCheck &&
            (r?.newer && managed && !r.error ? (
              <button
                className="remote-action update-apply"
                disabled={disabled || !!u.request}
                onClick={() => void u.run(program, r.latest)}
              >
                {working && <LoaderCircle className="spin" />} 更新
              </button>
            ) : r?.newer && url && !r.error ? (
              <button
                className="remote-action"
                onClick={() => void openWebLink(url).catch(() => fail('无法打开官方网站'))}
              >
                前往官网
                <ArrowUpRight />
              </button>
            ) : (
              <button
                className="remote-action"
                disabled={disabled || !!u.request}
                onClick={() => void u.run(program)}
              >
                <RefreshCw className={working ? 'spin' : ''} />
                {r?.error ? '重新检查' : '检查更新'}
              </button>
            ))}
          {children}
        </div>
      )}
      {linkError && (
        <small role="alert" className="danger">
          {linkError}
        </small>
      )}
    </div>
  )
}
