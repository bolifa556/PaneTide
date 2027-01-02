import { LayoutMenu } from './LayoutMenu'
import { createContext, useState, type ReactNode } from 'react'
import { ArrowUpRight, Minimize2, PanelLeftOpen, X } from 'lucide-react'
import type { Model } from './useWorkspace'

// The chat owns its companion menu. Give the trigger a real slot in the
// toolbar so it never needs to guess the width of the side chat or title.
export const AgentSlot = createContext<HTMLSpanElement | null>(null)
export const CompanionSlot = createContext<HTMLSpanElement | null>(null)

export function PaneFrame({
  m,
  id,
  idx,
  count,
  bar,
  children,
  offline = false,
}: {
  m: Model
  id: string
  idx: number
  count: number
  bar: ReactNode
  children: ReactNode
  offline?: boolean
}) {
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null)
  const [agentSlot, setAgentSlot] = useState<HTMLSpanElement | null>(null)
  const retained = idx >= count
  const active = !retained && m.active === id
  const parked = !retained && !!m.zoom && m.zoom !== id
  const leading = idx === 0 || m.zoom === id
  const restore = m.restoring
  // Window controls in the first header must not select the first pane.
  const focus = ({ target }: { target: EventTarget }) => {
    if (
      target instanceof Element &&
      target.closest('.layout-trigger,.layout-popover,[aria-label="展开侧栏"]')
    )
      return
    m.setActive(id)
  }
  return (
    <section
      id={'pane-' + id}
      data-id={id}
      className={
        retained
          ? 'retained-terminal'
          : 'pane' + (active ? ' active' : '') + (offline ? ' offline-pane' : '')
      }
      hidden={retained}
      inert={parked || retained}
      aria-hidden={parked || retained || undefined}
      data-parked={parked || undefined}
      style={
        m.zoom === id || retained || count === 1
          ? { top: 0, left: 0, width: '100%', height: '100%' }
          : undefined
      }
      onPointerDown={focus}
      onFocus={focus}
    >
      {!retained && (
        <div className="pane-bar">
          {!m.saved.sidebar && leading && !m.home && !m.view && <LayoutMenu m={m} />}
          {!m.saved.sidebar && leading && (
            <button className="icon" aria-label="展开侧栏" onClick={m.toggleSide}>
              <PanelLeftOpen />
            </button>
          )}
          <span ref={setAgentSlot} className="agent-slot" />
          {bar}
          <div className="pane-actions">
            <span ref={setSlot} className="pane-companions" />
            {(count > 1 || restore) && (
              <button
                className="icon small"
                aria-label={restore ? '还原分屏' : '放大面板'}
                data-hint={restore ? '返回原布局' : '放大面板'}
                onClick={() => m.toggleZoom(id)}
              >
                {restore ? <Minimize2 /> : <ArrowUpRight />}
              </button>
            )}
            {count > 1 && (
              <button
                className="icon small close-pane"
                aria-label="移出面板"
                data-hint={'移出工作区  ' + m.keys.label('W')}
                disabled={m.launches.includes(id)}
                onClick={() => m.hide(id)}
              >
                <X />
              </button>
            )}
          </div>
        </div>
      )}
      <AgentSlot.Provider value={agentSlot}>
        <CompanionSlot.Provider value={slot}>{children}</CompanionSlot.Provider>
      </AgentSlot.Provider>
    </section>
  )
}
