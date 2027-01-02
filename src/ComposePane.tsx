import { useEffect, useLayoutEffect, useMemo, useRef, type ComponentProps, type RefObject } from 'react'
import { DropdownMenu as Menu } from 'radix-ui'
import { ChevronDown, ChevronRight, Plus, LockKeyhole, LockKeyholeOpen, Trash2 } from 'lucide-react'
import { agentGroups, programItems } from './Stations'
import { serverPrograms, serverChoice, deviceChoice } from './agents'
import { DisplayPath } from './ChatAgent'
import { usePeek } from './Peek'
import { AgentIcon } from './AgentEditor'
import { SplitMenu, HidePane } from './ConversationMenu'
import type { Model } from './useWorkspace'
import type { Drag } from './drag'
import type { Editor } from './chat/Editor'
import type { Letter } from './chat/delivery'
import { folderSource } from './chat/context'
import { type Settings } from './chat/controls'
import type { Rooms } from './chat/room'
import { addFiles } from './chat/PendingMessage'
import {
  useKnown,
  useMenuStatus,
  discoverMenu,
  programScope,
  selectedOptions,
  choosePage,
  lastSelection,
  draftMenu,
  queryWorkspace,
  type ComposePage,
} from './newChat'
import { initialCodex, draftControls } from './chat/defaults'
import { protocol, agentTitle, type AgentKind } from './agents'
import { useCatalog, useModelImages } from './catalog'
import { slotOf } from './routes'
const inactive: ComposePage = { id: '', projectId: null, choice: '' }

