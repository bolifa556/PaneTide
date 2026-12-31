import { partsOf } from './devicePath'
import { local, raw, slotOf } from './routes'
import { discardDraft } from './drafts'
import { agentTitle, protocol } from './agents'
import { choiceFor, known, programScope } from './newChat'
import { Explain } from './RuntimeChecks'
import { ChevronRight, Check, CircleAlert } from 'lucide-react'
import { smoothList } from './wheel'
import { RecentChats } from './Sidebar'
import { ChatContext } from './ConversationMenu'
import { Dialog } from 'radix-ui'
import { useEffect, useState, useMemo } from 'react'
import {
  Monitor,
  Server,
  Archive,
  FolderClosed,
  Clipboard,
  Code2,
  MonitorCog,
  Palette,
  PanelsTopLeft,
  PanelRight,
  SquarePen,
  Package,
  ArrowDownToLine,
  MessageCircleWarning,
  LoaderCircle,
  MessageCircle,
  Search,
  X,
} from 'lucide-react'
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
    if (pop.kind !== 'delete' || (pop.chat.direct && !owner?.station)) return false
    const chat = pop.chat
    if (chat.agent === 'codex') return true
    if (!chat.structured || protocol(chat.agent) !== 'acp' || chat.agent === 'dsh') return false
    const key = choiceFor(chat, owner)
    const project = m.profile.projects.find((p) => p.id === chat.projectId)
    const program = m.programs(project).find((p) => p.key === key)
    const offered = known(programScope(key, m.profile.account, project, program)).caps?.nativeDelete
    return offered ?? (chat.agent === 'antigravity' || chat.agent === 'qoder')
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
        slotOf(h.id) === slotOf(pop.chat.id) && h.branch?.source === raw(pop.chat.id) && !!h.branch.turn,
    )
  const native = !!canDeleteNative && !referenced && nativeKey === item?.id
  const running = pop.kind === 'delete' && !!m.liveChats.current.get(pop.chat.id)?.running()
  const [archives, setArchives] = useState(false)
  const title = {
    directory: '选择工作目录',
    removeProject: '移除项目？',
    project: pop.kind === 'project' && pop.project ? '重命名项目' : '新增项目',
    search: project ? project.name : '搜索',
    stop: pop.kind === 'stop' && pop.chat.structured ? '关闭对话连接？' : '结束远程终端？',
    delete: '删除对话？',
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
  const search = pop.kind === 'search'
  const names = useMemo(
    () => new Map(search ? m.profile.projects.map((p) => [p.id, p.name] as const) : []),
    [m.profile.projects, search],
  )
  const candidates = useMemo(
    () =>
      search
        ? m.profile.chats
            .filter(
              (h) =>
                (project ? h.projectId === project.id : m.servers.visible(h.id)) &&
                Boolean(h.archived) === archives,
            )
            .sort((a, b) => b.updated - a.updated)
        : [],
    [search, project, m.profile.chats, m.servers.filter, archives],
  )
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
  const failure = error && (
    <div className="form-failure" role="alert">
      <CircleAlert size={15} />
      <span>{error.replace(/^Error: /, '')}</span>
    </div>
  )
  const query = value.trim().toLowerCase()
  const palette = search && !project && !archives
  const actionsOnly = palette && query.startsWith('>')
  const global = palette && !!query && !actionsOnly
  const actionText = actionsOnly ? query.slice(1).trim() : query
  const chatOpen = !!m.active && !m.view && !m.home && m.liveChats.current.has(m.active)
  const key = m.keys.mac ? '⌘⌥' : 'Ctrl+Alt+'
  const commands =
    palette && query
      ? [
          { label: '新建对话', Icon: SquarePen, hint: m.keys.hint('N'), run: () => m.create() },
          {
            label: '下一个待处理对话',
            Icon: MessageCircleWarning,
            hint: m.keys.mac ? '⌘⇧J' : 'Ctrl+Shift+J',
            run: m.nextAttention,
          },
          ...(chatOpen
            ? [
                {
                  label: '聚焦主聊天',
                  Icon: PanelsTopLeft,
                  hint: key + '1',
                  run: () => m.focusChat(false),
                },
                {
                  label: '聚焦侧边聊天',
                  Icon: PanelRight,
                  hint: key + '2',
                  run: () => m.focusChat(true),
                },
                {
                  label: '复制对话为 Markdown',
                  Icon: Clipboard,
                  hint: '',
                  run: () => m.copyChat(m.active),
                },
                {
                  label: '复制最后一个代码块',
                  Icon: Code2,
                  hint: '',
                  run: () => m.copyChat(m.active, true),
                },
              ]
            : []),
          {
            label: '打开设备管理',
            Icon: MonitorCog,
            hint: '',
            run: () => {
              if (m.view !== 'remote') m.showView('remote')
            },
          },
          {
            label: '打开插件管理',
            Icon: Package,
            hint: '',
            run: () => {
              if (m.view !== 'plugins') m.showView('plugins')
            },
          },
          {
            label: '打开外观设置',
            Icon: Palette,
            hint: m.keys.hint(','),
            run: () => {
              if (m.view !== 'appearance') m.showView('appearance')
            },
          },
          {
            label: '检查 PaneTide 更新',
            Icon: ArrowDownToLine,
            hint: '',
            run: () => {
              if (m.view !== 'identity') m.showView('identity')
              window.dispatchEvent(new Event('panetide:check-update'))
            },
          },
        ].filter((c) =>
          c.label.toLowerCase().replaceAll(' ', '').includes(actionText.replaceAll(' ', '')),
        )
      : []
  const execute = (c: (typeof commands)[number]) => {
    m.setPopup(null)
    c.run()
  }
  const projects = global
    ? m.profile.projects.filter(
        (p) => (p.device || m.servers.visible(p.id)) && p.name.toLowerCase().includes(query),
      )
    : []
  const devices = global
    ? [
        ...m.stations.list.map((d) => ({ kind: 'device' as const, id: d.id, name: d.name })),
        ...m.servers.saved
          .filter((s) => !s.binding && !s.station)
          .map((s) => ({ kind: 'server' as const, id: s.id, name: m.servers.name(s.id) })),
      ].filter((d) => d.name.toLowerCase().includes(query))
    : []
  const jumpTo = (p: (typeof projects)[number]) => {
    if (!candidates.some((h) => h.projectId === p.id)) return m.create(p.id)
    setValue('')
    m.setPopup({ kind: 'search', project: p })
  }
  const filtered = actionsOnly
    ? []
    : query
      ? candidates.filter((h) =>
          (h.name + ' ' + (names.get(h.projectId ?? '') ?? '')).toLowerCase().includes(query),
        )
      : candidates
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
          <div className="title-line">
            <Dialog.Title>{cleanup ? '对话已删除' : title}</Dialog.Title>
            <Dialog.Close disabled={busy} className="icon" aria-label="关闭">
              <X />
            </Dialog.Close>
          </div>
          {pop.kind === 'search' ? (
            <>
              <label className="field">
                <Search />
                <input
                  autoFocus
                  value={value}
                  placeholder={
                    project ? '搜索此项目的聊天' : archives ? '搜索已归档聊天' : '搜索聊天、项目或设备'
                  }
                  onChange={(e) => setValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      e.currentTarget
                        .closest('.dialog')
                        ?.querySelector<HTMLButtonElement>('.results button')
                        ?.focus()
                    }
                    if (e.key !== 'Enter' || archives) return
                    if (projects.length) jumpTo(projects[0])
                    else if (devices.length) m.showDevice(devices[0])
                    else if (filtered[0]) m.select(filtered[0].id)
                    else if (commands.length) execute(commands[0])
                  }}
                />
              </label>
              {failure}
              <div className="tabs">
                <button
                  aria-pressed={!archives && !actionsOnly}
                  onClick={() => {
                    if (actionsOnly) setValue('')
                    setArchives(false)
                  }}
                >
                  {project ? '全部聊天' : '全部'}
                </button>
                {!project && (
                  <button
                    aria-pressed={actionsOnly}
                    title="输入 > 搜索操作"
                    onClick={(e) => {
                      setArchives(false)
                      setValue('>')
                      e.currentTarget.closest('.dialog')?.querySelector('input')?.focus()
                    }}
                  >
                    操作 <kbd>&gt;</kbd>
                  </button>
                )}
                <button
                  aria-pressed={archives}
                  onClick={() => {
                    if (actionsOnly) setValue('')
                    setArchives(true)
                  }}
                >
                  已归档
                </button>
              </div>
              <div
                key={String(archives) + query}
                ref={smoothList}
                className="results"
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
                  const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
                  if (at === -1) return
                  e.preventDefault()
                  if (!at && e.key === 'ArrowUp')
                    e.currentTarget.closest('.dialog')?.querySelector('input')?.focus()
                  else buttons[at + (e.key === 'ArrowUp' ? -1 : 1)]?.focus()
                }}
              >
                {projects.map((item) => (
                  <button key={item.id} onClick={() => jumpTo(item)}>
                    <FolderClosed />
                    <span>{item.name}</span>
                    <small>
                      项目 ·{' '}
                      {item.device
                        ? m.stations.list.find((d) => d.id === item.device)?.name || '离线设备'
                        : m.servers.name(slotOf(item.id))}
                    </small>
                  </button>
                ))}
                {devices.map((item) => (
                  <button key={item.kind + item.id} onClick={() => m.showDevice(item)}>
                    {item.kind === 'server' ? <Server /> : <Monitor />}
                    <span>{item.name}</span>
                    <small>{item.kind === 'server' ? '服务器' : '个人设备'}</small>
                  </button>
                ))}
                <RecentChats items={filtered}>
                  {(h) => (
                    <ChatContext key={h.id} m={m} chat={h}>
                      <button
                        onClick={async () => {
                          if (
                            archives &&
                            !(await save({ type: 'chat', chat: { ...h, archived: false } }))
                          )
                            return
                          m.select(h.id)
                        }}
                      >
                        {archives ? <Archive /> : <MessageCircle />}
                        <span>{h.name}</span>
                        <small>{archives ? '恢复并打开' : names.get(h.projectId ?? '')}</small>
                      </button>
                    </ChatContext>
                  )}
                </RecentChats>
                {!!commands.length && !actionsOnly && <div className="operation-title">操作</div>}
                {commands.map((c) => (
                  <button key={c.label} onClick={() => execute(c)}>
                    <c.Icon />
                    <span>{c.label}</span>
                    <small>{c.hint}</small>
                  </button>
                ))}
                {!filtered.length && !devices.length && !projects.length && !commands.length && (
                  <p className="quiet">
                    {global || actionsOnly ? '没有匹配的结果' : '没有找到相关聊天'}
                  </p>
                )}
              </div>
            </>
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
                          永久删除 Agent 历史中的这条对话，工作区文件不受影响。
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
                  此文件夹已存在。使用现有目录会保留其中的文件。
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
                            ? '关闭连接'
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
