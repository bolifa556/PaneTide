import { useState } from 'react'
import { Check, Copy } from 'lucide-react'

export function CopyButton({
  value,
  label = '复制',
}: {
  value: string | (() => string)
  label?: string
}) {
  const [state, set] = useState('')
  return (
    <button
      type="button"
      aria-label={state || label}
      data-hint={state || label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(typeof value === 'string' ? value : value())
          set('已复制')
        } catch {
          set('复制失败')
        }
        setTimeout(() => set(''), 1600)
      }}
    >
      {state === '已复制' ? <Check size={14} /> : state || <Copy size={14} />}
    </button>
  )
}
