import { ArrowDown, ArrowUp, ListFilter, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Block } from './turnLog'
import './find.css'

const scopes = ['全部', '我发送的', 'Agent 回复', '工具', '命令与代码', '文件更改'] as const
type Scope = (typeof scopes)[number]
type Match = { id: string; turn: string }

// Only search the currently loaded transcript. One result per message or tool.
// Caching by immutable block avoids rescanning the whole log during streaming.
function matches(block: Block, query: string, scope: Scope) {
  const turn = block.items[0]?.turnId || block.items[0]?.id
  return block.items.flatMap((e) => {
    if (e.kind === 'turnEnd' || e.kind === 'imageGeneration') return []
    const question = e.kind === 'userMessage',
      answer = e.kind === 'agentMessage'
    if (
      (scope === '我发送的' && !question) ||
      (scope === 'Agent 回复' && !answer) ||
      (scope === '工具' && (question || answer || e.kind === 'reasoning')) ||
      (scope === '文件更改' && e.kind !== 'fileChange')
    )
      return []
    if (scope === '命令与代码' && e.kind !== 'commandExecution') {
      if (
        !answer ||
        !e.text?.match(/`{3}[\s\S]*?`{3}|~~~[\s\S]*?~~~/g)?.some((s) => s.toLowerCase().includes(query))
      )
        return []
    }
    return [e.text, e.output, e.title, ...(e.changes?.flatMap((c) => [c.path, c.diff]) ?? [])].some(
      (s) => s?.toLowerCase().includes(query),
    )
      ? [{ id: e.id, turn }]
      : []
  })
}

function highlight(el: HTMLElement, query: string) {
  if (!('highlights' in CSS) || typeof Highlight === 'undefined') return
  const tree = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const ranges = new Highlight()
  let node
  while ((node = tree.nextNode())) {
    const text = (node.textContent ?? '').toLowerCase()
    for (
      let i = text.indexOf(query);
      i !== -1 && ranges.size < 250;
      i = text.indexOf(query, i + query.length)
    ) {
      if (i + query.length > (node.textContent?.length ?? 0)) break
      const range = new Range()
      range.setStart(node, i)
      range.setEnd(node, i + query.length)
      ranges.add(range)
    }
  }
  CSS.highlights.set('pt-match', ranges)
  return ranges
}

export function useThreadFind(
  log: RefObject<HTMLDivElement | null>,
  entries: Block[],
  active: boolean,
  side: boolean,
  room: string,
) {
  const [open, show] = useState(false)
  const [text, set] = useState('')
  const [scope, filter] = useState<Scope>('全部')
  const [cursor, move] = useState(0)
  const field = useRef<HTMLInputElement>(null)
  const previous = useRef<HTMLElement | null>(null)
  const query = open && active ? text.trim().toLowerCase() : ''
  const cache = useMemo(() => new WeakMap<Block, Match[]>(), [query, scope])
  const items = useMemo(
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
  const index = items.length ? cursor % items.length : 0
  const hit = items[index]
  const step = (n: number) => items.length && move((index + n + items.length) % items.length)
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
    show(false)
    set('')
    filter('全部')
    move(0)
  }, [room])
  useLayoutEffect(() => {
    if (!hit || !log.current) return
    const root = log.current
    const target =
      root.querySelector<HTMLElement>('[data-message="' + CSS.escape(hit.id) + '"]') ??
      root.querySelector<HTMLElement>('[data-pt-turn="' + CSS.escape(hit.turn) + '"]')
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
      ranges = highlight(shown, query)
      const first = ranges?.values().next().value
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
      if (ranges && CSS.highlights.get('pt-match') === ranges) CSS.highlights.delete('pt-match')
    }
  }, [hit?.id, hit?.turn, query, log, scope])
  return {
    locate(target: { query: string; message: string; snippet: string }) {
      const key = target.query.toLowerCase()
      const rows = entries.flatMap((b) => matches(b, key, '全部'))
      let index = rows.findIndex((r) => r.id === target.message)
      if (index < 0) {
        const id = entries.flatMap((b) => b.items).find((e) => e.text?.includes(target.snippet))?.id
        index = rows.findIndex((r) => r.id === id)
      }
      if (index < 0) return false
      filter('全部')
      set(target.query)
      move(index)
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
          title={'查找范围 · ' + scope}
          data-selected={scope !== '全部' || undefined}
        >
          <ListFilter size={15} />
          {scope !== '全部' && <span>{scope}</span>}
          <select
            aria-label="查找范围"
            value={scope}
            onChange={(e) => {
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
          placeholder="查找已加载的消息"
          value={text}
          onChange={(e) => {
            set(e.target.value)
            move(0)
          }}
        />
        {query && (
          <small role="status">{items.length ? index + 1 + ' / ' + items.length : '无结果'}</small>
        )}
        <button
          aria-label="上一个结果"
          title="上一个结果"
          disabled={!items.length}
          onClick={() => step(-1)}
        >
          <ArrowUp size={15} />
        </button>
        <button
          aria-label="下一个结果"
          title="下一个结果"
          disabled={!items.length}
          onClick={() => step(1)}
        >
          <ArrowDown size={15} />
        </button>
        <button aria-label="关闭查找" title="关闭查找" onClick={close}>
          <X size={15} />
        </button>
      </div>
    ),
  }
}