export function DraftHeader({
  m,
  drag,
  page,
  split,
}: {
  m: Model
  drag: Drag
  page: ComposePage
  split: boolean
}) {
  const { id, dirty } = page
  const project = m.profile.projects.find((p) => p.id === page.projectId)
  const waiting = m.launches.includes(id)
  const locked = m.locked.includes(id)
  return (
    <>
      <div
        className="handle"
        data-locked={locked || undefined}
        onDoubleClick={() => m.toggleZoom(id)}
        onPointerDown={(e) => {
          if (!locked) drag.chatDrag(e, id)
        }}
      >
        {locked && <LockKeyhole className="pane-lock" />}
        <span data-hint={project?.path}>{project?.name || page.projectName || '新对话'}</span>
      </div>
      <Menu.Root modal={false}>
        <Menu.Trigger className="icon small" aria-label="对话操作">
          <ChevronDown />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="menu" sideOffset={5} align="start">
            <SplitMenu m={m} chat={page} context={false} />
            {split && (
              <Menu.Item onSelect={() => m.toggleLock(id)}>
                {locked ? <LockKeyholeOpen /> : <LockKeyhole />}
                {locked ? '解锁面板' : '锁定面板'}
              </Menu.Item>
            )}
            <HidePane m={m} id={id} waiting={waiting} />
            {dirty && (
              <>
                <Menu.Separator />
                <Menu.Item className="danger" disabled={waiting} onSelect={() => m.forgetPage(id)}>
                  <Trash2 />
                  丢弃草稿
                </Menu.Item>
              </>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      <span className="spacer" data-tauri-drag-region />
    </>
  )
}

// Only draft-specific choices live here. The timeline, editor, selection,
// attachment queue and history belong to the same RoomView for its lifetime.
export function useCompose(
  m: Model,
  draft: ComposePage | undefined,
  rooms: Rooms,
  container: RefObject<HTMLDivElement | null>,
  active: boolean,
) {
  const page = draft ?? inactive
  const { id } = page
  const note = (value: string) => {
    rooms.main.notice = value
    rooms.redraw()
  }
  const project = draft ? m.profile.projects.find((p) => p.id === page.projectId) : undefined
  const programs = useMemo(() => (draft ? m.programs(project) : []), [m, !!draft, project])
  const current = programs.find((p) => p.key === page.choice)
  const scope = programScope(page.choice, m.profile.account, project, current)
  const offline = !!page.choice && !current
  const cache = useKnown(scope, offline)
  const menuState = useMenuStatus(page.choice)
  const synced = m.shared.settings(page.choice)
  const prior = useMemo<ReturnType<typeof lastSelection>>(
    () => (draft ? (synced ?? lastSelection(scope)) : {}),
    [id, scope.choice, scope.account, scope.version, scope.scope, synced],
  )
  const menu = useMemo(
    () => (draft ? draftMenu(scope, current) : null),
    [!!draft, scope.choice, scope.account, scope.version, current?.catalog, !!current],
  )
  const models = useCatalog(menu)?.models
  const waiting = m.launches.includes(id)
  const r = rooms.main
  const dirty = !!(
    r.delivery.rows.length ||
    r.text ||
    r.draftGoal ||
    r.pastes.length ||
    r.quote ||
    r.files.length ||
    r.refs.length
  )
  const ready = rooms.restored && !waiting
  const signedOut = offline && m.agentLogins[page.choice] === false
  const mode =
    current?.type === 'server' && current.server.c.direct
      ? 'terminal'
      : current && protocol(current.kind)
  const attachments = mode === 'codex' || (mode === 'acp' && !!(cache.caps?.images || cache.caps?.files))
  const valid = !!(r.hasText || r.files.length || r.refs.length) && !r.files.some((f) => f.missing)
  const slot = page.choice.startsWith('server:') ? page.choice.split(':')[1] : undefined
  const next = programs[0]
  const seed = page.settings ?? prior.settings
  const displayMode = mode ?? (offline && page.kind ? protocol(page.kind) : undefined)
  const settings = useMemo<Settings | undefined>(
    () => (displayMode === 'codex' ? initialCodex(seed, cache.settings, models) : undefined),
    [displayMode, seed, cache.settings, models],
  )
  const { controls, fields } = useMemo(
    () =>
      displayMode === 'acp'
        ? draftControls(cache.controls, prior.fields, page.fields)
        : { controls: undefined, fields: undefined },
    [displayMode, cache.controls, prior.fields, page.fields],
  )
  const imageModel = useModelImages(menu, settings?.model)
  const imageInput = mode === 'codex' ? imageModel : !!cache.caps?.images
  const input = () => container.current?.querySelector('textarea')
  const switched = useRef(false)
  useLayoutEffect(() => {
    if (draft && rooms.restored && !waiting && dirty !== !!page.dirty)
      m.updatePage(
        id,
        dirty && !offline
          ? {
              dirty,
              ...selectedOptions(cache.settings ? settings : seed),
              fields: controls ? fields : page.fields,
            }
          : { dirty },
      )
  }, [dirty, rooms.restored, waiting, page.dirty])
  useEffect(() => {
    if (!page.choice && next && !waiting) m.updatePage(id, choosePage(next))
  }, [next?.key, page.choice, waiting])
  useLayoutEffect(() => {
    if (draft && active && ready && !m.popup && !document.querySelector('[role=menu],[role=dialog]'))
      input()?.focus({ preventScroll: true })
  }, [ready, active, current?.key])
  const peek = usePeek()
  if (!draft) return
  function configure(key: string) {
    if (waiting || page.choice === key) return
    if (r.delivery.rows.length) return note('请先处理待发送消息')
    switched.current = true
    m.updatePage(id, choosePage(programs.find((a) => a.key === key)))
    note('')
  }
  const send = (retry?: Letter) => {
    if (!current || (!valid && !retry)) return
    if (r.launch) {
      if (!retry && !r.stopping) rooms.enqueue(r)
      return
    }
    if (!ready) return
    const files = retry ? retry.files : r.files
    if (mode === 'terminal' && retry) return note('请先选择支持结构化对话的 Agent')
    const refs = retry?.refs ?? r.refs
    if (refs.length && mode === 'terminal') return note('此终端不支持结构化引用，请移除引用或切换 Agent')
    if (
      refs.some(
        (ref) =>
          ref.kind === 'skill' &&
          (mode !== 'codex' ||
            (cache.skills &&
              !cache.skills.some(
                (skill) => skill.name === ref.name && skill.pluginId === ref.pluginId,
              ))),
      )
    )
      return note('此 Agent 没有选中的技能，请移除该技能或切换 Agent')
    if (r.draftGoal && (mode !== 'codex' || !cache.caps?.goal))
      return note('请核对当前 Agent 是否支持目标，或清除目标后发送')
    if (!imageInput && files.some((f) => f.image)) return note('当前模型不支持图片，请切换模型')
    if (files.length && !attachments) return note('此 Agent 不支持附件，请移除附件或切换 Agent')
    if (files.length && mode === 'acp' && files.some((f) => !f.image) && !cache.caps?.files)
      return note('此 Agent 仅支持图片附件')
    note('')
    if (
      mode !== 'terminal' &&
      !rooms.beginLaunch(
        {
          settings,
          controls,
          menu: menu ?? undefined,
          caps: { ...cache.caps, images: imageInput, files: mode === 'codex' || !!cache.caps?.files },
        },
        retry,
      )
    )
      return
    input()?.focus({ preventScroll: true })
    void m.promote({ ...page, settings, fields }, rooms).catch((e) => {
      const reason = String(e).replace(/^Error: /, '')
      if (r.launch) rooms.cancelLaunch(reason)
      else note(reason)
    })
  }
  const manage = () => {
    m.stations.inspect(null)
    m.servers.inspect(null)
    m.showView('remote')
  }
  const reconnect =
    slot !== undefined && m.servers.saved.some((s) => s.id === slot) && !m.servers.get(slot)
  const inspect = () => {
    if (slot !== undefined) m.showDevice({ kind: 'server', id: slot })
    else if (page.choice.startsWith('device:'))
      m.showDevice({ kind: 'device', id: page.choice.split(':')[1] })
    else manage()
  }
  const noAgent = !waiting && !dirty && !page.dirty && !programs.length && !(page.projectId && !project)
  const name = current?.name || page.label || '选择 Agent'
  const target =
    !project || !current
      ? undefined
      : project.device
        ? current.type === 'device' &&
          current.device.id === project.device &&
          !current.program.key.startsWith('ssh:')
          ? undefined
          : m.stations.list.find((d) => d.id === project.device)?.name
        : current.type === 'server' && current.server.id === slotOf(project.id)
          ? undefined
          : m.servers.name(slotOf(project.id))
  const stamp = (
    <div className="chat-agent">
      <Menu.Root modal={false}>
        <Menu.Trigger
          className="agent-stamp"
          aria-label="选择对话 Agent"
          disabled={waiting}
          onPointerEnter={(e) =>
            peek.show(
              e.currentTarget,
              () => (
                <>
                  <strong>{name}</strong>
                  {current?.host && (
                    <div>
                      <small>运行设备</small>
                      {current.host}
                    </div>
                  )}
                  {target && (
                    <div>
                      <small>工作设备</small>
                      {target}
                    </div>
                  )}
                  {project?.path && (
                    <div>
                      <small>工作区</small>
                      <DisplayPath value={project.path} />
                    </div>
                  )}
                  {current?.path && (
                    <div>
                      <small>程序</small>
                      <DisplayPath value={current.path} />
                    </div>
                  )}
                </>
              ),
              'agent-detail',
            )
          }
          onPointerLeave={peek.leave}
        >
          {(current?.kind || page.kind) && <AgentIcon kind={current?.kind || page.kind!} />}
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            className="menu agent-options"
            align="start"
            sideOffset={4}
            onCloseAutoFocus={(event) => {
              if (!switched.current) return
              switched.current = false
              event.preventDefault()
              // An immediately opened model or permission picker owns focus.
              const focus = document.activeElement
              if (focus && focus !== document.body && !(event.target as HTMLElement).contains(focus))
                return
              const editor = input()
              if (editor?.closest('.pane.active:not([inert])')) editor.focus({ preventScroll: true })
            }}
          >
            <DraftChoices model={m} page={page} configure={configure} />
            {!programs.length && (
              <Menu.Item onSelect={manage}>
                添加 Agent
                <ChevronRight className="end" />
              </Menu.Item>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
  )
  const greeting = noAgent ? (
    <AgentGuide m={m} />
  ) : (
    <>
      {!waiting && current && (!page.projectId || project) && (
        <DraftGreeting
          kind={current.kind}
          project={project?.name || page.projectName}
          location={
            project
              ? [
                  project.device
                    ? m.stations.list.find((d) => d.id === project.device)?.name
                    : m.servers.name(slotOf(project.id)),
                  project.path,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
        />
      )}
      {!waiting && (!current || (page.projectId && !project)) && (
        <DraftGreeting
          kind={page.kind || 'custom'}
          message={
            page.projectId && !project
              ? '工作区未连接'
              : signedOut
                ? 'Agent 尚未登录'
                : offline
                  ? 'Agent 未连接'
                  : '请选择 Agent'
          }
        >
          {reconnect ? (
            <button
              className="secondary"
              disabled={m.servers.loading.includes(slot!)}
              data-hint={m.servers.name(slot!)}
              onClick={() =>
                void m.servers.connect(slot!).catch((e) => note(String(e).replace(/^Error: /, '')))
              }
            >
              {m.servers.loading.includes(slot!) ? '连接中…' : '重新连接'}
            </button>
          ) : (
            <button className="secondary" onClick={inspect}>
              {signedOut ? '授权' : '设备管理'}
            </button>
          )}
        </DraftGreeting>
      )}
    </>
  )
  const editor: Partial<ComponentProps<typeof Editor>> = {
    cached: true,
    hasModels: !!models?.length,
    discover:
      current &&
      ((mode === 'acp' && !controls?.fields.length) ||
        (mode === 'codex' && !cache.settings && !!menuState))
        ? {
            pending: menuState === 'loading',
            retry: () => void discoverMenu(m.profile.account, current, true),
          }
        : undefined,
    agent: agentTitle(current?.kind || page.kind || 'custom'),
    ready: rooms.restored && (!waiting || mode !== 'terminal'),
    disconnected: offline,
    busy: !!r.launch,
    canSend: !!((ready || r.launch) && valid && current && (!page.projectId || project)),
    send: () => send(),
    update: (v, kind, selection) => {
      rooms.edit(r, v, kind, selection)
      r.notice = ''
    },
    choices: cache.commands,
    skills: cache.skills,
    query:
      mode === 'codex' && current && !cache.skills
        ? () =>
            void queryWorkspace(scope, current, project).catch(() =>
              note('暂时无法读取此工作区的技能，请重新打开添加菜单'),
            )
        : undefined,
    goal:
      mode === 'codex' && cache.caps?.goal
        ? {
            draft: true,
            objective: r.draftGoal,
            write: (cmd) => {
              rooms.setDraftGoal(typeof cmd.objective === 'string' ? cmd.objective : undefined)
              note('')
            },
          }
        : undefined,
    useImages: imageInput,
    workspace:
      current && mode !== 'terminal'
        ? folderSource(
            m,
            page.projectId,
            slot ?? '',
            current.type === 'device' ? current.device.id : undefined,
            current.type === 'server' ? current.instance : undefined,
          )
        : undefined,
    descriptions: cache.descriptions,
    settings,
    controls,
    chooseControl: (field, value) => m.updatePage(id, { fields: { ...fields, [field]: value } }),
    configure: (settings) => m.updatePage(id, selectedOptions(settings)),
    picturesOnly: mode === 'acp' && !cache.caps?.files,
    add: attachments
      ? (list) => note(addFiles(rooms, r, list, mode !== 'acp' || !!cache.caps?.files, imageInput) || '')
      : undefined,
  }
  return {
    stamp: noAgent ? null : stamp,
    noAgent,
    greeting,
    editor,
    menu,
    send,
    ready: ready && !!current,
    waiting,
    terminal: mode === 'terminal',
  }
}

function AgentGuide({ m }: { m: Model }) {
  const local = m.localDevice
  const servers = m.servers.list.filter((s) => !s.c.station)
  const pending = !m.stations.snapshot || m.servers.loading.length > 0
  if (pending) return <DraftGreeting kind="custom" message="正在连接设备…" />
  const offline = m.servers.saved.find(
    (s) => !s.station && !m.servers.get(s.id) && s.details?.agents.length,
  )
  if (offline && !servers.length)
    return (
      <DraftGreeting kind="custom" message="设备未连接">
        <button
          className="secondary"
          onClick={() => void m.servers.connect(offline.id).catch((e) => m.setToast(String(e)))}
        >
          重新连接
        </button>
      </DraftGreeting>
    )
  const inactive = servers.flatMap((s) =>
    serverPrograms(s.c)
      .filter(
        (p) => p.signedOut || (p.instance && m.agentLogins[serverChoice(s.id, p.instance)] === false),
      )
      .map((p) => ({ s, p })),
  )[0]
  if (inactive)
    return (
      <DraftGreeting kind={inactive.p.kind} message={inactive.p.name + ' 尚未登录'}>
        <button
          className="secondary"
          onClick={() => m.showDevice({ kind: 'server', id: inactive.s.id })}
        >
          查看授权
        </button>
      </DraftGreeting>
    )
  const own = m.stations.snapshot?.local.agents.find(
    (a) => m.agentLogins[deviceChoice(local.id, a.key)] === false,
  )
  if (own)
    return (
      <DraftGreeting kind={own.kind} message={own.name + ' 尚未登录'}>
        <button className="secondary" onClick={() => m.showDevice({ kind: 'device', id: local.id })}>
          查看授权
        </button>
      </DraftGreeting>
    )
  const addHere = () => m.addProgram('device', local.id)
  const label = (
    <>
      <Plus size={15} />
      添加 Agent
    </>
  )
  return (
    <DraftGreeting kind="custom" message="添加 Agent 以开始对话">
      {!servers.length ? (
        <button className="secondary" onClick={addHere}>
          {label}
        </button>
      ) : (
        <Menu.Root modal={false}>
          <Menu.Trigger className="secondary">{label}</Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="menu" sideOffset={6} collisionPadding={10}>
              <Menu.Item onSelect={addHere}>本机</Menu.Item>
              {servers.map((s) => (
                <Menu.Item key={s.id} onSelect={() => m.addProgram('server', s.id)}>
                  {m.servers.name(s.id)}
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
    </DraftGreeting>
  )
}

function DraftChoices({
  model,
  page,
  configure,
}: {
  model: Model
  page: ComposePage
  configure: (key: string) => void
}) {
  const project = model.profile.projects.find((p) => p.id === page.projectId)
  return programItems(agentGroups(model, project), page.choice, configure)
}

function DraftGreeting({
  kind,
  project,
  location,
  message,
  children,
}: {
  message?: string
  children?: React.ReactNode
  kind: AgentKind
  project?: string
  location?: string
}) {
  const icon =
    kind === 'custom'
      ? '/panetide.svg'
      : '/agents/' + kind + (kind === 'opencode' ? '' : '-color') + '.svg'
  return (
    <div className="draft-greeting">
      {kind === 'codex' ? (
        <svg
          className="draft-glyph"
          aria-hidden="true"
          viewBox="0 0 48 48"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.65}
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M14.2 10.6C16.7 2.5 25-0.3 31.8 5.1 40 4.7 46.1 12 43.9 20.2c5.2 6.7 1.6 16.4-6.7 18.4-2.7 7.8-12.1 10-18.3 4.6C10.6 45 4 38.1 5.2 30c-6.8-6.3-2.8-17.7 5.3-19.1 1.3-.3 2.5-.3 3.7-.3Z" />
          <path strokeWidth={3.2} d="m13 17.7 3.5 6.2-3.5 6.2m12 0h9" />
        </svg>
      ) : (
        <span
          aria-hidden="true"
          className="draft-glyph"
          style={{ maskImage: 'url(' + icon + ')', WebkitMaskImage: 'url(' + icon + ')' }}
        />
      )}
      <h2>
        {message ||
          (project ? (
            <>
              你想让我们在 <span data-hint={location}>{project}</span> 中构建什么？
            </>
          ) : (
            '我们要构建什么？'
          ))}
      </h2>
      {children}
    </div>
  )
}
