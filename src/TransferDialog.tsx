import { useState, useRef } from 'react'
import { Dialog } from 'radix-ui'
import { Check, LoaderCircle, X, GitFork, ArrowRightLeft } from 'lucide-react'
import { AgentIcon } from './AgentEditor'
import { agentTitle } from './agents'
import { InlineError } from './Feedback'
import { runtimeId, programKey } from './chat/continuation'
import { slotOf } from './routes'
import type { Model } from './useWorkspace'
type Request = Extract<NonNullable<Model['popup']>, { kind: 'transfer' }>

export function TransferDialog({ model: m, request }: { model: Model; request: Request }) {
  const dialog = useRef<HTMLDivElement>(null)
  const { branch } = request
  const chat = m.profile.chats.find((h) => h.id === request.chat.id) ?? request.chat
  const targets = m.transferTargets(chat, branch)
  const [copy, setCopy] = useState(!!request.newOnly || branch)
  const [selected, select] = useState<string | undefined>(
    () => targets.find((t) => programKey(t.a) === request.preferred)?.a.key,
  )
  const [error, setError] = useState(request.reason ?? '')
  const [working, setWorking] = useState(false)
  const current = m.servers.get(slotOf(runtimeId(chat)))?.c
  const target =
    targets.find((t) => t.a.key === selected) ??
    (!selected
      ? (targets.find(
          (t) =>
            !t.reason &&
            t.a.kind === chat.agent &&
            (t.a.type === 'server'
              ? t.a.server.c === current && t.a.instance === chat.instance
              : current?.station?.program === t.a.program.key &&
                current.station.device === t.a.device.id),
        ) ?? targets.find((t) => !t.reason))
      : undefined)
  const describe = (a: (typeof targets)[number]['a']) => {
    // Keep the installation label even when filtering out the active Agent
    // leaves a single program of the same kind on this device.
    const prefix = agentTitle(a.kind) + ' · '
    if (a.name.startsWith(prefix)) return a.host + ' · ' + a.name.slice(prefix.length)
    if (targets.some((t) => t.a.key !== a.key && t.a.kind === a.kind && t.a.host === a.host))
      return a.host + ' · ' + (a.path || a.name)
    return a.host
  }
  const label = branch ? '创建分支' : copy ? '转换为新对话' : '切换 Agent'
  async function submit() {
    if (!target || target.reason || working) return
    setWorking(true)
    setError('')
    try {
      await m.transfer(request, target.a, copy)
    } catch (e) {
      setError(String(e).replace(/^Error: /, ''))
    } finally {
      setWorking(false)
    }
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!working && !v) m.setPopup(null)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content
          ref={dialog}
          className="dialog transfer-dialog"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            dialog.current?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
          aria-describedby={undefined}
        >
          <div className="title-line">
            <Dialog.Title>{branch ? '创建聊天分支' : '切换 Agent'}</Dialog.Title>
            <Dialog.Close className="icon" disabled={working} aria-label="关闭">
              <X />
            </Dialog.Close>
          </div>
          <p className="transfer-source" data-hint={chat.name}>
            <AgentIcon kind={chat.agent} />
            <span>{chat.name}</span>
          </p>
          {!branch && (
            <div className="transfer-mode" role="group" aria-label="切换方式">
              <button
                aria-pressed={!copy}
                disabled={working || request.newOnly}
                onClick={() => {
                  setCopy(false)
                  setError('')
                }}
              >
                <ArrowRightLeft />
                在原对话继续
              </button>
              <button
                aria-pressed={copy}
                disabled={working}
                onClick={() => {
                  setCopy(true)
                  setError('')
                }}
              >
                <GitFork />
                转换为新对话
              </button>
            </div>
          )}
          <div className="transfer-list" role="group" aria-label="选择目标 Agent">
            {targets.map(({ a, reason }) => (
              <button
                key={a.key}
                data-hint={reason || a.path}
                disabled={working || !!reason}
                aria-pressed={target?.a.key === a.key}
                onClick={() => {
                  setError('')
                  select(a.key)
                }}
              >
                <AgentIcon kind={a.kind} />
                <span>
                  {agentTitle(a.kind)}
                  <small>{describe(a)}</small>
                  {reason && <em>{reason}</em>}
                </span>
                {target?.a.key === a.key && <Check />}
              </button>
            ))}
            {!targets.length && <p>暂无其他在线的 Agent</p>}
          </div>
          {target && !target.reason && !error && (
            <Dialog.Description className="transfer-note">
              继续时会将对话上下文和支持的附件发给 {agentTitle(target.a.kind)}。
            </Dialog.Description>
          )}
          {error && <InlineError message={error} className="form-failure" />}
          <div className="actions">
            <Dialog.Close className="secondary" disabled={working}>
              取消
            </Dialog.Close>
            <button
              className="primary"
              disabled={working || !target || !!target.reason}
              onClick={() => void submit()}
            >
              {working && <LoaderCircle className="spin" size={15} />}
              {label}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
