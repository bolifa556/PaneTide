import { chatMenu } from './chat/menuPosition'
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
import { DropdownMenu, Popover } from 'radix-ui'
import { EffortSlider } from './EffortSlider'
import { tabInPopover } from './shortcuts'
import { smoothList } from './wheel'
import { Check, SlidersHorizontal, ChevronRight, LoaderCircle, Zap, ChevronsRight } from 'lucide-react'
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

type Row = { value: string; label: string; adjustable?: boolean }
type Options = { choices: Row[]; value?: string }
type PickerProps = Common & {
  models?: Options
  perModel?: { model: string }[]
  effort?: Options
  speed?: Options & { standard: string }
  fallback?: string
  onOpen?: () => void
  failed?: boolean
  retry?: () => void
  native?: () => void
  change: (field: 'model' | 'effort' | 'speed', value: string, rememberedEffort?: string) => void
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
  useEffect(() => {
    if (!cached && common.active && !common.disabled) void store.warm(id)
  }, [store, common.active, id, common.disabled, revision, cached])
  const choices = useMemo(
    () =>
      catalog.map((m) => ({
        value: m.id,
        label: displayModel(m),
        adjustable:
          m.efforts.length > 1 || m.efforts.includes('persistent') || availableSpeeds(m).length > 1,
      })),
    [catalog],
  )
  const current = useMemo(() => {
    const key = modelKey(frame.model)
    return catalog.find((m) => modelKey(m.id) === key || modelKey(m.name) === key)
  }, [catalog, frame.model])
  const effort = frame.effort === 'default' ? current?.defaultEffort || frame.effort : frame.effort
  const tiers = current ? availableSpeeds(current) : []
  const set = (m: CatalogModel, level: string, speed: Speed) => {
    if (selectModel) selectModel(m, level || 'default', speed)
    else if (command(modelCommand(m, level, speed)) !== false)
      setPending({ model: m.id, effort: level, speed })
  }
  return (
    <ModelSurface
      {...common}
      key={id}
      onOpen={() => {
        onOpen()
        if (!cached) void store.warm(id, true)
      }}
      fallback={frame.model}
      failed={failed}
      retry={selectModel && !cached ? () => void store.warm(id, true) : undefined}
      native={!selectModel ? () => command('/model') : undefined}
      models={{ value: current?.id, choices }}
      effort={
        current?.efforts.length
          ? {
              value: effort,
              choices: current.efforts.map((value) => ({ value, label: effortLabels[value] || value })),
            }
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
      change={(field, value, saved) => {
        if (field === 'model') {
          const m = catalog.find((c) => c.id === value)
          if (!m) return
          if (!selectModel && !m.efforts.length) {
            command('/model')
            return
          }
          const level =
            saved && m.efforts.includes(saved)
              ? saved
              : m.efforts.includes(effort)
                ? effort
                : m.defaultEffort || m.efforts[0] || ''
          set(m, level, speedId(m, frame.speed) ? frame.speed : 'standard')
        } else if (current) {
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
  refocus,
  change,
  fallback,
  failed,
  retry,
  native,
  children,
}: PickerProps) {
  const [open, toggle] = useState(false)
  const [page, navigate] = useState<'model' | 'list'>('model')
  const [preview, setPreview] = useState<string>()
  const [error, setError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const keyboard = useRef(false),
    scroll = useRef(0)
  const model = selected(models)
  const levels = effort?.choices.filter((c) => c.value !== 'persistent') || []
  const persistent = levels.length ? effort?.choices.find((c) => c.value === 'persistent') : undefined
  // One ordinary level per model, shared by model switches and leaving Persistent.
  const previous = useRef(new Map<string | undefined, string>())
  const level = selected(effort)
  const chosen = effort?.choices.find((c) => c.value === preview) || level
  const speedChoice = selected(speed)
  const boosted = speed?.choices.filter((c) => c.value !== speed.standard) ?? []
  const fast = boosted[0]
  const multipleSpeeds = boosted.length > 1
  const accelerated = !!(speedChoice && speedChoice.value !== speed?.standard && fast)
  const adjustable = !!(levels.length > 1 || persistent || fast || children)
  const canList = !!models && models.choices.length > 1
  const view =
    error || (models && !models.choices.length && !adjustable)
      ? 'status'
      : !adjustable || (canList && (page === 'list' || !model))
        ? 'list'
        : 'model'
  const fixed = (!models || !!model) && !canList && !adjustable
  const name =
    model?.label ||
    fallback ||
    (models ? '选择模型' : effort ? '思考强度' : speed ? '生成速度' : '模型设置')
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
    }
  }
  useLayoutEffect(() => {
    if (open && (disabled || covered || !active || fixed)) setOpen(false)
  }, [open, disabled, covered, active, fixed])
  useLayoutEffect(() => {
    if (!open) return
    const container = anchor.current
    const list = container?.querySelector<HTMLElement>('.model-options')
    if (list && view === 'list') {
      list.scrollTop = scroll.current
      const choice = list.querySelector<HTMLElement>('[aria-pressed=true]')
      if (choice) {
        const top = choice.getBoundingClientRect().top - list.getBoundingClientRect().top
        if (top < 0) list.scrollTop += top
        else if (top + choice.offsetHeight > list.clientHeight)
          list.scrollTop += top + choice.offsetHeight - list.clientHeight
      }
    }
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
      if (kind === 'model' && value === models?.value) {
        if (adjustable) navigate('model')
        else setOpen(false)
        return
      }
      if (kind !== 'speed' && level && level.value !== 'persistent')
        previous.current.set(models?.value, level.value)
      change(kind, value, kind === 'model' ? previous.current.get(value) : undefined)
      setPreview(undefined)
      if (kind === 'model') {
        const target = models?.choices.find((row) => row.value === value)
        if (!(target?.adjustable ?? perModel?.some((m) => m.model === value) ?? adjustable))
          return setOpen(false)
      }
      navigate('model')
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const speedTitle = multipleSpeeds ? '生成速度' : fast?.value === 'ultrafast' ? 'Ultrafast' : '快速模式'
  const triggerLabel = (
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
      <span className="model-trigger fixed-model" data-hint={title}>
        {triggerLabel}
      </span>
    )
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild ref={trigger}>
        <button
          type="button"
          aria-label={models ? '模型与思考强度' : name}
          data-hint={title}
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
          {triggerLabel}
        </button>
      </Popover.Trigger>
      {active && !covered && !disabled && (
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="end"
            sideOffset={7}
            {...chatMenu(trigger.current)}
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
                ) : view === 'list' ? (
                  <div
                    className="model-options"
                    ref={smoothList}
                    onScroll={(e) => {
                      scroll.current = e.currentTarget.scrollTop
                    }}
                  >
                    <div className="model-heading">选择模型</div>
                    {models?.choices.map((c) => (
                      <button
                        className="model-option"
                        type="button"
                        key={c.value}
                        aria-pressed={c.value === models.value}
                        onClick={(e) => {
                          scroll.current = e.currentTarget.parentElement!.scrollTop
                          apply('model', c.value)
                        }}
                      >
                        <span>{c.label}</span>
                        {c.value === models.value && <Check />}
                      </button>
                    ))}
                    {native && (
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
                    {(models || effort || speed) && (
                      <div className="model-top">
                        {fast &&
                          speed &&
                          speedTarget &&
                          (multipleSpeeds ? (
                            <DropdownMenu.Root modal={false}>
                              <DropdownMenu.Trigger
                                className="icon tier"
                                aria-label="生成速度"
                                data-hint={'生成速度 · ' + speedChoice?.label}
                                data-active={accelerated || undefined}
                              >
                                {speedChoice?.value === 'ultrafast' ? (
                                  <ChevronsRight />
                                ) : (
                                  <Zap fill={accelerated ? 'currentColor' : 'none'} />
                                )}
                              </DropdownMenu.Trigger>
                              <DropdownMenu.Portal>
                                <DropdownMenu.Content
                                  className="menu model-speeds"
                                  side="top"
                                  align="start"
                                  sideOffset={5}
                                  {...chatMenu(trigger.current)}
                                  onKeyDown={(e) => e.stopPropagation()}
                                >
                                  <DropdownMenu.RadioGroup
                                    value={speed.value}
                                    onValueChange={(v) => apply('speed', v)}
                                  >
                                    {speed.choices.map((c) => (
                                      <DropdownMenu.RadioItem key={c.value} value={c.value}>
                                        {c.label}
                                        <DropdownMenu.ItemIndicator>
                                          <Check />
                                        </DropdownMenu.ItemIndicator>
                                      </DropdownMenu.RadioItem>
                                    ))}
                                  </DropdownMenu.RadioGroup>
                                </DropdownMenu.Content>
                              </DropdownMenu.Portal>
                            </DropdownMenu.Root>
                          ) : (
                            <button
                              type="button"
                              className="icon tier"
                              aria-label={speedTitle}
                              data-hint={accelerated ? '关闭快速模式' : '开启快速模式'}
                              data-speed={speedTarget}
                              aria-pressed={accelerated}
                              onClick={() => apply('speed', speedTarget)}
                            >
                              <Zap fill={accelerated ? 'currentColor' : 'none'} />
                            </button>
                          ))}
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
                    )}
                    {(levels.length > 1 || persistent) && (
                      <EffortSlider
                        key={models?.value}
                        speed={
                          !accelerated
                            ? 'standard'
                            : speedChoice?.value.toLowerCase() === 'ultrafast'
                              ? 'ultrafast'
                              : 'fast'
                        }
                        steps={levels}
                        index={chosen?.value === 'persistent' ? levels.length : at}
                        current={level?.value}
                        persistent={persistent}
                        reselect={() => {
                          const last = previous.current.get(models?.value)
                          return levels.find((c) => c.value === last)?.value ?? levels.at(-1)!.value
                        }}
                        preview={setPreview}
                        commit={(value) => apply('effort', value)}
                      />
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
