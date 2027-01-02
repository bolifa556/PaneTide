import { CircleAlert, Laptop } from 'lucide-react'
import { type Activity } from './activity'

const labels: Partial<Record<Activity, string>> = {
  working: '正在处理',
  opening: '正在连接',
  waiting: '等待确认',
  failed: '终端异常',

  'in-use': '其他设备使用中',
}
export function ChatStatus({ phase, unread }: { phase?: Activity; unread: boolean }) {
  if (phase === 'offline') return null
  const label = phase && labels[phase]
  const text = label || (unread ? '未读' : undefined)
  if (!text) return null
  return (
    <small className="chat-status" data-status={label ? phase : 'unread'} data-hint={text} aria-label={text}>
      {phase === 'opening' || phase === 'working' ? (
        <i className="activity-ring" />
      ) : phase === 'waiting' ? (
        <i className="pt-waiting" />
      ) : phase === 'failed' ? (
        <CircleAlert />
      ) : phase === 'in-use' ? (
        <Laptop />
      ) : unread ? (
        <i className="unread-dot" />
      ) : null}
    </small>
  )
}
