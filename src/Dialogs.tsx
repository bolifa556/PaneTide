import { runtimeId, transferOf } from './chat/continuation'
import { TransferDialog } from './TransferDialog'
import { InlineError } from './Feedback'
import { partsOf } from './devicePath'
import { local, raw, slotOf } from './routes'
import { discardDraft } from './drafts'
import { agentTitle, protocol } from './agents'
import { choiceFor, known, programScope } from './newChat'
import { Explain } from './RuntimeChecks'
import { ChevronRight, Check } from 'lucide-react'
import { ChatSearch } from './ChatSearch'
import { Dialog } from 'radix-ui'
import { useEffect, useState, useMemo } from 'react'
import { FolderClosed, LoaderCircle, X } from 'lucide-react'
import { FolderPicker } from './FolderPicker'
import { directorySession } from './directorySession'
import type { Model } from './useWorkspace'
export function Dialogs({ m }: { m: Model }) {
  const pop = m.popup!
  const project = pop.kind === 'search' ? pop.project : undefined
  const [value, setValue] = useState(
    pop.kind === 'project' ? pop.project?.name || '' : pop.kind === 'rename' ? pop.chat.name : '',
  )
  const [chosen, setPath] = useState(pop.kind === 'project' ? pop.project?.path || '' : '')
  const [slot, setSlot] = useState(() =>
    pop.kind === 'project'
      ? pop.project
        ? pop.project.device
          ? '@' + pop.project.device
          : slotOf(pop.project.id)
        : !m.servers.get(m.destination) || m.servers.get(m.destination)?.c.direct
          ? m.servers.get(m.destination)?.c.station?.device
            ? '@' + m.servers.get(m.destination)!.c.station!.device
            : '@' + m.localDevice.id
          : m.destination
      : m.scope,
  )
  const [picking, setPicking] = useState(false)
  const [browse, setBrowse] = useState(slot)
  const [suggested, suggest] = useState('')
  const selected = picking ? browse : slot
  const device = selected.startsWith('@') ? selected.slice(1) : undefined
  const conn = m.servers.get(selected)?.c ?? m.servers.machine
  const [checking, check] = useState(false)
  const [existingDir, found] = useState('')
  const base = device
    ? '~/Documents/PaneTide'
    : conn.hostHome + '/PaneTide/' + conn.profile.account + '/projects'
  const path =
    chosen ||
    (pop.kind === 'project' && pop.project?.nativeId
      ? ''
      : base + (value.trim() ? '/' + value.trim() : ''))
  const initialDirectory =
    (selected === slot && chosen) ||
    (device ? '~' : pop.kind === 'project' ? conn.hostHome : m.profile.defaultWorkspace)
  const session = useMemo(
    () => directorySession(conn.device.route, selected, device),
    [conn.device.route, selected, device],
  )
  useEffect(() => {
    if (pop.kind !== 'project' && pop.kind !== 'directory') return
    if (pop.kind === 'project' && !pop.project && !device)
      void session.read({ path: initialDirectory, filter: '', hidden: false })
    return () => session.close()
  }, [session])
  const targetName = slot.startsWith('@')
    ? m.stations.list.find((d) => d.id === slot.slice(1))?.name
    : m.servers.name(slot)
  const [nativeKey, setNativeKey] = useState('')
  const deletion = pop.kind === 'delete' || pop.kind === 'removeProject'
  const item = pop.kind === 'delete' ? pop.chat : pop.kind === 'removeProject' ? pop.project : undefined
  const owner = item ? m.servers.get(slotOf(item.id))?.c : undefined
  const allowOriginal = () => {
    if (
      pop.kind !== 'delete' ||
      !owner ||
      !m.servers.get(slotOf(runtimeId(pop.chat))) ||
      (pop.chat.direct && !owner.station)
    )
      return false
    const chat = pop.chat
    if (chat.pendingSwitch || chat.missingRuntime) return false
    const t = transferOf(chat)
    if (
      t &&
      !t.sessions.some((s) => s.id === t.active && s.started) &&
      !m.liveChats.current
        .get(chat.id)
        ?.log()
        .blocks.some((b) => b.items.some((e) => e.runtime === t.active))
    )
      return false
    if (chat.agent === 'codex') return true
    if (!chat.structured || protocol(chat.agent) !== 'acp' || chat.agent === 'dsh') return false
    const key = choiceFor(chat, m.servers.get(slotOf(runtimeId(chat)))?.c)
    const project = m.profile.projects.find((p) => p.id === chat.projectId)
    const program = m.programs(project).find((p) => p.key === key)
    const caps = known(programScope(key, m.profile.account, project, program)).caps
    return !!(caps?.nativeDelete || caps?.cliDelete)
  }
  const canDeleteNative =
    pop.kind === 'delete'
      ? allowOriginal()
      : pop.kind === 'removeProject' &&
        (pop.project.device ? !!pop.project.nativeId : owner?.agent === 'codex')
  const referenced =
    pop.kind === 'delete' &&
    m.profile.chats.some(
      (h) =>
        slotOf(h.id) === slotOf(runtimeId(pop.chat)) &&
        h.branch?.source === raw(runtimeId(pop.chat)) &&
        !!h.branch.turn,
    )
  const native = !!canDeleteNative && !referenced && nativeKey === item?.id
  const running = pop.kind === 'delete' && !!m.liveChats.current.get(pop.chat.id)?.running()

  const title = {
    directory: '选择工作目录',
    removeProject: '移除项目？',
    project: pop.kind === 'project' && pop.project ? '重命名项目' : '新增项目',
    search: project ? project.name : '搜索',
    stop: pop.kind === 'stop' && pop.chat.structured ? '断开对话连接？' : '结束远程终端？',
    delete: '删除对话？',
    transfer: '切换 Agent',
    logout: '清除 SSH 登录凭据？',
    rename: '重命名对话',
  }[pop.kind]
  const [error, report] = useState('')
  const [cleanup, setCleanup] = useState('')
  const [sending, setSending] = useState(false)
  const busy = m.busy || sending || checking
  const save = (change: Parameters<Model['save']>[0]) => m.save(change, undefined, false, report)
  const confirm = async () => {
    if (busy) return
    setSending(true)
    report('')
    try {
      if (cleanup) {
        await discardDraft(cleanup)
        m.setPopup(null)
        return
      }
      await apply()
    } catch (e) {
      report(String(e).replace(/^Error: /, ''))
    } finally {
      setSending(false)
    }
  }
  const apply = async () => {
    if (pop.kind === 'delete') {
      const key = await m.removeChat(pop.chat, native, running)
      if (key) {
        setCleanup(key)
        report('本机草稿清理失败，可单独重试。')
      }
      return
    }
    if (pop.kind === 'stop') {
      await m.end(pop.chat)
      return
    }
    if (pop.kind === 'logout') {
      await m.logout()
      return
    }
    if (pop.kind === 'removeProject') {
      if (!(await save({ type: 'removeProject', id: pop.project.id, native }))) return
    } else if (pop.kind === 'rename') {
      if (!(await save({ type: 'chat', chat: { ...pop.chat, name: value.trim(), customName: true } })))
        return
    } else if (pop.kind === 'project') {
      if (pop.project) {
        if (await save({ type: 'project', project: { ...pop.project, name: value.trim() } }))
          m.setPopup(null)
        return
      }
      let folder = chosen
      if (!folder) {
        check(true)
        try {
          const result = await session.read(
            { path: device ? '~' : conn.hostHome, project: value.trim() },
            true,
          )
          if (!result?.path) throw Error('项目目录不可用')
          if (result.exists && existingDir !== result.path) {
            found(result.path)
            return
          }
          folder = result.path
        } catch (e) {
          report(String(e).replace(/^Error: /, ''))
          return
        } finally {
          check(false)
        }
      }
      const project = {
        id: device ? 'local-' + crypto.randomUUID() : local(slot, crypto.randomUUID()),
        device,
        name: value.trim(),
        path: folder,
      }
      const existing = m.profile.projects.find(
        (p) =>
          p.id !== project.id &&
          !!project.path &&
          p.path === project.path &&
          p.device === device &&
          (device || slotOf(p.id) === slot),
      )
      if (existing) {
        m.setPopup(null)
        m.setToast('工作区已添加到「' + existing.name + '」')
        requestAnimationFrame(() =>
          document
            .querySelector('[data-project="' + CSS.escape(existing.id) + '"]')
            ?.scrollIntoView({ block: 'center' }),
        )
        return
      }
      if (!(await save({ type: 'project', project }))) return
    }
    m.setPopup(null)
  }
  if (pop.kind === 'directory' || picking) {
    return (
      <FolderPicker
        source={
          picking && pop.kind === 'project' && !pop.project
            ? { slot: browse, select: setBrowse }
            : undefined
        }
        device={device}
        session={session}
        m={{ ...m, c: conn }}
        initial={initialDirectory}
        purpose={picking ? 'project' : 'default'}
        close={() => (picking ? setPicking(false) : m.setPopup(null))}
        choose={async (selected) => {
          if (picking) {
            setSlot(browse)
            setPath(selected)
            found('')
            if (!value.trim() || value === suggested) {
              const name = partsOf(selected).at(-1) || '根目录'
              suggest(name)
              setValue(name)
            }
            setPicking(false)
          } else if (
            await m.save({ type: 'workspace', path: selected }, undefined, false, (message) => {
              throw new Error(message)
            })
          ) {
            m.setPopup(null)
            m.setToast('已更改新对话的默认目录')
          }
        }}
      />
    )
  }
  if (pop.kind === 'transfer') return <TransferDialog model={m} request={pop} />
  const failure = error && <InlineError className="form-failure" message={error} />
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) m.setPopup(null)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className={'dialog ' + pop.kind}
          onOpenAutoFocus={(e) => {
            if (deletion) {
              e.preventDefault()
              document.querySelector<HTMLButtonElement>('.dialog .actions .secondary')?.focus()
            }
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="title-line" data-global={(pop.kind === 'search' && !project) || undefined}>
            <Dialog.Title>{cleanup ? '对话已删除' : title}</Dialog.Title>
            <Dialog.Close disabled={busy} className="icon" aria-label="关闭">
              <X />
            </Dialog.Close>
          </div>
          {pop.kind === 'search' ? (
            <ChatSearch key={project?.id || 'global'} m={m} project={project} />
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void confirm()
              }}
            >
              {cleanup ? (
                <div className="removal-name">{item?.name}</div>
              ) : deletion && item ? (
                <div className="removal" data-permanent={(native && pop.kind === 'delete') || undefined}>
                  <div className="removal-name" title={item.name}>
                    {item.name}
                  </div>
                  {canDeleteNative && !referenced && (
                    <div className="delete-choice">
                      <label className="delete-native">
                        <input
                          type="checkbox"
                          checked={native}
                          disabled={busy}
                          onChange={(e) => {
                            report('')
                            setNativeKey(e.target.checked ? item.id : '')
                          }}
                        />
                        <span aria-hidden="true">
                          <Check size={12} strokeWidth={3} />
                        </span>
                        {pop.kind === 'delete'
                          ? '同时删除 ' + agentTitle(pop.chat.agent) + ' 原生记录'
                          : '同时移除 Codex 原生项目'}
                      </label>
                      {pop.kind === 'delete' && (
                        <Explain label="原生记录">
                          {transferOf(pop.chat)?.sessions.length &&
                          transferOf(pop.chat)!.sessions.length > 1
                            ? '只删除当前 Agent 的原生记录，其他 Agent 的原生记录和工作区文件不受影响。'
                            : '永久删除 Agent 历史中的这条对话，工作区文件不受影响。'}
                        </Explain>
                      )}
                    </div>
                  )}
                  <p role="status">
                    {running && '删除将中断当前对话和侧聊中的任务。'}
                    {pop.kind === 'removeProject'
                      ? native
                        ? '保留工作区文件和对话。'
                        : '仅从 PaneTide 移除，保留文件和对话。'
                      : referenced
                        ? '独立分支仍在使用原记录，仅从 PaneTide 移除。'
                        : native
                          ? '永久删除，无法撤销。'
                          : pop.kind === 'delete' && pop.chat.structured && !owner
                            ? '先从本机移除，连接后同步。保留原生记录。'
                            : pop.kind === 'delete' && pop.chat.direct && !owner?.station
                              ? '关闭并移除临时终端。'
                              : '仅从 PaneTide 移除，保留原生记录。'}
                  </p>
                </div>
              ) : pop.kind === 'stop' ? (
                <p>
                  「{pop.chat.name}」
                  {pop.chat.structured
                    ? '的运行任务将中断，聊天记录和草稿会保留。'
                    : '中的任务将被中断，无法恢复未发送的草稿。如果需要继续运行，请只移出工作区。'}
                </p>
              ) : pop.kind === 'logout' ? (
                <p>将清除「{m.servers.name(m.scope)}」的登录凭据并断开连接。其他服务器继续运行。</p>
              ) : (
                <>
                  <label>
                    {pop.kind === 'project' ? '项目名称' : '名称'}
                    <div className="field">
                      <input
                        autoFocus
                        required
                        value={value}
                        maxLength={100}
                        onChange={(e) => {
                          report('')
                          found('')
                          setValue(e.target.value)
                        }}
                        disabled={busy}
                      />
                    </div>
                  </label>
                  {pop.kind === 'project' && !pop.project && (
                    <div className="folder-field">
                      <span>工作区</span>
                      <button
                        type="button"
                        className={'folder-button' + (path ? ' chosen' : '')}
                        disabled={busy}
                        onClick={() => {
                          report('')
                          setBrowse(slot)
                          setPicking(true)
                        }}
                      >
                        <FolderClosed />
                        {path ? (
                          <span>
                            <b>{targetName}</b>
                            <small title={path}>{path}</small>
                          </span>
                        ) : (
                          <span>选择工作区</span>
                        )}
                        <ChevronRight className="end" />
                      </button>
                    </div>
                  )}
                </>
              )}
              {existingDir && (
                <p className="quiet" role="status">
                  文件夹已存在，将保留原有文件。
                </p>
              )}
              {failure}
              <div className="actions">
                <Dialog.Close disabled={busy} type="button" className="secondary">
                  {cleanup ? '关闭' : '取消'}
                </Dialog.Close>
                <button
                  type="submit"
                  disabled={
                    busy ||
                    (pop.kind === 'project' && (!value.trim() || (!path && !pop.project?.nativeId)))
                  }
                  className={
                    'primary' +
                    (!cleanup && ['stop', 'delete', 'removeProject'].includes(pop.kind)
                      ? ' destructive'
                      : '')
                  }
                >
                  {busy && <LoaderCircle className="spin" />}
                  {cleanup
                    ? '重试清理'
                    : pop.kind === 'removeProject'
                      ? '移除项目'
                      : pop.kind === 'delete'
                        ? native
                          ? '永久删除'
                          : '删除'
                        : pop.kind === 'stop'
                          ? pop.chat.structured
                            ? '断开连接'
                            : '结束终端'
                          : pop.kind === 'logout'
                            ? '清除并断开'
                            : pop.kind === 'project' && !pop.project
                              ? existingDir
                                ? '使用现有目录'
                                : '创建项目'
                              : '保存'}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
