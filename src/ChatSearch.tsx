import { Channel } from '@tauri-apps/api/core'
import { historySearch, historyKey, countMatches, type Match } from './chat/library'
import { useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react'
import { Search, ChevronRight, X, FolderClosed } from 'lucide-react'
import { RecentChats } from './Sidebar'
import { Location } from './Servers'
import { AgentIcon } from './AgentEditor'
import { ChatContext } from './ConversationMenu'
import { agentTitle } from './agents'
import { slotOf, raw as rawId, onServer } from './routes'
import { nativeStore, text } from './desktopStore'
import { usePeek } from './Peek'
import type { Model } from './useWorkspace'
import type { Chat, Project } from './types'
import { messageKey } from './chat/turnLog'
import './chatSearch.css'

type Hit = Match
// Only previews without a native turn may consume a matching snippet.
function combine(prior: Hit[] = [], extra: Hit[]) {
  const ids = new Set(prior.filter((h) => !h.room).map(messageKey))
  const old = new Map<string, number>()
  const key = (h: Hit) => JSON.stringify([h.user, h.snippet])
  for (const h of prior)
    if (!h.room && !h.id.startsWith('remote-preview:')) old.set(key(h), (old.get(key(h)) ?? 0) + 1)
  return [
    ...prior,
    ...extra.filter((h) => {
      const k = key(h)
      if (h.turn && !h.id.startsWith('remote-preview:')) return !ids.has(messageKey(h))
      const n = old.get(k) ?? 0
      if (n) old.set(k, n - 1)
      return !n && !ids.has(messageKey(h))
    }),
  ]
}
function Mark({ text, q }: { text: string; q: string }) {
  if (!q) return text
  const lower = text.toLowerCase(),
    out = []
  let start = 0,
    i = lower.indexOf(q)
  while (i !== -1 && out.length < 80) {
    out.push(text.slice(start, i), <mark key={i}>{text.slice(i, i + q.length)}</mark>)
    start = i + q.length
    i = lower.indexOf(q, start)
  }
  return (
    <>
      {out}
      {text.slice(start)}
    </>
  )
}
const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
function relativeDate(updated: number, today: Date) {
  const date = new Date(updated * (updated < 1e12 ? 1000 : 1))
  if (!Number.isFinite(date.valueOf())) return ''
  const day = (v: Date) => Date.UTC(v.getFullYear(), v.getMonth(), v.getDate())
  const days = (day(today) - day(date)) / 86400000
  if (!days) return date.getHours() + ':' + String(date.getMinutes()).padStart(2, '0')
  if (days === 1) return '昨天'
  if (days > 1 && days < 7) return weekday[date.getDay()]
  return (
    (date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + '/') +
    (date.getMonth() + 1) +
    '/' +
    date.getDate()
  )
}
export function ChatSearch({ m, project }: { m: Model; project?: Project }) {
  const state = m.searchState.current
  const scope = project?.id ?? ''
  if (state.scope !== scope)
    Object.assign(state, { query: '', device: '', scope, expanded: new Set(), tab: '全部', offset: 0 })
  const [raw, change] = useState(state.query),
    [tab, select] = useState(state.tab),
    [device, choose] = useState(state.device)
  const [hits, update] = useState(new Map<string, Hit[]>())
  const [busy, loading] = useState(false)
  const [partial, warn] = useState(false)
  const [nextRemote, setNextRemote] = useState<(() => void) | undefined>()
  const [expanded, toggle] = useState(state.expanded)
  const [limit, more] = useState(state.limit)
  const [depth, show] = useState<Record<string, number>>({})
  const root = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null),
    peek = usePeek()
  const query = raw.trim().toLowerCase(),
    archives = tab === '已归档'
  const model = useRef(m)
  model.current = m
  const devices = useMemo(() => {
    const options = new Map<string, { label: string; personal: boolean }>()
    const slots = new Map<string, string>()
    for (const s of m.servers.saved) {
      const d = m.servers.get(s.id)?.c.station?.device ?? s.binding?.device
      const server = m.servers.locations.get(s.id)
      const id = server !== undefined ? 'server:' + server : d ? '@' + d : 'server:' + s.id
      slots.set(s.id, id)
      options.set(id, {
        label:
          server !== undefined
            ? m.servers.name(s.id)
            : m.stations.list.find((p) => p.id === d)?.name || m.servers.name(s.id),
        personal: !!d && server === undefined,
      })
    }
    for (const [id] of m.servers.records)
      options.set('server:' + id, { label: m.servers.name(id), personal: false })
    return { options, slots }
  }, [m.servers.saved, m.servers.list, m.stations.list, m.servers.records])
  const names = useMemo(
    () => new Map(m.profile.projects.map((p) => [p.id, p.name])),
    [m.profile.projects],
  )
  const all = useMemo(
    () =>
      m.profile.chats
        .filter(
          (h) =>
            Boolean(h.archived) === archives &&
            m.servers.visible(h.id) &&
            (!project || h.projectId === scope) &&
            (!device || devices.slots.get(slotOf(h.runtimeId ?? h.id)) === device),
        )
        .sort((a, b) => b.updated - a.updated),
    [m.profile.chats, archives, scope, device, devices],
  )
  const signature = useMemo(() => JSON.stringify(all.map((h) => [h.id, h.updated, h.instance])), [all])
  const key = useMemo(
    () => JSON.stringify([signature, query, tab, device]),
    [signature, query, tab, device],
  )
  const current = useRef('')
  useEffect(() => {
    let cancelled = false
    let cancelRemote: (() => void) | undefined
    setNextRemote(undefined)
    warn(false)
    if (!query) {
      current.current = ''
      loading(false)
      update(new Map())
      return
    }
    loading(true)
    const timer = setTimeout(async () => {
      const next = new Map<string, Hit[]>()
      const local = await historySearch(all, query, true).catch(() => undefined)
      if (!local && !cancelled) warn(true)
      if (cancelled) return
      if (local)
        for (const h of all) {
          const matches = local[historyKey(h.id)]
          if (matches?.length) next.set(h.id, matches)
        }
      const keys = nativeStore()
        ? await text('r:keys')
            .then((v) => new Set<string>(JSON.parse(v)))
            .catch(() => undefined)
        : undefined
      for (let start = 0; start < all.length && !cancelled; start += 8) {
        await Promise.all(
          all.slice(start, start + 8).map(async (h) => {
            if (!h.structured) return
            if (local?.[historyKey(h.id)] && !model.current.liveChats.current.has(h.id)) return
            const log = await model.current.cachedLog(h, keys).catch(() => {
              if (!cancelled) warn(true)
              return undefined
            })
            if (!log || cancelled) return
            const found: Hit[] = []
            for (const e of log.values()) {
              if (!['userMessage', 'agentMessage'].includes(e.kind) || !e.text) continue
              const lower = e.text.toLowerCase()
              const i = lower.indexOf(query)
              if (i < 0) continue
              const a = Math.max(0, i - 13),
                b = i + query.length + 38
              found.push({
                id: e.id,
                turn: e.turnId,
                user: e.kind === 'userMessage',
                snippet: e.text.slice(a, b),
                count: countMatches(lower, query),
                before: a > 0,
                after: b < e.text.length,
              })
            }
            if (found.length) next.set(h.id, combine(next.get(h.id), found))
          }),
        )
        if (start % 64 === 0 && !cancelled) {
          current.current = key
          update(new Map(next))
          await new Promise((r) => setTimeout(r, 0))
        }
      }
      const queue: { slot: string; route: string; batch: Chat[]; offset: number }[] = []
      // Only send a query to a server the user explicitly chose.
      if (!cancelled && device.startsWith('server:') && query.length <= 128) {
        const slot = device.slice(7),
          conn = model.current.servers.get(slot)?.c
        if (conn && !conn.station && !conn.direct) {
          const buckets = new Map<string, Chat[]>()
          for (const h of all)
            if (h.structured && h.agent === 'codex' && h.thread) {
              const group = h.instance || ''
              if (!buckets.has(group)) buckets.set(group, [])
              buckets.get(group)!.push(h)
            }
          for (const rows of buckets.values())
            for (let i = 0; i < rows.length; i += 512) {
              if (cancelled) return
              const batch = rows.slice(i, i + 512)
              queue.push({ slot, route: conn.device.route, batch, offset: 0 })
            }
        } else if (!conn && !slot.startsWith('server:') && !slot.startsWith('legacy:')) warn(true)
      }
      const readNext = async () => {
        if (cancelled) return
        setNextRemote(undefined)
        let nextPage = false
        while (queue.length && !nextPage) {
          const task = queue.shift()!
          const { slot, route, batch, offset } = task
          const ticket = crypto.randomUUID()
          const progress = new Channel<Record<string, Hit[]>>()
          const preview = new Map(next)
          progress.onmessage = (rows) => {
            if (cancelled || !cancelRemote) return
            for (const h of batch) {
              const hits = rows[rawId(h.runtimeId ?? h.id)]
              if (Array.isArray(hits)) {
                const valid = hits.filter(
                  (v) =>
                    v?.id &&
                    v.turn &&
                    typeof v.snippet === 'string' &&
                    v.snippet.length < 512 &&
                    v.snippet.toLowerCase().includes(query),
                )
                if (valid.length) preview.set(h.id, combine(next.get(h.id), valid))
              }
            }
            current.current = key
            update(new Map(preview))
          }
          cancelRemote = () => {
            void onServer(slot)('search_dialogue', {
              query: '',
              chats: [],
              route,
              ticket,
              progress,
            }).catch(() => {})
          }
          const result = await onServer(slot)<
            Record<string, Hit[]> & { more?: number; partial?: boolean }
          >('search_dialogue', {
            query,
            chats: batch.map((h) => rawId(h.runtimeId ?? h.id)),
            progress,
            ticket,
            archived: archives,
            route,
            offset,
          }).catch(() => null)
          cancelRemote = undefined
          progress.onmessage = () => {}
          if (cancelled) return
          if (!result) {
            warn(true)
            continue
          }
          if (result.partial) warn(true)
          for (const h of batch) {
            const matches = result[rawId(h.runtimeId ?? h.id)]
            if (!Array.isArray(matches)) continue
            const valid = matches
              .filter(
                (v) =>
                  typeof v?.snippet === 'string' &&
                  v.snippet.length < 512 &&
                  v.snippet.toLowerCase().includes(query),
              )
              .map((v, i) => (v.turn && v.id ? v : { ...v, id: 'remote-preview:' + offset + ':' + i }))
            if (valid.length) {
              const prior = next.get(h.id) ?? []
              const localRows = prior.filter((v) => !v.id.startsWith('remote-preview:'))
              const remote = [...valid, ...prior.filter((v) => v.id.startsWith('remote-preview:'))]
              next.set(h.id, combine(localRows, remote))
            }
          }
          if (typeof result.more === 'number' && result.more > offset) {
            queue.unshift({ ...task, offset: result.more })
            nextPage = true
          }
        }
        if (cancelled) return
        current.current = key
        update(new Map(next))
        loading(false)
        if (queue.length)
          setNextRemote(() => () => {
            loading(true)
            void readNext()
          })
      }
      if (!cancelled) await readNext()
    }, 200)
    return () => {
      cancelled = true
      cancelRemote?.()
      clearTimeout(timer)
    }
  }, [key])
  useEffect(() => () => peek.hide(), [peek])
  const scroll = useRef(state.offset)
  useLayoutEffect(() => {
    if (root.current && scroll.current) {
      root.current.scrollTop = scroll.current
      if (!busy && (!query || current.current === key)) scroll.current = 0
    }
  }, [hits, busy, key])
  function reset() {
    state.offset = scroll.current = 0
    if (root.current) root.current.scrollTop = 0
    toggle((state.expanded = new Set()))
    more((state.limit = 60))
    show({})
  }
  function set(v: string) {
    reset()
    change((state.query = v))
  }
  async function visit(h: Chat, hit?: Hit) {
    if (archives && !(await m.save({ type: 'chat', chat: { ...h, archived: false } }))) return
    state.offset = root.current?.scrollTop || 0
    state.target = hit
      ? {
          chat: h.id,
          room: hit.room,
          turn: hit.turn,
          user: hit.user,
          message: hit.id,
          query: raw.trim(),
          snippet: hit.snippet,
        }
      : undefined
    peek.hide()
    m.select(h.id)
  }
  const projects =
    !project && tab === '全部' && query
      ? m.profile.projects.filter(
          (p) =>
            p.name.toLowerCase().includes(query) && (!device || all.some((h) => h.projectId === p.id)),
        )
      : []
  const groups = new Map<string, Chat[]>()
  for (const h of all) {
    const title = h.name.toLowerCase().includes(query),
      matches = current.current === key && hits.has(h.id)
    const label = !query ? (archives ? '已归档' : '最近对话') : title ? '对话' : matches ? '消息' : ''
    if (!label) continue
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label)!.push(h)
  }
  function renderList(rows: Chat[], render: (h: Chat) => React.ReactNode) {
    return query ? rows.map(render) : <RecentChats items={rows}>{render}</RecentChats>
  }
  const today = new Date()
  let left = limit
  return (
    <>
      <label className="field">
        <Search />
        <input
          ref={input}
          autoFocus
          value={raw}
          placeholder={project ? '搜索此项目的聊天' : '搜索对话、消息或项目'}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            const first = root.current?.querySelector<HTMLButtonElement>('.hit-title,.hit-project')
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              first?.focus()
            }
            if (e.key === 'Enter' && !archives) first?.click()
          }}
        />
        {raw && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              set('')
              input.current?.focus()
            }}
          >
            <X />
          </button>
        )}
      </label>
      <div className="search-tabs">
        {['全部', '已归档'].map((t) => (
          <button
            key={t}
            aria-pressed={tab === t}
            onClick={() => {
              reset()
              select((state.tab = t))
            }}
          >
            {t}
          </button>
        ))}
        <select
          aria-label="筛选设备"
          value={device}
          onChange={(e) => {
            reset()
            choose((state.device = e.target.value))
          }}
        >
          <option value="">全部设备</option>
          {[true, false].map((personal) => {
            const rows = [...devices.options].filter(([, v]) => v.personal === personal)
            return (
              rows.length > 0 && (
                <optgroup key={String(personal)} label={personal ? '个人设备' : '服务器'}>
                  {rows.map(([id, v]) => (
                    <option key={id} value={id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
              )
            )
          })}
        </select>
      </div>
      <div
        ref={root}
        className="search-body"
        onScroll={() => peek.hide()}
        onKeyDown={(e) => {
          if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
          const buttons = Array.from(root.current!.querySelectorAll('button'))
          const i = buttons.indexOf(e.target as HTMLButtonElement) + (e.key === 'ArrowUp' ? -1 : 1)
          e.preventDefault()
          if (i < 0) input.current?.focus()
          else buttons[i]?.focus()
        }}
      >
        {['最近对话', '已归档', '对话', '消息'].map((label) => {
          const group = groups.get(label)
          if (!group || left <= 0) return null
          const rows = query ? group.slice(0, left) : group
          left -= rows.length
          return (
            <div key={label}>
              <h4>{label}</h4>
              {renderList(rows, (h) => {
                const found = current.current === key ? hits.get(h.id) : undefined
                const open = expanded.has(h.id),
                  n = depth[h.id] ?? 4
                const agent = agentTitle(h.agent)
                const preview = label === '消息' ? found?.[0] : undefined
                const projectName = names.get(h.projectId ?? '')
                return (
                  <div key={h.id}>
                    <ChatContext chat={h} m={m}>
                      <div
                        className="hit-row"
                        data-preview={(!!preview && !open) || undefined}
                        onPointerLeave={peek.leave}
                      >
                        <AgentIcon kind={h.agent} />
                        <button
                          className="hit-title"
                          onPointerEnter={(e) =>
                            peek.show(
                              e.currentTarget,
                              () => (
                                <>
                                  <div>
                                    <AgentIcon kind={h.agent} />
                                    <strong>{h.name}</strong>
                                  </div>
                                  {found?.[0] && (
                                    <div className="search-excerpt">
                                      <span>
                                        <Mark text={found[0].snippet} q={query} />
                                      </span>
                                    </div>
                                  )}
                                  {projectName && (
                                    <div>
                                      <FolderClosed />
                                      <span>{projectName}</span>
                                    </div>
                                  )}
                                  <Location
                                    m={m}
                                    chat={h}
                                    id={h.runtimeId ?? h.id}
                                    path={h.workspace?.path || h.cwd}
                                  />
                                </>
                              ),
                              'project-info search-tip',
                            )
                          }
                          data-hint={archives ? '恢复并打开' : undefined}
                          onClick={() => visit(h, preview)}
                        >
                          <span>
                            <Mark text={h.name} q={query} />
                          </span>
                          {preview && !open && (
                            <small>
                              {preview.before ? '…' : ''}
                              <Mark text={preview.snippet} q={query} />
                              {preview.after ? '…' : ''}
                            </small>
                          )}
                        </button>
                        {found && (
                          <button
                            className="hit-expand"
                            aria-expanded={open}
                            onPointerEnter={peek.hide}
                            onClick={() => {
                              peek.hide()
                              const next = new Set(expanded)
                              if (open) next.delete(h.id)
                              else next.add(h.id)
                              toggle((state.expanded = next))
                            }}
                          >
                            {found.reduce((total, v) => total + (v.count || 1), 0)} 处匹配
                            <ChevronRight size={15} />
                          </button>
                        )}
                        <time>{relativeDate(h.updated, today)}</time>
                      </div>
                    </ChatContext>
                    {open && found && (
                      <div className="hit-lines">
                        {found.slice(0, n).map((v) => (
                          <button key={(v.room || '') + ':' + messageKey(v)} onClick={() => visit(h, v)}>
                            <small>
                              {v.room ? '侧聊 · ' : ''}
                              {v.user ? '我' : agent}
                              {v.count && v.count > 1 ? ' · ' + v.count + ' 处' : ''}
                            </small>
                            <span>
                              {v.before ? '…' : ''}
                              <Mark text={v.snippet} q={query} />
                              {v.after ? '…' : ''}
                            </span>
                          </button>
                        ))}
                        {found.length > n && (
                          <button onClick={() => show({ ...depth, [h.id]: n + 10 })}>查看更多</button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}
        {query &&
          all.length > limit &&
          [...groups.values()].reduce((n, g) => n + g.length, 0) > limit && (
            <button onClick={() => more((state.limit = limit + 60))}>显示更多对话</button>
          )}
        {!!projects.length && (
          <>
            <h4>项目</h4>
            {projects.map((p) => (
              <button
                className="hit-row hit-project"
                key={p.id}
                onClick={() => {
                  set('')
                  m.setPopup({ kind: 'search', project: p })
                }}
              >
                <FolderClosed size={17} />
                <span>
                  <Mark text={p.name} q={query} />
                </span>
                <ChevronRight size={15} />
              </button>
            ))}
          </>
        )}
        {nextRemote && !busy && <button onClick={nextRemote}>继续搜索服务器消息</button>}
        {!partial && !nextRemote && !groups.size && !projects.length && !busy && (
          <p className="quiet">没有匹配的对话</p>
        )}
      </div>
      {query && (busy || partial) && (
        <small className="search-note" role="status">
          {busy ? '正在查找消息…' : '部分记录暂时无法读取，已显示可用结果'}
        </small>
      )}
    </>
  )
}
