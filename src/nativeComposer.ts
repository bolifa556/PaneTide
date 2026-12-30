import type { Terminal } from '@xterm/xterm'

export type Choice = { label: string; detail: string; selected: boolean; current: boolean }
export type Speed = 'standard' | 'fast' | 'ultrafast'
export type Frame = {
  kind: 'input' | 'slash' | 'permissions' | 'confirm-access'
  cut: number
  model: string
  effort: string
  speed: Speed
  busy: boolean
  warning: boolean
  notice?: string
  access?: string
  query: string
  choices: Choice[]
}
export const effortLabels: Record<string, string> = {
  minimal: '极低',
  none: '无',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: '超高',
  persistent: 'Persistent',
  default: '默认',
}

const placeholder = 'Ask Codex to do anything'
const divider = /^\s*─{8,}\s*$/
const menu = /^\s*(›?)\s*(\/[^\s]+)(?:\s+(.*))?$/
const number = /^\s*(›?)\s*\d+\.\s+(.+?)(?:\s{2,}(.+))?$/
const empty = (): Frame => ({
  kind: 'input',
  cut: 0,
  model: '',
  effort: '',
  speed: 'standard',
  busy: false,
  warning: false,
  query: '',
  choices: [],
})

// Keep the native model title per terminal even when its composer is hidden.
const modelTitles = new WeakMap<Terminal, string>()
const launchAccess = new WeakMap<Terminal, string>()
const accessLabels = new Map([
  ['read', 'Read Only'],
  ['full', 'Full Access'],
  ['workspace', '工作区写入'],
  ['ask', 'Ask for approval'],
  ['auto', 'Approve for me'],
  ['custom', '自定义'],
])
export function takeLaunchAccess(t: Terminal) {
  const label = launchAccess.get(t)
  launchAccess.delete(t)
  return label
}
export function trackTerminalMetadata(t: Terminal) {
  t.parser.registerOscHandler(8783, (data) => {
    const key = /^panetide-access=(\w+)$/.exec(data)?.[1]
    const label = key && accessLabels.get(key)
    if (label) launchAccess.set(t, label)
    return true
  })
  t.onTitleChange((title) => {
    if (title.startsWith('PaneTide:')) modelTitles.set(t, title.slice(9, 73).trim())
  })
}

