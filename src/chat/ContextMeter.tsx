import { Tooltip } from 'radix-ui'
import { useRef, useState } from 'react'
import { chatMenu } from './menuPosition'

export type Usage = { used?: number | null; size?: number | null }

function windowUsage({ used, size }: Usage) {
  if (
    used == null ||
    !Number.isSafeInteger(used) ||
    used < 0 ||
    !size ||
    !Number.isSafeInteger(size) ||
    size < 1
  )
    return
  const fraction = Math.min(1, used / size)
  const format = (n: number) => (n < 1000 ? String(n) : Math.round(n / 1000) + 'k')
  const percent = Math.round(100 * fraction)
  return {
    fraction,
    percent,
    label: percent + '% 已用（剩余 ' + (100 - percent) + '%）',
    tokens: '已用 ' + format(used) + ' 标记，共 ' + format(size),
  }
}

export function ContextMeter({ usage }: { usage?: Usage }) {
  const anchor = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  const info = usage && windowUsage(usage)
  if (!info) return null
  return (
    <Tooltip.Provider delayDuration={180} disableHoverableContent>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger asChild>
          <span
            ref={anchor}
            className="pt-meter"
            tabIndex={0}
            role="meter"
            aria-label="背景信息窗口"
            aria-valuenow={info.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={info.label + '，' + info.tokens}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden
            >
              <circle cx="7" cy="7" r="5" opacity=".18" />
              <circle
                cx="7"
                cy="7"
                r="5"
                pathLength="1"
                strokeDasharray={info.fraction + ' 1'}
                strokeLinecap={info.fraction ? 'round' : 'butt'}
                transform="rotate(-90 7 7)"
              />
            </svg>
          </span>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className="pt-meter-tip"
            side="top"
            sideOffset={0}
            {...chatMenu(anchor.current)}
            hideWhenDetached
          >
            <div>背景信息窗口：</div>
            <div>{info.label}</div>
            <div>{info.tokens}</div>
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  )
}
