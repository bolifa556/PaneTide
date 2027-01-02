import { createContext, useContext } from 'react'
export type AgentRow = {
  model?: string
  effort?: string
  parent?: string
  id: string
  name: string
  preview?: string
  busy?: boolean
  updatedAt?: number
}
export const AgentDirectory = createContext<ReadonlyMap<string, AgentRow>>(new Map())
export function Mark({ id, size = 16 }: { id: string; size?: number }) {
  let hash = 0
  for (const char of id) hash = (31 * hash + char.charCodeAt(0)) >>> 0
  const color = ['#efb50c', '#478bf4', '#f06b71', '#af8bed', '#73bd50', '#46adc5', '#966ce5', '#30b886'][
    hash % 8
  ]
  const count = 4 + (hash % 4)
  return (
    <svg
      style={{ width: size, height: size }}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill={color}
    >
      {Array.from({ length: count }, (_, i) => (
        <ellipse
          key={i}
          cx="12"
          cy="5.9"
          rx={count === 4 ? 4.8 : 3.2}
          ry="5.5"
          transform={'rotate(' + (360 * i) / count + ' 12 12) rotate(28 12 6)'}
          fillOpacity={0.58 + (0.32 * i) / count}
        />
      ))}
    </svg>
  )
}
const verbs: Record<string, string> = {
  spawnAgent: '开始工作',
  started: '开始工作',
  resumeAgent: '继续工作',
  completed: '已完成',
  closeAgent: '已停止',
  interrupted: '已中断',
  interruptAgent: '已中断',
  interacted: '已交互',
  errored: '执行失败',
}
export function AgentEvent({
  ids,
  action,
  inspect,
  failed,
  running,
  interrupted,
  detail,
}: {
  ids: string[]
  action: string
  inspect: (id: string) => void
  failed: boolean
  running: boolean
  interrupted?: boolean
  detail?: string
}) {
  const rows = useContext(AgentDirectory)
  const message = ['sendMessage', 'sendInput', 'followupTask'].includes(action)
  return (
    <div className="pt-agent-event">
      {ids.map((id) => {
        const name = rows.get(id)?.name || '智能体'
        const prefix = interrupted
          ? ''
          : message
            ? failed
              ? '未能向 '
              : running
                ? '正在向 '
                : '已向 '
            : action === 'wait'
              ? '等待 '
              : ''
        return (
          <button key={id} data-hint={detail || '打开子智能体 ' + name} onClick={() => inspect(id)}>
            {prefix}
            <span>
              <Mark id={id} />
              {name}
            </span>
            {interrupted
              ? ' 已中断'
              : message
                ? ' 发送消息'
                : failed
                  ? ' 未成功'
                  : verbs[action]
                    ? ' ' + verbs[action]
                    : ''}
          </button>
        )
      })}
    </div>
  )
}

function age(time?: number) {
  if (!time) return ''
  const d = Math.max(0, Date.now() / 1000 - time)
  for (const [seconds, label] of [
    [31536000, '年'],
    [2592000, '个月'],
    [604800, '周'],
    [86400, '天'],
    [3600, '小时'],
    [60, '分钟'],
  ] as const) {
    if (d >= seconds) return Math.floor(d / seconds) + label + '前'
  }
  return '刚刚'
}
export function AgentList({ agents, inspect }: { agents: AgentRow[]; inspect: (id: string) => void }) {
  return (
    <div className="thread-log">
      <div className="pt-roster">
        {[true, false].map((active) => {
          const rows = agents.filter((r) => !!r.busy === active)
          return rows.length ? (
            <section key={String(active)}>
              <h3>
                {active ? '活跃' : '已结束'} · {rows.length}
              </h3>
              {rows.map((r) => (
                <button key={r.id} onClick={() => inspect(r.id)} aria-label={'打开子智能体 ' + r.name}>
                  <Mark id={r.id} size={21} />
                  <span>{r.name}</span>
                  <time>{age(r.updatedAt)}</time>
                  <small>
                    {[r.model, r.effort, r.preview].filter(Boolean).join(' · ') ||
                      (active ? '处理中' : '已结束')}
                  </small>
                </button>
              ))}
            </section>
          ) : null
        })}
      </div>
    </div>
  )
}