// Only replace recognized controls. Never rewrite tty data, transcript rows,
// approvals or unknown screens. A changed CLI can still use its native UI.
export function parseFooter(
  lines: string[],
  cursor: number,
  x: number,
  dim = false,
  title = '',
): Frame | null {
  const frame = empty()
  let end = lines.length - 1
  while (end >= 0 && !lines[end].trim()) end--
  if (end < 0) return null
  const line = (i: number) => lines[i] ?? ''
  // Full Access is a centered TUI overlay. Rows can have parts of the old
  // screen on both sides. Only handle the exact stock confirmation, never
  // a general approval or a model-specific warning with different risks.
  let titleRow = end
  while (titleRow >= 0 && titleRow >= end - 24 && !line(titleRow).includes('Enable full access?'))
    titleRow--
  if (titleRow >= 0 && titleRow >= end - 24) {
    const rows = lines.slice(titleRow, end + 1)
    const yes = rows.findIndex((row) => /1\.\s+Yes, continue anyway/.test(row))
    const no = rows.findIndex((row) => /2\.\s+Cancel\b/.test(row))
    const warning = rows.slice(1, yes).join(' ')
    if (
      yes > 0 &&
      no > yes &&
      /enter select\s*·\s*esc back/i.test(rows.slice(no + 1).join(' ')) &&
      warning.includes('When Codex runs with full access') &&
      warning.includes('Exercise caution') &&
      !warning.includes('Cyber models')
    ) {
      const accept = /›\s*1\.\s+Yes, continue anyway/.test(rows[yes])
      const cancel = /›\s*2\.\s+Cancel\b/.test(rows[no])
      if (accept !== cancel)
        return {
          ...frame,
          kind: 'confirm-access',
          cut: titleRow,
          choices: [
            { label: 'Yes, continue anyway', detail: '', selected: accept, current: false },
            { label: 'Cancel', detail: '', selected: cancel, current: false },
          ],
        }
    }
  }
  if (/^enter select\s*·\s*esc back$/i.test(line(end).trim())) {
    let title = end - 1
    while (title >= 0 && title >= end - 26 && line(title).trim() !== 'Update Model Permissions') title--
    if (title < 0 || line(title).trim() !== 'Update Model Permissions') return null
    if (lines.slice(title + 1, end).some((row) => row.includes('Loading permission profiles')))
      return { ...frame, kind: 'permissions', cut: title }
    for (let i = title + 1; i < end; i++) {
      const row = line(i)
      if (!row.trim()) continue
      const option = row.match(number)
      if (option) {
        frame.choices.push({
          label: option[2].replace(/\s+\(current\)$/, ''),
          current: option[2].endsWith('(current)'),
          detail: option[3] || '',
          selected: !!option[1],
        })
      } else if (/^\s{4,}/.test(row) && frame.choices.length) {
        frame.choices[frame.choices.length - 1].detail += ' ' + row.trim()
      } else return null
    }
    if (frame.choices.filter((item) => item.selected).length !== 1) return null
    return { ...frame, kind: 'permissions', cut: title }
  }
  const prompt = line(cursor).match(/^\s*› (.*)$/)
  if (!prompt || !divider.test(line(cursor - 1)) || !divider.test(line(cursor + 1))) return null
  const footer = lines
    .slice(cursor + 2, end + 1)
    .join(' ')
    .trim()
  if (end > cursor + 7 || !footer) return null
  const parts = line(cursor + 2)
    .trim()
    .replace(/\s+…$/, '')
    .split(/\s+·(?:\s+|…?$)|\s{3,}/)
  // Only the native status row is authoritative. Narrow panes clip on the right.
  const [scope, review = ''] = parts
  if (scope === 'Read Only' || scope === 'Full Access') frame.access = scope
  else if (scope === 'Workspace') {
    if (review.startsWith('Ask') || review === 'As…') frame.access = 'Ask for approval'
    else if (review.startsWith('Approve') || /^Ap\w*…$/.test(review)) frame.access = 'Approve for me'
    else frame.access = '工作区写入'
  } else if (scope === 'Custom permissions') frame.access = '自定义'
  else if (scope !== 'Permissions unknown' && /^(Ask for approval|Approve for me|never)$/i.test(review))
    frame.access = '自定义'
  const model = frame.access || scope === 'Permissions unknown' ? parts[2] || '' : scope
  const head = frame.access && title && (!model || model.endsWith('…')) ? title : model.trim()
  const info = head.match(
    /^(.+?)\s+(none|minimal|low|medium|high|xhigh|max|ultra|persistent|default)(?:\s+(fast|ultra[\s-]?fast|standard))?$/i,
  )
  if (info) {
    frame.model = info[1]
    frame.effort = info[2].toLowerCase()
    if (info[3]) frame.speed = speedKey(info[3]) ?? 'standard'
  } else if (head.endsWith('…')) {
    // Short status bars elide the effort or speed. Only infer the model
    // when the visible suffix identifies an actual effort, never a tier.
    const truncated = head.match(/^(.+?)\s+([a-z]+)…$/i)
    if (truncated && Object.keys(effortLabels).some((v) => v.startsWith(truncated[2].toLowerCase())))
      frame.model = truncated[1]
  }
  frame.busy = /esc to (interrupt|stop|cancel)|tab to queue/i.test(
    lines.slice(Math.max(0, cursor - 10), end + 1).join(' '),
  )
  frame.warning = /\d+ warnings?\b/i.test(footer)
  frame.cut = cursor - 1
  if (prompt[1].startsWith('/')) {
    frame.kind = 'slash'
    frame.query = prompt[1]
    let i = cursor - 2
    while (i >= 0 && !line(i).trim()) i--
    for (; i >= 0 && i >= cursor - 24; i--) {
      const m = line(i).match(menu)
      if (!m) break
      frame.choices.unshift({ label: m[2], detail: m[3] || '', current: false, selected: !!m[1] })
      frame.cut = i
    }
    if (frame.choices.filter((v) => v.selected).length !== 1) return null
  } else {
    // Codex clips its grey placeholder in narrow splits. A user's draft
    // beginning with the same words is not dim and must remain native.
    if (
      x !== 2 ||
      (prompt[1] !== placeholder && !(dim && prompt[1].length >= 8 && placeholder.startsWith(prompt[1])))
    )
      return null
    let i = cursor - 2
    while (i >= 0 && !line(i).trim() && i >= cursor - 5) i--
    if (/^\s*Local\s+\^x b cycle\s*$/.test(line(i))) frame.cut = i
  }
  // The server-backed permission picker reports "selection requested"
  // after a successful thread/settings/update. Older presets say "updated".
  // Skip spacing and the Local row. Never scan unrelated chat paragraphs.
  const tail = lines
    .slice(Math.max(0, frame.cut - 5), frame.cut)
    .map((v) => v.trim())
    .filter(Boolean)
  for (let i = tail.length - 1; i >= 0; i--) {
    if (!tail[i].startsWith('•')) continue
    const message = tail.slice(i).join(' ').replace(/\s+/g, ' ')
    const notice = message.match(
      /^•\s*(?:Permissions updated to |Permission selection requested:\s*)(.+)$/i,
    )
    if (notice) frame.notice = notice[1].trim()
    break
  }
  return frame
}

