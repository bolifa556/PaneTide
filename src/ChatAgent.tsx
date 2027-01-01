import { AgentIcon } from './AgentEditor'
import { agentTitle, programLocation, serverPrograms } from './agents'
import { slotOf, wireSlot } from './routes'
import type { Chat } from './types'
import type { Model } from './useWorkspace'
import { usePeek } from './Peek'
import { cleanFailure } from './InstallFeedback'

export function sharedProgram(m: Model, chat: Chat) {
  const c = m.servers.get(slotOf(chat.runtimeId ?? chat.id))?.c
  return c && !c.station
    ? serverPrograms(c).find((p) =>
        chat.instance
          ? p.instance === chat.instance
          : p.instance === c.instance && p.kind === chat.agent,
      )
    : undefined
}

export function executionLocation(m: Model, chat: Chat) {
  const slot = slotOf(chat.runtimeId ?? chat.id)
  const binding = m.servers.get(slot)?.c.station
  const device = binding && m.stations.list.find((d) => d.id === binding.device)
  const program = device?.agents.find((p) => p.key === binding?.program)
  const host = device && program ? programLocation(device.name, program) : m.servers.name(slot)
  const w = chat.workspace
  const remote =
    w &&
    (w.kind === 'device'
      ? binding?.device !== w.id || binding.program.startsWith('ssh:')
      : w.id !== wireSlot(slot))
  return {
    host,
    program,
    local:
      !!binding &&
      binding.device === m.stations.snapshot?.local.id &&
      !binding.program.startsWith('ssh:'),
    target: remote && w ? m.workspaceName(w) : undefined,
  }
}

export function DisplayPath({ value }: { value: string }) {
  return (
    <code>
      {value.split(/(?<=[\\/])/).map((part, i) => (
        <span key={i}>
          {part}
          <wbr />
        </span>
      ))}
    </code>
  )
}
// This heading uses the current inventory, without probing or opening the Agent.
export function ChatAgent({ m, chat }: { m: Model; chat: Chat }) {
  const peek = usePeek()
  const { host, program, target } = executionLocation(m, chat)
  const c = m.servers.get(slotOf(chat.runtimeId ?? chat.id))?.c
  const server = sharedProgram(m, chat)
  const version =
    program?.version ||
    c?.detectedAgents?.find(
      (p) => p.path === server?.path && p.kind === chat.agent && !!p.native === !!server?.native,
    )?.version ||
    (server && server.instance === c?.instance ? c?.codexVersion?.replace(/^.*?\s+(?=v?\d)/, '') : '')
  const name = agentTitle(chat.agent)
  const path = chat.workspace?.path || (!chat.linkedWorkspace && chat.cwd)
  return (
    <div className="chat-agent">
      <div
        className="agent-stamp"
        role="img"
        aria-label={target ? name + '，工作设备 ' + target : name}
        onPointerEnter={(e) =>
          peek.show(
            e.currentTarget,
            () => (
              <>
                <strong>
                  {name}
                  {version && <small>{version}</small>}
                </strong>
                <div>
                  <small>运行设备</small>
                  {host}
                </div>
                {target && (
                  <div>
                    <small>工作设备</small>
                    {target}
                  </div>
                )}
                {path && (
                  <div>
                    <small>工作区</small>
                    <DisplayPath value={path} />
                  </div>
                )}
                {(program?.path || server?.path) && (
                  <div>
                    <small>程序</small>
                    <DisplayPath value={program?.path || server?.path || ''} />
                  </div>
                )}
              </>
            ),
            'agent-detail',
          )
        }
        onPointerLeave={peek.leave}
      >
        <AgentIcon kind={chat.agent} />
      </div>
    </div>
  )
}

export function WorkspaceOffline({ m, chat }: { m: Model; chat: Chat }) {
  const w = chat.workspace
  if (!w)
    return chat.linkedWorkspace ? (
      <div className="workspace-offline">无法定位原工作区，已暂停发送</div>
    ) : null
  if (m.workspaceOnline(w)) return null
  const id = w.id === wireSlot('') ? '' : w.id
  const pending = w.kind === 'server' && m.servers.loading.includes(id)
  const changed = w.kind === 'server' && !!m.servers.get(id)
  const reconnect = w.kind === 'server' && !changed && m.servers.saved.some((s) => s.id === id)
  return (
    <div className="workspace-offline" role="status">
      {changed ? '请恢复工作区原来的登录账号' : '工作区离线'} · {m.workspaceName(w)}
      {reconnect ? (
        <button
          disabled={pending}
          onClick={() => void m.servers.connect(id).catch((e) => m.setToast(cleanFailure(e)))}
        >
          {pending ? '正在连接…' : '重新连接'}
        </button>
      ) : (
        <button onClick={() => m.showDevice(w)}>查看设备</button>
      )}
    </div>
  )
}
