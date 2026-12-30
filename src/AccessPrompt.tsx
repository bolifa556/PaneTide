import { LoaderCircle, TriangleAlert } from 'lucide-react'
import type { Ref } from 'react'

// Only the UI is shared. The PTY and structured clients retain their own
// confirmation protocols and never grant access on dismiss or outside click.
export function AccessPrompt({
  label = '完全访问权限',
  danger = true,
  remember = false,
  pending,
  cancel,
  back,
  enable,
}: {
  label?: string
  danger?: boolean
  remember?: boolean
  pending?: boolean
  cancel?: Ref<HTMLButtonElement>
  back: () => void
  enable: () => void
}) {
  const full = danger && label === '完全访问权限'
  const title = full ? '启用完全访问权限' : '启用「' + label + '」'
  return (
    <>
      <h3>
        <TriangleAlert aria-hidden />
        {title}？
      </h3>
      <p>
        {full
          ? 'Agent 可免审批修改文件、联网和执行命令。'
          : danger
            ? '此模式可能允许 Agent 无需批准就执行操作。'
            : '将使用当前 Agent 提供的权限配置，请确认其访问范围。'}
        {remember && '新对话会沿用该 Agent 最近的权限，跨工作区也一样。'}
      </p>
      <div className="access-actions">
        <button
          ref={cancel}
          autoFocus={!cancel}
          data-cancel
          type="button"
          disabled={pending}
          onClick={back}
        >
          取消
        </button>
        <button type="button" className="enable-access" disabled={pending} onClick={enable}>
          {pending && <LoaderCircle className="spin" />}
          {full ? '启用完全访问' : '确认启用'}
        </button>
      </div>
    </>
  )
}
