import { ModelSurface } from '../ModelPicker'
import { AccessPrompt } from '../AccessPrompt'
import { useState, useRef, useEffect, type ReactNode } from 'react'
import {
  Check,
  ChevronDown,
  ListChecks,
  LoaderCircle,
  ShieldCheck,
  SlidersHorizontal,
  Zap,
} from 'lucide-react'
import { Popover } from 'radix-ui'
import { ContextMeter, type Usage } from './ContextMeter'
import { idOf, type AgentField, type Choice } from './controls'
import { effortLabels } from '../nativeComposer'

// Some providers return a set in arbitrary order. Keep provider-specific
// scales intact, but give the shared low-to-high slider a stable direction.
const strengthOrder = Object.keys(effortLabels).filter((s) => s !== 'none')
strengthOrder.unshift('none')
function strengths(field?: AgentField) {
  if (!field || !field.choices.every((c) => strengthOrder.includes(c.value))) return field
  return {
    ...field,
    choices: field.choices
      .map((c) => ({ ...c, label: effortLabels[c.value] }))
      .sort((a, b) => strengthOrder.indexOf(a.value) - strengthOrder.indexOf(b.value)),
  }
}

const titles = {
  mode: '工作模式',
  permission: '权限',
  model: '模型',
  effort: '思考强度',
  speed: '速度',
  model_config: '模型设置',
  other: '其他设置',
}
const current = (f: AgentField) => f.choices.find((c) => c.value === f.value)
type Action = (key: string, value: string) => void
function Selector({
  fields,
  disabled,
  change,
  refocus,
  model = false,
  remember,
}: {
  fields: AgentField[]
  disabled: boolean
  change: Action
  refocus: () => void
  model?: boolean
  remember?: boolean
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [offset, setOffset] = useState(9)
  const [open, toggle] = useState(false)
  const [confirm, ask] = useState<{ field: AgentField; choice: Choice }>()
  const first = fields[0]
  useEffect(() => {
    if (!first || disabled) {
      toggle(false)
      ask(undefined)
    }
  }, [disabled, first?.key, !!first])
  if (!first) return null
  const access = first.field === 'permission' || !!first.combined
  const choice = current(first)
  const effort = fields.find((f) => f.field === 'effort' && f !== first)
  const fast = fields.some((f) => f.field === 'speed' && f.toggle && f.value === 'true')
  const name = first.combined
    ? '模式与权限'
    : first.field === 'other' && first.title
      ? first.title
      : titles[first.field]
  const display = choice?.compact || choice?.label || name
  const fixed = fields.every((f) => f.choices.length === 1 && !!current(f))
  const Icon = access ? ShieldCheck : model ? SlidersHorizontal : ListChecks
  function pick(f: AgentField, c: Choice) {
    if (c.value !== f.value) {
      if ((c.danger || c.confirm) && !confirm) {
        ask({ field: f, choice: c })
        return
      }
      change(idOf(f), c.value)
    }
    toggle(false)
    ask(undefined)
  }
  return (
    <Popover.Root
      open={open && !disabled}
      onOpenChange={(v) => {
        const button = trigger.current
        const editor = button?.closest('.thread-editor')
        if (v && editor && button) {
          const top = editor.getBoundingClientRect().top
          // Keep the policy prompt above the editable area. Very tall drafts
          // still need space for the menu inside a small split.
          setOffset(top > 252 ? Math.max(9, button.getBoundingClientRect().top - top + 7) : 9)
        }
        toggle(v)
        ask(undefined)
      }}
    >
      <Popover.Trigger
        ref={trigger}
        className={
          model ? 'model-trigger pt-config-model' : access ? 'permission-button' : 'mode-button'
        }
        disabled={disabled || fixed}
        data-full={!!choice?.danger}
        data-plan={!model && !access && first.value?.toLowerCase() === 'plan'}
        aria-label={name + (choice ? ' · ' + choice.label : '')}
        title={choice ? name + ' · ' + choice.label + (fixed ? '，当前仅此选项' : '') : name}
      >
        <Icon size={15} className="pt-field-icon" />
        {fast && <Zap size={13} fill="currentColor" />}
        <span>{display}</span>
        {effort && <em>{current(effort)?.label}</em>}
        {!fixed && <ChevronDown size={12} className="pt-field-chevron" />}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="menu pt-policy pt-agent-options"
          data-access={access}
          data-confirm={!!confirm}
          side="top"
          align={model ? 'end' : 'start'}
          sideOffset={offset}
          collisionPadding={10}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
            const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
            if (!buttons.length) return
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
            e.preventDefault()
            buttons[(index + buttons.length + (e.key === 'ArrowDown' ? 1 : -1)) % buttons.length].focus()
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (document.activeElement === document.body) refocus()
          }}
        >
          {confirm ? (
            <div
              className="access-confirm"
              role="alertdialog"
              aria-label={'启用' + confirm.choice.label}
            >
              <AccessPrompt
                label={confirm.choice.label}
                remember={remember}
                danger={!!confirm.choice.danger}
                back={() => {
                  ask(undefined)
                  toggle(false)
                }}
                enable={() => {
                  const f = fields.find((q) => idOf(q) === idOf(confirm.field))
                  const c = f?.choices.find((v) => v.value === confirm.choice.value)
                  if (f && c) pick(f, c)
                  else {
                    ask(undefined)
                    toggle(false)
                  }
                }}
              />
            </div>
          ) : (
            fields.map((f) => (
              <div key={idOf(f)}>
                {(fields.length > 1 ||
                  f.field === 'other' ||
                  f.field === 'model_config' ||
                  f.toggle) && <div className="pt-config-label">{f.title || titles[f.field]}</div>}
                {f.choices.map((c) => (
                  <button
                    key={c.value}
                    data-danger={!!c.danger}
                    aria-pressed={c.value === f.value}
                    onClick={() => pick(f, c)}
                  >
                    <span>
                      {c.label}
                      {c.description && <small>{c.description}</small>}
                    </span>
                    {c.value === f.value && <Check size={14} />}
                  </button>
                ))}
              </div>
            ))
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
export function AgentControls({
  active,
  covered,
  remember,
  fields,
  perModel,
  disabled,
  saving,
  change,
  refocus,
  usage,
  children,
}: {
  fields: AgentField[]
  perModel?: { model: string }[]
  active: boolean
  remember?: boolean
  covered: boolean
  disabled: boolean
  saving?: boolean
  change: Action
  refocus: () => void
  usage?: Usage
  children?: ReactNode
}) {
  const common = { remember, disabled: disabled || !!saving, change, refocus }
  const model = fields.filter((f) => !['permission', 'mode'].includes(f.field))
  const primary = model.find((f) => f.field === 'model')
  const effort = model.find((f) => f.field === 'effort')
  // Only an explicit speed switch or a speed list with a Fast tier gets a bolt.
  const speeds = model.find((f) => f.field === 'speed')
  const standard = speeds?.toggle
    ? 'false'
    : speeds?.choices.find((c) => /^(standard|normal|default)$/i.test(c.value))?.value
  const fast =
    standard &&
    speeds &&
    (speeds.toggle || speeds.choices.some((c) => /^(fast|priority|ultrafast)$/i.test(c.value)))
      ? { ...speeds, standard }
      : undefined
  const extra = model.filter((f) => f !== primary && f !== effort && (!fast || f !== speeds))
  return (
    <div className={'pt-agent-controls' + (children ? ' thread-settings' : '')}>
      {['permission', 'mode'].map((field) => (
        <Selector key={field} {...common} fields={fields.filter((f) => f.field === field)} />
      ))}
      <div className="pt-agent-model">
        {saving && <LoaderCircle size={13} className="spin" aria-label="等待 Agent 确认" />}
        {!covered && <ContextMeter usage={usage} />}
        {primary ? (
          <ModelSurface
            key={idOf(primary)}
            models={primary}
            effort={strengths(effort)}
            perModel={perModel}
            speed={fast}
            disabled={disabled}
            syncing={!!saving}
            active={active}
            covered={covered}
            refocus={refocus}
            change={(field, value) => {
              const f = field === 'model' ? primary : field === 'effort' ? effort : speeds
              if (f && f.choices.some((c) => c.value === value) && f.value !== value)
                change(idOf(f), value)
            }}
          >
            {!!extra.length && (
              <div className="model-extra">
                {extra.map((f) => (
                  <div key={idOf(f)}>
                    <div className="model-heading">{f.title || titles[f.field]}</div>
                    {f.choices.map((c) => (
                      <button
                        key={c.value}
                        type="button"
                        className="model-option"
                        aria-pressed={c.value === f.value}
                        onClick={() => {
                          if (c.value !== f.value) change(idOf(f), c.value)
                        }}
                      >
                        <span>{c.label}</span>
                        {c.value === f.value && <Check size={14} />}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </ModelSurface>
        ) : (
          <Selector {...common} model fields={model} />
        )}
        {children}
      </div>
    </div>
  )
}
