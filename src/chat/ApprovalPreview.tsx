import { useState, useLayoutEffect } from 'react'
import './approval.css'

// The two approval transports have different ownership and decision APIs.
// The command preview, disclosure and scroll container work the same way.
export function useApprovalPreview(text: string | undefined, active = true) {
  const [node, ref] = useState<HTMLPreElement | null>(null)
  const [expanded, expand] = useState(false)
  const [long, measure] = useState(false)
  useLayoutEffect(() => {
    if (!active || !node) return
    const update = () =>
      measure(node.scrollHeight > parseFloat(getComputedStyle(node).lineHeight) * 3 + 1)
    update()
    const resize = new ResizeObserver(update)
    resize.observe(node)
    return () => resize.disconnect()
  }, [active, node, text])
  useLayoutEffect(() => {
    if (!active || !node) return
    const body = node.closest('.approval-body,.approval-payload')
    if (body) body.scrollTop = 0
  }, [active, node, expanded])
  return {
    toggle:
      text && long ? (
        <button
          type="button"
          className="approval-toggle"
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      ) : null,
    preview: text ? (
      <div className="approval-preview">
        <pre ref={ref} dir="ltr" data-open={expanded}>
          {text}
        </pre>
      </div>
    ) : null,
  }
}
