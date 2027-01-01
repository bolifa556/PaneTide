import { InlineError } from './Feedback'
import {
  useContext,
  useMemo,
  useRef,
  useLayoutEffect,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { Popover } from 'radix-ui'
import { EffortSlider } from './EffortSlider'
import { tabInPopover } from './shortcuts'
import { smoothList } from './wheel'
import {
  Check,
  SlidersHorizontal,
  ChevronRight,
  Infinity as InfinityIcon,
  LoaderCircle,
  Zap,
  ChevronsRight,
} from 'lucide-react'
import { CatalogContext } from './catalog'
import {
  type CatalogModel,
  type Frame,
  modelKey,
  modelCommand,
  displayModel,
  effortLabels,
  type Speed,
  speedNames,
  speedId,
  availableSpeeds,
} from './nativeComposer'

type Common = {
  disabled: boolean
  active: boolean
  covered: boolean
  syncing: boolean
  refocus: () => void
}
type Props = Common & {
  id: string
  frame: Pick<Frame, 'model' | 'effort' | 'speed'>
  selectModel?: (m: CatalogModel, level: string, speed: Speed) => void
  cached?: boolean
  onOpen: () => void
  command: (value: string) => void | boolean
}

type Row = { value: string; label: string }
export type Options = { choices: Row[]; value?: string }
type PickerProps = Common & {
  models: Options
  perModel?: { model: string }[]
  effort?: Options
  speed?: Options & { standard: string }
  fallback?: string
  onOpen?: () => void
  failed?: boolean
  retry?: () => void
  native?: () => void
  change: (field: 'model' | 'effort' | 'speed', value: string) => void
  children?: ReactNode
}
const selected = (o?: Options) => o?.choices.find((c) => c.value === o.value)

export function ModelPicker({
  id,
  frame: actual,
  selectModel,
  cached,
  onOpen,
  command,
  ...common
}: Props) {
  // The terminal adapter observes the CLI footer instead of a structured receipt.
  const [pending, setPending] = useState<Props['frame']>()
  useEffect(() => {
    if (!pending) return
    const timeout = window.setTimeout(() => setPending(undefined), 4000)
    return () => clearTimeout(timeout)
  }, [pending])
  useEffect(() => {
    setPending(undefined)
  }, [id, actual.model, actual.speed, actual.effort])
  const frame = selectModel ? actual : (pending ?? actual)
  const store = useContext(CatalogContext)!
  const {
    models: catalog = [],
    revision,
    failed,
  } = useSyncExternalStore(store.subscribe, store.snapshot)
  const previous = useRef(new Map<string, string>())
  useEffect(() => {
    previous.current.clear()
  }, [store, id])
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!cached && (open || common.active) && !common.disabled) void store.warm(id, open)
  }, [store, common.active, id, open, common.disabled, revision, cached])
  const choices = useMemo(() => catalog.map((m) => ({ value: m.id, label: displayModel(m) })), [catalog])
  const current = useMemo(() => {
    const key = modelKey(frame.model)
    return catalog.find((m) => modelKey(m.id) === key || modelKey(m.name) === key)
  }, [catalog, frame.model])
  const effort = frame.effort === 'default' ? current?.defaultEffort || frame.effort : frame.effort
  const tiers = current ? availableSpeeds(current) : []
  const label = (v: string) => effortLabels[v] || v
  const set = (m: CatalogModel, level: string, speed: Speed) => {
    if (selectModel) selectModel(m, level || 'default', speed)
    else if (command(modelCommand(m, level, speed)) !== false)
      setPending({ model: m.id, effort: level, speed })
    if (level && level !== 'persistent') previous.current.set(m.id, level)
  }
  return (
    <ModelSurface
      {...common}
      onOpen={() => {
        onOpen()
        setOpen(true)
      }}
      onClose={() => setOpen(false)}
      fallback={frame.model}
      failed={failed}
      retry={selectModel && !cached ? () => void store.warm(id, true) : undefined}
      native={!selectModel ? () => command('/model') : undefined}
      models={{ value: current?.id, choices }}
      effort={
        current?.efforts.length
          ? { value: effort, choices: current.efforts.map((value) => ({ value, label: label(value) })) }
          : undefined
      }
      speed={
        tiers.length > 1
          ? {
              standard: 'standard',
              value: tiers.includes(frame.speed) ? frame.speed : 'standard',
              choices: tiers.map((value) => ({ value, label: speedNames[value] })),
            }
          : undefined
      }
      change={(field, value) => {
        if (field === 'model') {
          const m = catalog.find((c) => c.id === value)
          if (!m) return
          if (!selectModel && !m.efforts.length) {
            command('/model')
            return
          }
          if (current && effort && effort !== 'persistent') previous.current.set(current.id, effort)
          const saved = previous.current.get(m.id)
          const level =
            saved && m.efforts.includes(saved)
              ? saved
              : m.efforts.includes(effort)
                ? effort
                : m.defaultEffort || m.efforts[0] || ''
          set(m, level, speedId(m, frame.speed) ? frame.speed : 'standard')
        } else if (current) {
          if (effort && effort !== 'persistent') previous.current.set(current.id, effort)
          const level = field === 'effort' ? value : effort
          set(current, level, field === 'speed' ? (value as Speed) : frame.speed)
        }
      }}
    />
  )
}

