import type { Speed } from '../nativeComposer'

export type ContextRef =
  | { kind: 'skill'; name: string; label: string; pluginId?: string }
  | { kind: 'folder' | 'file'; name: string; label: string; workspace?: boolean; target?: RefTarget }
  | { kind: 'device'; name: string; label: string; target: RefTarget; token: string }
  | { kind: 'chat'; name: string; label: string; token: string }
export type RefTarget = { type: 'server' | 'device'; id: string; label: string; identity?: string }
export type Skill = {
  pluginId?: string
  pluginDescription?: string
  color?: string
  name: string
  label: string
  description?: string
  plugin?: string
}
export type Choice = {
  value: string
  label: string
  description?: string
  danger?: boolean
  confirm?: boolean
  compact?: string
}
export type AgentField = {
  key?: string
  field: 'mode' | 'permission' | 'model' | 'effort' | 'speed' | 'model_config' | 'other'
  title?: string
  toggle?: boolean
  combined?: boolean
  value?: string
  choices: Choice[]
}
export type Controls = {
  fields: AgentField[]
  saving: boolean
  perModel?: { model: string; fields: AgentField[] }[]
}
export const dependsOnModel = (f: AgentField) =>
  f.field === 'effort' || f.field === 'speed' || f.field === 'model_config'
export type Settings = {
  model: string
  effort: string
  speed: Speed
  tier?: string
  access?: string
  changed?: boolean
  profiles?: string[]
  applying?: boolean
  policy?: string
  modes?: Choice[]
  mode?: string
  selectedMode?: string
}
export const idOf = (f: AgentField) => f.key || f.field
const permissions: Record<string, [string, string]> = {
  read: ['只读', '仅查看工作区中的文件'],
  workspace: ['请求批准', '编辑外部文件和使用互联网时询问'],
  auto: ['帮我批准', '由 Codex 审查，仅在需要时询问'],
  full: ['完全访问权限', '允许访问运行设备上的文件和互联网'],
}
const modeHelp: Record<string, string> = { plan: '先分析需求并制定计划', default: '正常执行任务' }
// Presentation only: keep the provider's field, key, value and confirmation flags.
const policyNames: Record<string, [string, string]> = {
  default: ['默认权限', '按 Agent 的默认规则请求批准'],
  ask: ['请求批准', '操作前请求确认'],
  readonly: permissions.read,
  acceptedits: ['自动接受编辑', '允许自动接受文件修改'],
  auto: ['自动审批', '由 Agent 根据规则决定是否询问'],
  dontask: ['不询问', '拒绝需要额外批准的操作'],
  bypasspermissions: ['跳过审批', '执行操作时跳过权限询问'],
  fullaccess: permissions.full,
  dangerfullaccess: permissions.full,
  yolo: ['跳过审批', '执行操作时跳过权限询问'],
  plan: ['计划', modeHelp.plan],
}
export function localizedField(f: AgentField): AgentField {
  const access = f.field === 'permission' || f.combined
  if (!access) return f
  return {
    ...f,
    choices: f.choices.map((c) => {
      const key = c.value.toLowerCase().replace(/[-_ ]/g, '')
      const entry = policyNames[key]
      if (!Array.isArray(entry)) return c
      return {
        ...c,
        label: c.label && /[\u3400-\u9fff]/.test(c.label) ? c.label : entry[0],
        description: c.description && /[\u3400-\u9fff]/.test(c.description) ? c.description : entry[1],
      }
    }),
  }
}
export function codexFields(s: Settings): AgentField[] {
  const fields: AgentField[] = []
  const profiles = s.profiles || []
  const order = ['read', 'workspace', 'auto', 'full']
  const choices = [
    ...order.filter((k) => profiles.includes(k)),
    ...profiles.filter((k) => k.startsWith('profile:')),
  ].map((value) => {
    const [label, description] = permissions[value] || [value.slice(8), '使用此环境提供的权限配置']
    return {
      value,
      label,
      description,
      danger: value === 'full',
      confirm: value.startsWith('profile:'),
      compact: value === 'full' ? '完全访问' : undefined,
    }
  })
  if (choices.length) fields.push({ field: 'permission', value: s.access, choices })
  if (s.modes?.length)
    fields.push({
      field: 'mode',
      value: s.mode,
      choices: s.modes.map((m) => ({ ...m, description: m.description || modeHelp[m.value] })),
    })
  return fields
}
export function options(s?: Settings) {
  return {
    ...(s?.changed
      ? { model: s.model, effort: s.effort === 'default' ? undefined : s.effort, tier: s.tier }
      : {}),
    access: s?.policy,
    mode: s?.selectedMode,
  }
}
