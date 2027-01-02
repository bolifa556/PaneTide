import { ArrowDown, ArrowUp, ListFilter, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { historySearch, historyKey, countMatches, type Match as StoredMatch } from './library'
import type { Chat } from '../types'
import { messageKey, type Block } from './turnLog'
import './find.css'

const scopes = ['全部', '我发送的', 'Agent 回复', '工具', '命令与代码', '文件更改'] as const
type Scope = (typeof scopes)[number]
type Match = { id: string; turn: string; count: number; snippet?: string }

// Caching by immutable block avoids rescanning the whole log during streaming.
function matches(block: Block, query: string, scope: Scope) {
  const turn = block.items[0]?.turnId || block.items[0]?.id
  return block.items.flatMap((e) => {
    if (
      e.kind === 'turnEnd' ||
      e.kind === 'imageGeneration' ||
      (e.kind === 'turnDiff' && !e.changes?.length)
    )
      return []
    const question = e.kind === 'userMessage',
      answer = e.kind === 'agentMessage'
    if (
      (scope === '我发送的' && !question) ||
      (scope === 'Agent 回复' && !answer) ||
      (scope === '工具' && (question || answer || e.kind === 'reasoning')) ||
      (scope === '文件更改' && e.kind !== 'fileChange' && e.kind !== 'turnDiff')
    )
      return []
    if (scope === '命令与代码' && e.kind !== 'commandExecution') {
      if (
        !answer ||
        !e.text?.match(/`{3}[\s\S]*?`{3}|~~~[\s\S]*?~~~/g)?.some((s) => s.toLowerCase().includes(query))
      )
        return []
    }
    if (question || answer) {
      const count = countMatches((e.text || '').toLowerCase(), query)
      return count ? [{ id: e.id, turn, count }] : []
    }
    const includes = (s?: string) => s?.toLowerCase().includes(query)
    return [e.text, e.output, e.title].some(includes) ||
      e.changes?.some((c) => includes(c.path) || includes(c.diff))
      ? [{ id: e.id, turn, count: 1 }]
      : []
  })
}

function highlight(el: HTMLElement, query: string, occurrence: number) {
  if (!('highlights' in CSS) || typeof Highlight === 'undefined') return
  const tree = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const ranges = new Highlight()
  let node,
    index = 0
  let selected: Range | undefined
  while ((node = tree.nextNode())) {
    const text = (node.textContent ?? '').toLowerCase()
    for (
      let i = text.indexOf(query);
      i !== -1 && (ranges.size < 250 || !selected);
      i = text.indexOf(query, i + query.length)
    ) {
      if (i + query.length > (node.textContent?.length ?? 0)) break
      const active = index++ === occurrence
      if (!active && ranges.size >= 250) continue
      const range = new Range()
      if (active) selected = range
      range.setStart(node, i)
      range.setEnd(node, i + query.length)
      ranges.add(range)
    }
  }
  CSS.highlights.set('pt-match', ranges)
  if (selected) CSS.highlights.set('pt-match-current', new Highlight(selected))
  else CSS.highlights.delete('pt-match-current')
  return { ranges, selected }
}

export function useThreadFind(
  log: RefObject<HTMLDivElement | null>,
  entries: Block[],
  active: boolean,
  side: boolean,
  room: string,
  chat: Chat,
  more: boolean,
  load: (id: string, snippet: string, query: string, occurrence: number, turn: string) => () => void,
  native?: (
    term: string,
    accept: (hits: { id: string; snippet: string; turn?: string }[]) => void,
  ) => () => void,
) {
  const [open, show] = useState(false)
  const [text, set] = useState('')
  const [scope, filter] = useState<Scope>('全部')
  const [{ cursor }, setCursor] = useState({ cursor: 0 })
  const move = (cursor: number) => setCursor({ cursor })
  const field = useRef<HTMLInputElement>(null)
  const previous = useRef<HTMLElement | null>(null)
  const query = open && active ? text.trim().toLowerCase() : ''
  const cache = useMemo(() => new WeakMap<Block, Match[]>(), [query, scope])
  const [stored, save] = useState<{ query: string; room: string; scope: Scope; hits: StoredMatch[] }>()
  useEffect(() => {
    if (!query || !more || !['全部', '我发送的', 'Agent 回复'].includes(scope)) return
    let cancelled = false,
      stop: (() => void) | undefined
    const t = window.setTimeout(async () => {
      const results = await historySearch([chat], query).catch(() => undefined)
      if (cancelled) return
      const hits = (results?.[historyKey(chat.id)] ?? []).filter((h) => (h.room || '') === room)
      save({ query, room, scope, hits })
      if (native && scope === '全部') {
        const known = new Set(hits.map(messageKey))
        const received = new Map<string, StoredMatch>()
        stop = native(query, (batch) => {
          if (cancelled) return
          for (const row of batch) {
            const key = messageKey(row)
            if (known.has(key)) continue
            received.set(key, {
              ...row,
              user: false,
              count: (received.get(key)?.count || 0) + 1,
              before: false,
              after: false,
            })
          }
          save({ query, room, scope, hits: [...hits, ...received.values()] })
        })
      }
    }, 180)
    return () => {
      cancelled = true
      clearTimeout(t)
      stop?.()
    }
  }, [query, chat.id, room, scope, more, !!native])
  const visible = useMemo(
    () =>
      query
        ? entries.flatMap((block) => {
            let found = cache.get(block)
            if (!found) {
              found = matches(block, query, scope)
              cache.set(block, found)
            }
            return found
          })
        : [],
    [query, entries, cache, scope],
  )
  const items = useMemo<Match[]>(() => {
    if (
      !more ||
      stored?.scope !== scope ||
      stored.query !== query ||
      stored.room !== room ||
      !['全部', '我发送的', 'Agent 回复'].includes(scope)
    )
      return visible
    const found = new Set(visible.map(messageKey))
    return [
      ...visible,
      ...stored.hits
        .filter(
          (h) => !found.has(messageKey(h)) && (scope === '全部' || (scope === '我发送的') === h.user),
        )
        .map((h) => ({ id: h.id, turn: h.turn || '', count: h.count ?? 1, snippet: h.snippet })),
    ]
  }, [visible, more, stored, query, room, scope])
  const total = items.reduce((n, h) => n + h.count, 0)
  // Keep an occurrence fixed as older pages are prepended, including when
  // the same message contains several matches. Don't chase the next result.
  const anchor = useRef<{ id: string; n: number } | undefined>(undefined)
  let index = total ? cursor % total : 0
  if (anchor.current) {
    let position = 0
    for (const item of items) {
      if (messageKey(item) === anchor.current.id) {
        index = position + Math.min(item.count - 1, anchor.current.n)
        break
      }
      position += item.count
    }
  }
  let occurrence = index
  const hit = items.find((h) => {
    if (occurrence < h.count) return true
    occurrence -= h.count
    return false
  })
  const step = (n: number) => {
    anchor.current = undefined
    if (total) move((index + n + total) % total)
  }
  useEffect(() => {
    if (!hit?.snippet) return
    anchor.current = { id: messageKey(hit), n: occurrence }
    return load(hit.id, hit.snippet, query, occurrence, hit.turn)
  }, [hit?.id, hit?.turn, hit?.snippet, query, scope, occurrence])
  const close = () => {
    show(false)
    previous.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!active) {
      show(false)
      return
    }
    const find = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.shiftKey ||
        !(e.metaKey || e.ctrlKey) ||
        e.key.toLowerCase() !== 'f' ||
        document.querySelector(
          '[role="dialog"]:not(.rail-peek),[role="alertdialog"],.menu[data-state=open]',
        )
      )
        return
      const el = log.current
      if (!el?.clientHeight || !el.clientWidth) return
      const companion = !!document.activeElement?.closest('.thread-companion')
      if (side !== companion && el.closest('.thread-view')?.getAttribute('data-full') !== 'true') {
        show(false)
        return
      }
      e.preventDefault()
      if (!open) previous.current = document.activeElement as HTMLElement | null
      else field.current?.select()
      show(true)
    }
    document.addEventListener('keydown', find, true)
    return () => document.removeEventListener('keydown', find, true)
  }, [open, active, side, log])
  useEffect(() => {
    anchor.current = undefined
    show(false)
    set('')
    filter('全部')
    move(0)
  }, [room])
  useLayoutEffect(() => {
    if (!hit || hit.snippet || !log.current) return
    const root = log.current
    const group =
      hit.turn && root.querySelector<HTMLElement>('[data-pt-turn="' + CSS.escape(hit.turn) + '"]')
    const target =
      (group || root).querySelector<HTMLElement>('[data-message="' + CSS.escape(hit.id) + '"]') || group
    if (!target) return
    const shown =
      (scope === '命令与代码'
        ? Array.from(target.querySelectorAll('pre')).find((el) =>
            el.textContent.toLowerCase().includes(query),
          )
        : undefined) ??
      target.querySelector<HTMLElement>('.pt-shell pre') ??
      target
    target.dataset.found = 'true'
    let ranges: Highlight | undefined
    const locate = () => {
      const result = highlight(shown, query, occurrence)
      ranges = result?.ranges
      const first = result?.selected ?? ranges?.values().next().value
      const match = first instanceof Range ? first : shown
      const code = first?.startContainer.parentElement?.closest('pre, .pt-find-text')
      if (code) {
        const outer = code.getBoundingClientRect()
        const part = match.getBoundingClientRect()
        code.scrollTop += part.top - outer.top - (code.clientHeight - part.height) / 2
        if (part.left < outer.left || part.right > outer.right)
          code.scrollLeft += part.left - outer.left - code.clientWidth / 3
      }
      const box = match.getBoundingClientRect()
      const boundary = root.getBoundingClientRect()
      root.scrollTop +=
        box.top - boundary.top - (root.clientHeight - Math.min(box.height, root.clientHeight / 2)) / 2
    }
    locate()
    const timer = window.setTimeout(locate, 235)
    return () => {
      clearTimeout(timer)
      delete target.dataset.found
      if (ranges && CSS.highlights.get('pt-match') === ranges) {
        CSS.highlights.delete('pt-match')
        CSS.highlights.delete('pt-match-current')
      }
    }
  }, [hit?.id, hit?.turn, hit?.snippet, occurrence, query, log, scope])
  return {
    locate(target: {
      query: string
      message: string
      turn?: string
      snippet: string
      occurrence?: number
      user?: boolean
    }) {
      const key = target.query.toLowerCase()
      const local = target.occurrence !== undefined
      if (local && key !== query) return true
      const rows = local ? visible : entries.flatMap((b) => matches(b, key, '全部'))
      let index = rows.findIndex(
        (r) => r.id === target.message && (!target.turn || r.turn === target.turn),
      )
      if (index < 0 && target.message.startsWith('remote-preview:')) {
        const candidates = entries
          .flatMap((b) => b.items)
          .filter(
            (e) =>
              e.text?.includes(target.snippet) &&
              (target.user ? e.kind === 'userMessage' : e.kind === 'agentMessage'),
          )
        const entry = candidates.at(-1)
        if (entry)
          index = rows.findIndex((r) => r.id === entry.id && (!entry.turnId || r.turn === entry.turnId))
      }
      if (index < 0) return false
      anchor.current = { id: messageKey(rows[index]), n: target.occurrence ?? 0 }
      if (!local) {
        filter('全部')
        set(target.query)
      }
      move(rows.slice(0, index).reduce((n, h) => n + h.count, 0) + (target.occurrence ?? 0))
      show(true)
      return true
    },
    hit: hit?.id,
    bar: open && active && (
      <div
        className="pt-find"
        data-escape=""
        role="search"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            close()
          }
          if (e.key === 'Enter' && e.target === field.current) {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          }
        }}
      >
        <label
          className="pt-find-scope"
          data-hint={'查找范围 · ' + scope}
          data-selected={scope !== '全部' || undefined}
        >
          <ListFilter size={15} />
          {scope !== '全部' && <span>{scope}</span>}
          <select
            aria-label="查找范围"
            value={scope}
            onChange={(e) => {
              anchor.current = undefined
              filter(e.target.value as Scope)
              move(0)
              field.current?.focus()
            }}
          >
            {scopes.map((label) => (
              <option key={label}>{label}</option>
            ))}
          </select>
        </label>
        <input
          ref={field}
          autoFocus
          aria-label="在对话中查找"
          placeholder="在对话中查找"
          value={text}
          onChange={(e) => {
            anchor.current = undefined
            set(e.target.value)
            move(0)
          }}
        />
        {query && <small role="status">{items.length ? index + 1 + ' / ' + total : '无结果'}</small>}
        <button
          aria-label="上一个结果"
          data-hint="上一个结果"
          disabled={!items.length}
          onClick={() => step(-1)}
        >
          <ArrowUp size={15} />
        </button>
        <button
          aria-label="下一个结果"
          data-hint="下一个结果"
          disabled={!items.length}
          onClick={() => step(1)}
        >
          <ArrowDown size={15} />
        </button>
        <button aria-label="关闭查找" data-hint="关闭查找" onClick={close}>
          <X size={15} />
        </button>
      </div>
    ),
  }
}
