import { useState, useSyncExternalStore } from 'react'
import { CircleAlert, Copy, Check, LoaderCircle } from 'lucide-react'
import { Disclosure } from './Disclosure'
import { agentTitle, type AgentKind } from './agents'
export type Report = {
  component: AgentKind | 'node'
  stage: 'download' | 'install' | 'verify' | 'configure' | 'validate'
  bytes?: number
  total?: number
  speed?: number
}
type Job = {
  paths?: { directory: string; environment: string }
  progress?: Report
  error?: string
  busy: boolean
}
const jobs = new Map<string, Job>()
const listeners = new Set<() => void>()
export function markJob(id: string, value?: Job) {
  if (value) jobs.set(id, value)
  else jobs.delete(id)
  for (const listener of listeners) listener()
}
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function useJob(id: string) {
  return useSyncExternalStore(subscribe, () => jobs.get(id))
}
function amount(bytes: number) {
  return bytes < 1048576 ? (bytes / 1024).toFixed(0) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
}
export function Progress({ value, brief = false }: { value: Report; brief?: boolean }) {
  const name = value.component === 'node' ? 'Node.js' : agentTitle(value.component)
  const pct =
    value.total && value.bytes != null
      ? Math.min(100, Math.floor((100 * value.bytes) / value.total))
      : undefined
  const action = {
    download: '正在下载 ' + name,
    install: '正在安装 ' + name,
    verify: '正在校验安装包',
    configure: '正在配置运行环境',
    validate: '正在验证 ' + name,
  }
  if (brief)
    return (
      <span className="catalog-status">
        <LoaderCircle className="spin" />
        {value.stage === 'download' ? '下载中' + (pct != null ? ' ' + pct + '%' : '') : '配置中'}
      </span>
    )
  return (
    <div role="status" className="install-progress">
      <span>{action[value.stage]}</span>
      {pct != null && <b>{pct}%</b>}
      <progress max={100} value={pct} />
      {value.stage === 'download' && value.bytes != null && (
        <small>
          {amount(value.bytes)}
          {value.total ? ' / ' + amount(value.total) : ''}
          {!!value.speed && <span>{amount(value.speed)}/s</span>}
        </small>
      )}
    </div>
  )
}
export function cleanFailure(e: unknown) {
  return String(e)
    .replace(/^Error: /, '')
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, '•••')
    .replace(
      /((?:authorization|proxy-authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi,
      '$1•••',
    )
    .replace(
      /(bearer[ \t]+|(?:secret|api[_-]?key|token|password|passwd)["']?[ \t]*[:=][ \t]*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      '$1•••',
    )
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1•••@')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S+/gi, '$1')
    .slice(0, 3000)
}
export const locationProblem = (error: string) =>
  /目录不可|无法写入|磁盘空间不足|目录已有|permission denied|no space left|read-only file system|EACCES|ENOSPC/i.test(
    error,
  )
export function Failure({
  error,
  component,
  device,
  stage,
  location,
}: {
  error: string
  component?: string
  device?: string
  stage?: string
  location?: string
}) {
  const [copied, set] = useState(false)
  const message = cleanFailure(error)
  const stages: Record<string, string> = {
    download: '下载安装包',
    verify: '校验安装包',
    configure: '配置运行环境',
    install: '安装程序',
    validate: '启动验证',
    update: '检查或更新程序',
  }
  const details = [
    device && '设备  ' + device,
    component && '组件  ' + component,
    stage && '阶段  ' + (stages[stage] || stage),
    location && '位置  ' + location,
    message,
  ]
    .filter(Boolean)
    .map(cleanFailure)
    .join('\n')
  return (
    <div className="install-issue">
      <CircleAlert size={16} />
      <div>
        <strong role="alert">{message.split('\n')[0].slice(0, 170)}</strong>
        <Disclosure title="查看详细信息">
          <div className="failure-details">
            <code>{details}</code>
            <button
              className="remote-action"
              onClick={() =>
                void navigator.clipboard
                  .writeText(details)
                  .then(() => set(true))
                  .catch(() => set(false))
              }
            >
              {copied ? <Check /> : <Copy />}
              {copied ? '已复制' : '复制详情'}
            </button>
          </div>
        </Disclosure>
      </div>
    </div>
  )
}
