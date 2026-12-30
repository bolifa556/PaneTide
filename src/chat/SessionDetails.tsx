import { useState } from 'react'
import { Arrow, Reveal } from '../Disclosure'
import { CopyButton } from './CopyButton'
import { cleanFailure } from '../InstallFeedback'
import type { SessionIssue } from './sessionStatus'

export function SessionDetails({
  issue,
  agent,
  device,
  reason,
}: {
  issue: SessionIssue
  agent: string
  device: string
  reason: string
}) {
  const [open, toggle] = useState(false)
  const rows = [
    ['运行设备', cleanFailure(device)],
    ['Agent', agent],
    ['失败阶段', issue.stage],
    ['失败原因', cleanFailure(reason)],
  ]
  if (issue.code != null) rows.push(['退出码', String(issue.code)])
  if (issue.rpcCode != null) rows.push(['协议错误码', String(issue.rpcCode)])
  return (
    <div className="pt-session-info">
      <button type="button" aria-expanded={open} onClick={() => toggle(!open)}>
        <Arrow open={open} />
        详细信息
      </button>
      <Reveal open={open}>
        <div className="pt-session-detail">
          <dl>
            {rows.map(([key, value]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <CopyButton label="复制诊断信息" value={() => rows.map((row) => row.join('  ')).join('\n')} />
        </div>
      </Reveal>
    </div>
  )
}
