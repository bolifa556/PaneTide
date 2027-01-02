import { LockKeyhole, LockKeyholeOpen } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Square, Columns3, Minimize2, Redo2, Undo2 } from 'lucide-react'
import { Popover } from 'radix-ui'
import { balance } from './dividers'
import { tabInPopover } from './shortcuts'
import { presetKind, presets, presetTree, selectPanes } from './paneLayouts'
import type { Tree } from './layout'
import type { Model } from './useWorkspace'

const choices = presets.map((p) => ({ ...p, tree: presetTree(p.key, ['a', 'b', 'c', 'd']) }))

// Draw in a fixed view box. No pane snapshots, observers or background work.
function Diagram({ tree, compact = false }: { tree: Tree | null; compact?: boolean }) {
  const segments = useMemo(() => {
    const cuts: string[] = []
    function visit(n: Tree | null, x: number, y: number, w: number, h: number) {
      if (!n || n.kind === 'leaf' || w < 6 || h < 5) return
      const ratio = compact ? Math.min(0.72, Math.max(0.28, n.ratio)) : n.ratio
      if (n.axis === 'x') {
        const a = w * ratio
        cuts.push('M' + (x + a) + ' ' + y + 'v' + h)
        visit(n.a, x, y, a, h)
        visit(n.b, x + a, y, w - a, h)
      } else {
        const a = h * ratio
        cuts.push('M' + x + ' ' + (y + a) + 'h' + w)
        visit(n.a, x, y, w, a)
        visit(n.b, x, y + a, w, h - a)
      }
    }
    visit(tree, 2, 2, 28, 20)
    return cuts.join(' ')
  }, [tree, compact])
  return (
    <svg
      aria-hidden="true"
      className="layout-diagram"
      viewBox="0 0 32 24"
      fill="none"
      stroke="currentColor"
    >
      <rect x="2" y="2" width="28" height="20" rx={compact ? 3 : 2.5} />
      {segments && <path d={segments} />}
    </svg>
  )
}

function Action({
  children,
  action,
  close,
}: {
  children: ReactNode
  action?: () => void
  close: () => void
}) {
  return (
    <button
      className="layout-action"
      disabled={!action}
      onClick={() => {
        action?.()
        close()
      }}
    >
      {children}
    </button>
  )
}
export function LayoutMenu({ m }: { m: Model }) {
  const [open, toggle] = useState(false)
  const [hint, setHint] = useState('')
  const close = () => {
    toggle(false)
    setHint('')
  }
  const tree = m.visibleTree
  const current = presetKind(tree)
  const selected = choices.find((item) => item.key === current)
  const enabled = !m.view && !m.busy
  const even = enabled && tree?.kind === 'split' ? () => m.relayout(balance(tree)) : undefined
  return (
    <Popover.Root open={open} onOpenChange={(value) => (value ? toggle(true) : close())}>
      <Popover.Trigger
        className="icon layout-trigger"
        aria-label="工作区布局"
        data-hint="工作区布局"
        disabled={!enabled}
      >
        {m.restoring ? <Minimize2 /> : <Diagram tree={tree} compact />}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="menu layout-popover"
          aria-label="工作区布局"
          align={m.saved.sidebar ? 'end' : 'start'}
          sideOffset={7}
          collisionPadding={8}
          onKeyDown={tabInPopover}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            ;(e.currentTarget as HTMLElement).focus({ preventScroll: true })
          }}
        >
          {m.restoring && (
            <>
              <Action close={close} action={() => m.toggleZoom(m.active)}>
                <Minimize2 />
                返回原布局<kbd>Esc</kbd>
              </Action>
              <div role="separator" />
            </>
          )}
          <div className="layout-heading">
            <span>工作区布局</span>
            <span>{hint || selected?.label || '自由分屏'}</span>
          </div>
          <div
            className="layout-grid"
            onPointerLeave={() => setHint('')}
            onBlur={() => setHint('')}
            onKeyDown={(e) => {
              const step = (
                { ArrowDown: 3, ArrowUp: -3, ArrowLeft: -1, ArrowRight: 1 } as Record<string, number>
              )[e.key]
              if (!step) return
              const cells = Array.from(e.currentTarget.querySelectorAll('button'))
              const i = cells.indexOf(e.target as HTMLButtonElement)
              e.preventDefault()
              for (let j = i + step; j >= 0 && j < cells.length; j += step)
                if (!cells[j].disabled) {
                  cells[j].focus()
                  break
                }
            }}
          >
            {choices.map((item) => {
              const available = enabled && !!selectPanes(tree, m.active, m.locked, item.count)
              const label = available ? item.label : '请先解锁其他面板'
              return (
                <button
                  key={item.key}
                  disabled={!available}
                  aria-label={item.label}
                  aria-pressed={current === item.key}
                  data-hint={label}
                  onFocus={() => setHint(label)}
                  onPointerEnter={() => setHint(label)}
                  onClick={() => {
                    m.applyPreset(item)
                    close()
                  }}
                >
                  <Diagram tree={item.tree} />
                </button>
              )
            })}
          </div>
          <div role="separator" />
          {tree?.kind === 'split' && (
            <Action close={close} action={() => m.toggleLock(m.active)}>
              {m.locked.includes(m.active) ? <LockKeyholeOpen /> : <LockKeyhole />}
              {m.locked.includes(m.active) ? '解锁面板' : '锁定面板'}
            </Action>
          )}
          <Action close={close} action={even}>
            <Columns3 />
            均匀分布
          </Action>
          <Action
            close={close}
            action={
              even && selectPanes(tree, m.active, m.locked, 1)
                ? () => m.applyPreset(presets[0])
                : undefined
            }
          >
            <Square />
            仅保留当前面板
          </Action>
          <div role="separator" />
          <Action close={close} action={m.undoLayout}>
            <Undo2 />
            撤销布局
          </Action>
          <Action close={close} action={m.redoLayout}>
            <Redo2 />
            重做布局
          </Action>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
