import { modelKey, speedId, type CatalogModel } from '../nativeComposer'
import { dependsOnModel, idOf, type Settings, type Controls } from './controls'

export function initialCodex(
  previous: Settings | undefined,
  known: Settings | undefined,
  models?: CatalogModel[],
): Settings {
  const profiles = known?.profiles ?? ['read']
  const modes = known?.modes ?? [{ value: 'default', label: 'Default' }]
  const access = previous?.access && profiles.includes(previous.access) ? previous.access : 'read'
  const mode =
    previous?.mode && modes.some((m) => m.value === previous.mode)
      ? previous.mode
      : modes.find((m) => m.value === 'default')?.value
  const prior = previous?.model ? modelKey(previous.model) : ''
  const selected = models?.find((m) => prior && (modelKey(m.id) === prior || modelKey(m.name) === prior))
  const first = selected ?? models?.[0]
  const speed =
    first && selected && previous?.speed && speedId(first, previous.speed) ? previous.speed : 'standard'
  const effort =
    selected && previous?.effort && selected.efforts.includes(previous.effort)
      ? previous.effort
      : first?.efforts.includes('medium')
        ? 'medium'
        : first?.defaultEffort || first?.efforts[0] || 'default'
  return {
    profiles,
    modes,
    access,
    mode,
    policy: access,
    selectedMode: mode,
    model: first?.id || previous?.model || '',
    effort: !first && previous?.effort ? previous.effort : effort,
    speed: first ? speed : previous?.speed || 'standard',
    tier: first ? (speed === 'standard' ? undefined : speedId(first, speed)) : previous?.tier,
    changed: !!(first || previous?.model),
  }
}
export function initialFields(controls: Controls | undefined, prior?: Record<string, string>) {
  if (!controls) return
  const fields: Record<string, string> = {}
  for (const f of controls.fields) {
    const key = idOf(f)
    const value = prior?.[key]
    const option = f.choices.find((c) => c.value === value)
    const defaultValue =
      f.field === 'permission'
        ? (f.choices.find((c) =>
            ['read', 'read_only', 'read-only', 'readonly'].includes(c.value.toLowerCase()),
          ) ?? f.choices.find((c) => c.value.toLowerCase() === 'default'))
        : f.field === 'mode'
          ? f.choices.find((c) => c.value.toLowerCase() === 'default')
          : f.field === 'model'
            ? f.choices[0]
            : f.field === 'effort'
              ? (f.choices.find((c) => c.value === 'medium') ??
                f.choices.find((c) => c.value === f.value))
              : undefined
    const chosen = option || defaultValue
    if (chosen && (option || (!chosen.confirm && !chosen.danger))) fields[key] = chosen.value
  }
  return fields
}

// Resolve the model first. Never carry a dependent option into a model
// that did not explicitly advertise it.
export function draftControls(
  source: Controls | undefined,
  prior?: Record<string, string>,
  draft?: Record<string, string>,
) {
  if (!source) return { controls: undefined, fields: {} }
  const chosen = { ...prior, ...draft }
  const model = source.fields.find((f) => f.field === 'model')
  const selected = model && initialFields({ fields: [model], saving: false }, chosen)?.[idOf(model)]
  const variant = source.perModel?.find((v) => v.model === selected)
  const options =
    !model || (model.value === selected && !variant)
      ? source.fields
      : [...source.fields.filter((f) => !dependsOnModel(f)), ...(variant?.fields || [])]
  const fields = initialFields({ fields: options, saving: false }, chosen)!
  const controls: Controls = {
    saving: false,
    perModel: source.perModel,
    fields: options.map((f) => ({ ...f, value: fields[idOf(f)] })),
  }
  return { controls, fields }
}