export function readFrame(t: Terminal) {
  const b = t.buffer.active
  if (b.type === 'alternate' && b.cursorY < 1) return null
  const line = (i: number) => b.getLine(b.baseY + i)?.translateToString(true) ?? ''
  // Inline mode can leave the bottom half of a tall terminal completely blank.
  // Reading near the cursor is enough during generation. Inspect the remaining
  // rows only on picker screens where the cursor can be hidden.
  const prompt = line(b.cursorY)
  const slash = /^\s*› \//.test(prompt)
  const input = /^\s*› Ask Code/.test(prompt)
  const start = slash || input ? Math.max(0, b.cursorY - (slash ? 25 : 10)) : 0
  const stop = slash || input ? Math.min(t.rows, b.cursorY + 9) : t.rows

  const lines = Array.from({ length: stop - start }, (_, i) => line(i + start))
  const dim =
    input &&
    !!b
      .getLine(b.baseY + b.cursorY)
      ?.getCell(3)
      ?.isDim()
  const result = parseFooter(lines, b.cursorY - start, b.cursorX, dim, modelTitles.get(t))
  if (result) result.cut += start
  return result
}

export type CatalogModel = {
  id: string
  name: string
  description: string
  efforts: string[]
  defaultEffort: string
  speeds: { id: string; name: string }[]
  images?: boolean
}

export const modelKey = (label: string) => label.replace(/[\s_-]/g, '').toLowerCase()
export function displayModel(m: CatalogModel) {
  return m.name.replace(/(\d)-(?=[A-Z])/g, '$1 ')
}
function speedKey(value: string): Speed | undefined {
  const key = modelKey(value)
  if (key === 'fast' || key === 'priority') return 'fast'
  if (key === 'ultrafast') return 'ultrafast'
  if (key === 'standard' || key === 'default') return 'standard'
}
export const speedNames = { standard: '标准', fast: 'Fast', ultrafast: 'Ultrafast' }
export function speedId(m: CatalogModel, target: Speed) {
  if (target === 'standard') return 'standard'
  return m.speeds.find((tier) => (speedKey(tier.id) ?? speedKey(tier.name)) === target)?.id
}

export function availableSpeeds(m: CatalogModel) {
  return (Object.keys(speedNames) as Speed[]).filter((tier) => !!speedId(m, tier))
}

// Use the provider's actual service tier ID. Do not infer one from the
// reasoning effort (Ultra and Ultrafast are independent settings).
export function modelCommand(m: CatalogModel, effort: string, target: Speed) {
  const speed = speedId(m, target)
  if (
    !speed ||
    ![m.id, effort, speed].every((v) => /^[a-z0-9][a-z0-9._:/-]*$/i.test(v)) ||
    !m.efforts.includes(effort)
  )
    throw Error('请在终端的 /model 菜单中选择此模型')
  return '/model ' + m.id + ' --reasoning=' + effort + ' --speed=' + speed
}

export function paste(text: string) {
  // Do not let a pasted file name, clipboard control sequence, or escape
  // terminate bracketed paste, trigger a tmux binding, or submit a second turn.
  return (
    '\x1b[200~' +
    text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '') +
    '\x1b[201~'
  )
}
