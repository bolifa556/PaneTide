import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpLeft, Quote, X } from 'lucide-react'
import { CopyButton } from './CopyButton'

type Log = RefObject<HTMLDivElement | null>
export function SelectionTools({ log, quote }: { log: Log; quote: (text: string, id: string) => void }) {
  const [selected, set] = useState<{ text: string; id: string; x: number; y: number }>()
  useEffect(() => {
    const el = log.current
    if (!el) return
    function inspect() {
      const s = window.getSelection()
      if (!s?.rangeCount || s.isCollapsed) return set(undefined)
      const range = s.getRangeAt(0)
      const root = range.startContainer.parentElement?.closest<HTMLElement>('[data-message]')
      if (range.startContainer.parentElement?.closest('.pt-path')) return set(undefined)
      if (!root || !el?.contains(root) || !root.contains(range.endContainer)) return set(undefined)
      const text = s.toString().trim()
      if (!text) return set(undefined)
      const rect = range.getBoundingClientRect()
      set({
        text,
        id: root.dataset.message!,
        x: Math.max(54, Math.min(window.innerWidth - 54, rect.x + rect.width / 2)),
        y: rect.top < 48 ? rect.bottom + 6 : rect.top - 41,
      })
    }
    const close = () => set(undefined)
    el.addEventListener('mouseup', inspect)
    el.addEventListener('keyup', inspect)
    el.addEventListener('scroll', close)
    return () => {
      el.removeEventListener('mouseup', inspect)
      el.removeEventListener('keyup', inspect)
      el.removeEventListener('scroll', close)
    }
  }, [log])
  useEffect(() => {
    if (!selected) return
    const close = () => set(undefined)
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    const check = () => {
      if (window.getSelection()?.toString().trim() !== selected.text) close()
    }
    document.addEventListener('selectionchange', check)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('selectionchange', check)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', key)
    }
  }, [selected])
  if (!selected) return null
  return createPortal(
    <div
      className="pt-selection pt-message-actions menu"
      style={{ top: selected.y, left: selected.x }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <CopyButton value={selected.text} label="复制选中内容" />
      <button
        aria-label="引用选中内容"
        title="引用选中内容"
        onClick={() => {
          quote(selected.text, selected.id)
          window.getSelection()?.removeAllRanges()
          set(undefined)
        }}
      >
        <Quote size={14} />
      </button>
    </div>,
    document.body,
  )
}
export function Quoted({
  text,
  source,
  log,
  clear,
}: {
  text: string
  source: string
  log: Log
  clear: () => void
}) {
  const [expanded, show] = useState(false)
  const [missing, set] = useState(false)
  function jump() {
    const el = log.current?.querySelector<HTMLElement>('[data-message="' + CSS.escape(source) + '"]')
    if (!el) {
      set(true)
      return
    }
    el.scrollIntoView({
      block: 'center',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }
  return (
    <div className="pt-quote">
      <button className="pt-quote-body" aria-expanded={expanded} onClick={() => show(!expanded)}>
        {text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/\x60([^\x60\n]+)\x60/g, '$1')}
      </button>
      <button
        className="icon"
        aria-label="跳转到原消息"
        title={missing ? '请先加载更早的消息' : '跳转到原消息'}
        onClick={jump}
      >
        <ArrowUpLeft size={15} />
      </button>
      <button className="icon" aria-label="移除引用" onClick={clear}>
        <X size={14} />
      </button>
    </div>
  )
}
