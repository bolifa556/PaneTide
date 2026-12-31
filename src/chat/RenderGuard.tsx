import { InlineError } from '../Feedback'
import { Component, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Folds } from './viewState'

type Props = { label: string; text?: () => string; children: ReactNode }
export class RenderGuard extends Component<Props, { failed: boolean; plain: boolean }> {
  state = { failed: false, plain: false }
  static getDerivedStateFromError() {
    return { failed: true, plain: false }
  }
  render() {
    if (!this.state.failed) return this.props.children
    const value = this.props.text?.()
    return (
      <section className="pt-render-error">
        <InlineError message={this.props.label + '暂时无法显示'}>
          {value && (
            <button
              type="button"
              aria-expanded={this.state.plain}
              onClick={() => this.setState({ plain: !this.state.plain })}
            >
              {this.state.plain ? '收起文字' : '查看文字'}
            </button>
          )}
          <button type="button" onClick={() => this.setState({ failed: false, plain: false })}>
            重新显示
          </button>
        </InlineError>
        {this.state.plain && <pre>{value}</pre>}
      </section>
    )
  }
}

// One observer per visible scrollport. Only heavy, expanded work detail is
// replaceable; the heading, ordinary transcript and selection remain native.
type Watch = { io: IntersectionObserver; calls: Map<Element, (e: IntersectionObserverEntry) => void> }
const lists = new WeakMap<Element, Watch>()
function observe(el: HTMLElement, onChange: (e: IntersectionObserverEntry) => void) {
  const root = el.closest('.thread-log')
  if (!root) return
  let watch = lists.get(root)
  if (!watch) {
    const calls: Watch['calls'] = new Map()
    const io = new IntersectionObserver(
      (rows) => {
        for (const row of rows) calls.get(row.target)?.(row)
      },
      { root, rootMargin: '100% 0px' },
    )
    watch = { io, calls }
    lists.set(root, watch)
  }
  watch.calls.set(el, onChange)
  watch.io.observe(el)
  return () => {
    watch.calls.delete(el)
    watch.io.unobserve(el)
    if (!watch.calls.size) {
      watch.io.disconnect()
      lists.delete(root)
    }
  }
}
export function ActivityWindow({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [height, park] = useState(0)
  const search = !!useContext(Folds)?.hit
  useLayoutEffect(() => {
    const el = ref.current!
    if (search) {
      park(0)
      return
    }
    return observe(el, (entry) => {
      if (entry.isIntersecting) {
        park(0)
        return
      }
      const selection = getSelection()
      if (
        !entry.rootBounds?.height ||
        entry.boundingClientRect.height < 160 ||
        el.contains(document.activeElement) ||
        el.querySelector('audio,video') ||
        (selection && !selection.isCollapsed && selection.containsNode(el, true))
      )
        return
      park(entry.boundingClientRect.height)
    })
  }, [search])
  return (
    <div ref={ref} className="pt-activity-window" style={height && !search ? { height } : undefined}>
      {(!height || search) && children}
    </div>
  )
}