// Position the final page once. Only animate its clipping frame. The popover
// can still flip or fit the available height, including in a short split.
function measurePage(page: HTMLDivElement | null) {
  if (!page) return
  const root = page.closest<HTMLElement>('.model-anchor')!
  const fit = () => root.style.setProperty('--picker-height', page.offsetHeight + 2 + 'px')
  fit()
  const observer = new ResizeObserver(fit)
  observer.observe(page)
  return () => observer.disconnect()
}

// One surface for Codex and ACP. Values and ordering always belong to the
// selected installation. The picker never invents provider IDs.
export function ModelSurface({
  models,
  perModel,
  effort,
  speed,
  active,
  covered,
  disabled,
  syncing,
  onOpen,
  onClose,
  refocus,
  change,
  fallback,
  failed,
  retry,
  native,
  children,
}: PickerProps & { onClose?: () => void }) {
  const [open, toggle] = useState(false)
  const [page, navigate] = useState<'model' | 'list' | 'speed'>('model')
  const [preview, setPreview] = useState<string>()
  const [error, setError] = useState('')
  const anchor = useRef<HTMLDivElement>(null)
  const keyboard = useRef(false),
    scroll = useRef(0)
  const model = selected(models)
  const levels = effort?.choices.filter((c) => c.value !== 'persistent') || []
  const persistent = effort?.choices.some((c) => c.value === 'persistent')
  const previousLevel = useRef<{ model?: string; value: string } | undefined>(undefined)
  const level = selected(effort)
  const chosen = levels.find((c) => c.value === preview) || level
  const speedChoice = selected(speed)
  const fast = speed && speed.choices.find((c) => c.value !== speed.standard)
  const accelerated = !!(speedChoice && speedChoice.value !== speed?.standard && fast)
  const adjustable = !!(levels.length > 1 || persistent || fast || children)
  const canList = models.choices.length > 1
  const view =
    error || (!models.choices.length && !children)
      ? 'status'
      : page === 'speed' && speed && speed.choices.length > 2
        ? 'speed'
        : !adjustable || (canList && (page === 'list' || !model))
          ? 'list'
          : 'model'
  const fixed = !!model && !canList && !adjustable
  const name = model?.label || fallback || '选择模型'
  const at = Math.max(
    0,
    levels.findIndex((c) => c.value === chosen?.value),
  )
  const speedTarget = accelerated ? speed?.standard : fast?.value
  const setOpen = (v: boolean) => {
    toggle(v)
    setPreview(undefined)
    setError('')
    if (v) {
      scroll.current = 0
      navigate('model')
      onOpen?.()
    } else onClose?.()
  }
  useLayoutEffect(() => {
    if (open && (disabled || covered || !active || fixed)) setOpen(false)
  }, [open, disabled, covered, active, fixed])
  useLayoutEffect(() => {
    if (!open) return
    const container = anchor.current
    const list = container?.querySelector<HTMLElement>('.model-options')
    if (list && view === 'list') list.scrollTop = scroll.current
    // Radix keeps a closing popover mounted through the exit animation.
    // Reopening during that animation skips onOpenAutoFocus.
    if (!keyboard.current && container && !container.contains(document.activeElement))
      container.focus({ preventScroll: true })
    if (keyboard.current) {
      const first = container?.querySelector<HTMLElement>(
        '[data-first]:enabled,.model-option:enabled,input:enabled',
      )
      first?.focus({ preventScroll: true })
    }
  }, [open, view])
  function apply(kind: 'model' | 'effort' | 'speed', value: string) {
    if (syncing) return
    try {
      if (kind === 'model' && value === models.value) {
        if (adjustable) navigate('model')
        else setOpen(false)
        return
      }
      if (kind === 'effort' && level && level.value !== 'persistent')
        previousLevel.current = { model: models.value, value: level.value }
      change(kind, value)
      setPreview(undefined)
      if (kind === 'model' && (perModel ? !perModel.some((m) => m.model === value) : !adjustable))
        setOpen(false)
      else navigate('model')
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const speedTitle =
    speed && speed.choices.length > 2
      ? '生成速度'
      : fast?.value === 'ultrafast'
        ? 'Ultrafast'
        : '快速模式'
  const trigger = (
    <>
      {accelerated &&
        (speedChoice?.value === 'ultrafast' ? (
          <ChevronsRight className="tier-on" aria-label="Ultrafast" />
        ) : (
          <Zap className="tier-on" aria-label="Fast" fill="currentColor" />
        ))}
      <SlidersHorizontal aria-hidden className="pt-model-icon" />
      <span>{name}</span>
      {!!level && <em data-persistent={level.value === 'persistent' || undefined}>{level.label}</em>}
    </>
  )
  const title = [name, level?.label].filter(Boolean).join(' ')
  if (fixed)
    return (
      <span className="model-trigger fixed-model" title={title}>
        {trigger}
      </span>
    )
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label="模型与思考强度"
          title={title}
          onPointerDown={() => {
            keyboard.current = false
          }}
          onKeyDown={(e) => {
            if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') return
            keyboard.current = true
          }}
          className="model-trigger"
          disabled={disabled}
        >
          {trigger}
        </button>
      </Popover.Trigger>
      {active && !covered && !disabled && (
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="end"
            sideOffset={7}
            collisionPadding={10}
            ref={anchor}
            className="model-anchor"
            onPointerDownCapture={() => {
              keyboard.current = false
            }}
            onKeyDown={(e) => {
              keyboard.current = true
              if (e.key === 'Tab') return tabInPopover(e)
              if (e.key === 'ArrowLeft' && adjustable && model && view !== 'model') {
                e.preventDefault()
                navigate('model')
                return
              }
              if (view === 'model' || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
              const rows = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>('.model-option'),
              )
              if (!rows.length) return
              e.preventDefault()
              const index = rows.indexOf(document.activeElement as HTMLButtonElement)
              const next =
                e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? rows.length - 1
                    : e.key === 'ArrowUp'
                      ? index < 0
                        ? rows.length - 1
                        : Math.max(0, index - 1)
                      : Math.min(rows.length - 1, index + 1)
              rows[next]?.focus()
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              const focus = document.activeElement
              if (
                !focus ||
                focus === document.body ||
                focus === e.target ||
                (e.target as HTMLElement)?.contains(focus)
              )
                refocus()
            }}
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              const panel = e.currentTarget as HTMLElement
              const first =
                keyboard.current &&
                panel.querySelector<HTMLElement>(
                  '[data-first]:enabled,.model-option:enabled,input:enabled',
                )
              ;(first || panel)?.focus({ preventScroll: true })
            }}
          >
            <div className={'model-flyout ' + view} aria-busy={syncing} inert={syncing}>
              <div key={view} ref={measurePage} className="picker-page">
                {view === 'status' ? (
                  !error && !failed ? (
                    <div className="catalog-loader">
                      <LoaderCircle className="spin" />
                      读取可用模型…
                    </div>
                  ) : (
                    <InlineError className="model-error" message={error || '无法获取模型列表'}>
                      {(native || retry) && (
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false)
                            ;(native || retry)?.()
                          }}
                        >
                          {native ? '打开原生菜单' : '重新读取'}
                        </button>
                      )}
                    </InlineError>
                  )
                ) : view === 'list' || view === 'speed' ? (
                  <div
                    className="model-options"
                    ref={smoothList}
                    onScroll={(e) => {
                      if (view === 'list') scroll.current = e.currentTarget.scrollTop
                    }}
                  >
                    <div className="model-heading">{view === 'list' ? '选择模型' : '生成速度'}</div>
                    {(view === 'list' ? models.choices : speed?.choices || []).map((c) => (
                      <button
                        className="model-option"
                        type="button"
                        key={c.value}
                        aria-pressed={c.value === (view === 'list' ? models.value : speed?.value)}
                        onClick={(e) => {
                          if (view === 'list') scroll.current = e.currentTarget.parentElement!.scrollTop
                          apply(view === 'list' ? 'model' : 'speed', c.value)
                        }}
                      >
                        <span>{c.label}</span>
                        {c.value === (view === 'list' ? models.value : speed?.value) && <Check />}
                      </button>
                    ))}
                    {native && view === 'list' && (
                      <button
                        type="button"
                        className="native-options"
                        onClick={() => {
                          setOpen(false)
                          native()
                        }}
                      >
                        在终端中选择
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="model-top">
                      {fast && speed && speedTarget && (
                        <button
                          type="button"
                          className="icon tier"
                          aria-label={speedTitle}
                          title={
                            speed.choices.length > 2
                              ? '生成速度 · ' + speedChoice?.label
                              : accelerated
                                ? '关闭快速模式'
                                : '开启快速模式'
                          }
                          data-speed={speed.choices.length === 2 ? speedTarget : undefined}
                          aria-pressed={accelerated}
                          onClick={() =>
                            speed.choices.length > 2 ? navigate('speed') : apply('speed', speedTarget)
                          }
                        >
                          <Zap fill={accelerated ? 'currentColor' : 'none'} />
                        </button>
                      )}
                      <button
                        className="model-name"
                        type="button"
                        aria-label={name}
                        data-first
                        disabled={!canList}
                        onClick={() => navigate('list')}
                      >
                        {chosen && (
                          <strong
                            aria-live="polite"
                            className="model-strength"
                            data-persistent={chosen.value === 'persistent' || undefined}
                          >
                            {chosen.label}
                          </strong>
                        )}
                        <span className="model-label">
                          <span>{name}</span>
                          {canList && <ChevronRight />}
                        </span>
                      </button>
                    </div>
                    {(levels.length > 1 || persistent) && (
                      <div className="effort-row">
                        {levels.length > 1 && (
                          <EffortSlider
                            key={models.value}
                            speed={
                              !accelerated
                                ? 'standard'
                                : speedChoice?.value.toLowerCase() === 'ultrafast'
                                  ? 'ultrafast'
                                  : 'fast'
                            }
                            steps={levels}
                            index={chosen?.value === 'persistent' ? levels.length - 1 : at}
                            current={level?.value}
                            preview={setPreview}
                            commit={(value) => apply('effort', value)}
                          />
                        )}
                        {persistent && (
                          <button
                            type="button"
                            className="persistent"
                            title="持续工作模式"
                            aria-label="持续工作模式"
                            aria-pressed={level?.value === 'persistent'}
                            onClick={() => {
                              const last = previousLevel.current
                              const value =
                                last &&
                                last.model === models.value &&
                                levels.some((c) => c.value === last.value)
                                  ? last.value
                                  : levels.find((c) => c.value === 'medium')?.value || levels[0]?.value
                              if (level?.value !== 'persistent') apply('effort', 'persistent')
                              else if (value) apply('effort', value)
                            }}
                          >
                            <InfinityIcon />
                          </button>
                        )}
                      </div>
                    )}
                    {children}
                  </>
                )}
              </div>
            </div>
          </Popover.Content>
        </Popover.Portal>
      )}
    </Popover.Root>
  )
}
