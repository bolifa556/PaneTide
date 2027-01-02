import { ErrorDetails } from '../Feedback'
import type { SessionIssue } from './sessionStatus'

export function SessionDetails({
  issue,
  agent,
  device,
  reason,
  headline,
}: {
  issue: SessionIssue
  agent: string
  device: string
  reason: string
  headline?: string
}) {
  return (
    <ErrorDetails
      session
      message={issue.detail && issue.detail !== reason ? reason + '\n' + issue.detail : reason}
      headline={headline}
      rows={[
        ['运行设备', device],
        ['Agent', agent],
        ['失败阶段', issue.stage],
        ['退出码', issue.code],
        ['协议错误码', issue.rpcCode],
      ]}
    />
  )
}
