import { createPortal } from 'react-dom'
import { AgentSlot } from '../PaneFrame'
import { ControlContext } from './ControlCard'
import { RevisionContext } from './Revision'
import type { Letter } from './delivery'
import { CatalogContext, useModelImages } from '../catalog'
import { AgentDirectory } from './Agents'
import type { ComposePage } from '../newChat'
import { useCompose } from '../ComposePane'
import { useThreadFind } from './Find'
import { MessageNavigation } from './MessageNavigation'
import { WorkStatus, PersistentStatus } from './WorkStatus'
import { ChatAgent, WorkspaceOffline, executionLocation } from '../ChatAgent'
import { InlineError } from '../Feedback'
import { ChatView, Folds } from './viewState'
import { useReading } from './reading'
import { useMemo, useContext, useEffect, useReducer, useLayoutEffect, useRef } from 'react'
import { LockKeyhole } from 'lucide-react'
import { Editor } from './Editor'
import { DraftGoal } from './AddMenu'
import { folderSource } from './context'
import { AwaitingApproval, Timeline } from './Timeline'
import { Attachments, addFiles, PendingMessage } from './PendingMessage'
import { type PendingFile } from '../drafts'
import { slotOf, local } from '../routes'
import type { Chat } from '../types'
import type { Model } from '../useWorkspace'
import { ApprovalDeck } from './Approval'
import { Rooms, type Room, temporary, type Packet, type Command } from './room'
import { SelectionTools, Quoted } from './Quote'
import { SessionDetails } from './SessionDetails'
import { Queue } from './Queue'

function TranscriptFrame({ room, children }: { room: Room; children: () => React.ReactNode }) {
  const [, paint] = useReducer((v) => v + 1, 0)
  useLayoutEffect(() => {
    let frame = 0,
      delay = 0
    const flush = () => {
      if (delay) clearTimeout(delay)
      delay = 0
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          paint()
        })
    }
    room.repaint = () => {
      if (room.awayFromTail && !room.follow) {
        if (!delay) delay = window.setTimeout(flush, 100)
      } else flush()
    }
    return () => {
      clearTimeout(delay)
      cancelAnimationFrame(frame)
      room.repaint = undefined
    }
  }, [room])
  return children()
}
type ViewProps = {
  page?: ComposePage
  saveSelection: () => void
  visible: boolean
  foreground: boolean
  memory: ChatView
  rooms: Rooms
  room: Room
  id: string
  agent: string
  model: Model
  chat: Chat
  blocked: boolean
  external: string
  disabled?: boolean
  write: (cmd: Command) => void
  sendEdit: (room: Room, row: Letter, cmd: Command) => void
  retry: () => void
  startSide: (m?: Letter) => void
  querySkills: (room: Room) => void
  goal?: Packet
}
export function RoomView({
  page,
  saveSelection,
  visible,
  foreground,
  memory,
  rooms,
  room: r,
  id,
  agent,
  model,
  chat,
  blocked,
  external,
  write,
  sendEdit,
  retry,
  startSide,
  querySkills,
  goal,
}: ViewProps) {
  const slotNode = useContext(AgentSlot)
  const side = r !== rooms.main
  const execution =
    r.approvals.size || r.issue || r.modelWait || rooms.main.transport === 4
      ? executionLocation(model, chat)
      : undefined
  const tools = temporary(r.key) ? rooms.main : r
  const origin =
    !side && chat.branch
      ? model.profile.chats.find((h) => h.id === local(slotOf(id), chat.branch!.source) && !h.archived)
      : undefined
  const log = useRef<HTMLDivElement>(null)
  const find = useThreadFind(log, r.transcript.blocks, foreground && model.active === id, side, r.key)
  const target = model.searchState.current.target
  const paging = useRef({ key: '', count: 0 })
  useEffect(() => {
    if (
      !side &&
      target &&
      target.chat === id &&
      foreground &&
      model.active === id &&
      find.locate(target)
    ) {
      model.searchState.current.target = undefined
      r.follow = false
    } else if (
      !side &&
      target?.chat === id &&
      foreground &&
      model.active === id &&
      r.loaded &&
      !r.busy &&
      !r.fetching
    ) {
      const key = target.message + target.snippet
      if (paging.current.key !== key) paging.current = { key, count: 0 }
      if (r.more && paging.current.count++ < 4) {
        r.fetching = true
        write({ op: 'older' })
      } else {
        model.searchState.current.target = undefined
        model.setToast('当前记录中未找到这条消息')
      }
    }
  })
  const folds = useMemo(() => ({ view: memory, room: r.key, hit: find.hit }), [memory, r.key, find.hit])
  const root = useRef<HTMLDivElement>(null)
  const compose = useCompose(model, page, rooms, root, foreground)
  const catalog = useContext(CatalogContext)
  const update = (v: string, kind?: string, selection?: [number, number]) =>
    rooms.edit(r, v, kind, selection)
  const save = (files: PendingFile[]) => rooms.attach(r, files)
  const entries = r.transcript.blocks
  const launch = r.launch
  const preview = launch ?? r.standby
  const caps = preview?.caps ?? r.caps
  const imageModel = useModelImages(catalog, r.settings?.model)
  const imageInput = !!caps.images && (!!preview || !r.settings || imageModel)
  const launching = !!launch
  const waitingTerminal = !!(compose?.terminal && compose.waiting)
  const transport = rooms.main.transport
  const locked = r.locked || rooms.main.locked || !!external?.includes('正在使用')
  const ready = rooms.restored && !external && !locked
  const forkTurn =
    locked && !side && r.caps.fork
      ? [...entries].reverse().find((b) => b.completed)?.completed
      : undefined
  const available =
    ready &&
    !launching &&
    !blocked &&
    (r.loaded || !!r.standby) &&
    !r.settings?.applying &&
    !r.controls?.saving
  const last = entries.at(-1)
  // Only a completed plan item in an active Plan turn is actionable.
  // Progress checklists, historical replays and other agents never opt in.
  const planTurn =
    r.settings?.mode === 'plan' &&
    r.settings.modes?.some((m) => m.value === 'default') &&
    last?.completed &&
    last.completed === r.lastDone &&
    last.completed !== r.dismissedPlan &&
    last.items.some((e) => e.kind === 'plan' && !e.id.startsWith('plan:') && e.text.trim())
      ? last.completed
      : undefined
  const canWake =
    !page &&
    !preview &&
    ready &&
    !r.busy &&
    !r.wakeLetter &&
    !r.delivery.rows.length &&
    !model.saved.disconnected.includes(id) &&
    (!r.loaded || !!transport) &&
    !!(r.everLoaded || entries.length || r.modelWait || (side && temporary(r.key))) &&
    !(chat.linkedWorkspace && !chat.workspace)
  const canSend =
    (available || canWake || (launching && ready && !blocked)) &&
    !r.wakeLetter &&
    !r.editing &&
    !r.stopping &&
    !r.retrying &&
    !r.waiting &&
    (!r.busy || !r.caps.steer || !!r.turn) &&
    !r.files.some((f) => f.missing) &&
    (r.hasText || !!r.files.length || !!r.refs.length)
  const canSteer = !!((launching && caps.steer) || (r.busy && r.caps.steer && r.turn && !r.waiting))
  // Request just once for a live completion. Replaying history or returning
  // from a hidden tab must not spend another model request.
  const eligible = foreground && available && r.canPredict
  const turn = r.predictionTurn
  useEffect(() => {
    if (!turn) return
    if (!eligible) {
      r.dismissPrediction()
      return
    }
    let sent = false
    const cancel = () => {
      clearTimeout(timer)
      if (sent && !r.prediction) write({ op: 'cancelPrediction', turnId: turn })
      sent = false
      if (r.predictionTurn === turn) r.dismissPrediction()
    }
    const blur = () => {
      cancel()
      rooms.redraw()
    }
    const timer = window.setTimeout(() => {
      if (
        r.predictionTurn !== turn ||
        !r.canPredict ||
        r.prediction ||
        !document.hasFocus() ||
        !r.log?.clientHeight
      )
        return
      sent = true
      write({ op: 'predict', turnId: turn })
    }, 280)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('blur', blur)
      cancel()
    }
  }, [r, turn, eligible])
  const note = (v: string) => {
    r.notice = v
    rooms.redraw()
  }
  useLayoutEffect(() => {
    const el = log.current!
    if (side && temporary(r.key)) root.current?.querySelector('textarea')?.focus({ preventScroll: true })
    r.log = el
    return () => {
      r.log = null
    }
  }, [r])
  useReading(log, r, memory, visible)
  function add(list: FileList | File[]) {
    if (!ready || !list.length) return
    const problem = addFiles(rooms, r, list, !!caps.files, imageInput)
    if (problem) note(problem)
  }
  function wake() {
    r.requested = true
    if (r.modelWait === 'unavailable') {
      r.modelWait = 'loading'
      write({ op: 'retryModels' })
    } else if (
      transport ||
      (r.phase !== 'opening' && !model.servers.loading.includes(slotOf(id))) ||
      r.modelWait === 'restart'
    )
      retry()
    rooms.redraw()
  }
  function submit() {
    if (canWake && canSend) {
      if (chat.workspace && !model.workspaceOnline(chat.workspace) && model.servers.get(slotOf(id)))
        return note('请先连接工作区设备')
      if (r.files.some((f) => (f.image ? !imageInput : !caps.files)))
        return note('请确认当前模型支持所选附件')
      r.wakeLetter = rooms.enqueue(r)
      if (!r.wakeLetter) return
      r.follow = true
      wake()
      return
    }
    if (
      !canSend ||
      r.waiting ||
      r.retrying ||
      r.locked ||
      (!preview && !r.loaded) ||
      (r.busy && r.caps.steer && !r.turn)
    )
      return
    if (!imageInput && r.files.some((f) => f.image)) return note('当前模型不支持图片，请切换模型')
    if (r.files.some((f) => !(f.image ? caps.images : caps.files)))
      return note('当前 Agent 不支持此附件')
    if (r.standby) rooms.beginLaunch(r.standby)
    else rooms.enqueue(r, r.busy && r.caps.steer ? r.turn : undefined)
    r.notice = ''
    if (!r.busy && !launching) {
      r.placePrompt = !!r.transcript.size
      r.follow = true
      memory.position(r.key)
    }

    root.current?.querySelector('textarea')?.focus()
  }
  function quote(text: string, source: string) {
    rooms.quote(r, text, source)
    root.current?.querySelector('textarea')?.focus({ preventScroll: true })
  }
  const canRevise =
    !!r.caps.edit &&
    available &&
    !r.busy &&
    !r.waiting &&
    !r.fetching &&
    !r.retrying &&
    !r.delivery.rows.length &&
    !r.sending
  const revise = useRef(sendEdit)
  revise.current = sendEdit
  const revision = useMemo<React.ContextType<typeof RevisionContext>>(
    () => ({
      enabled: canRevise,
      images: imageInput,
      files: !!r.caps.files,
      draft: r.editing,
      begin(item) {
        const head = r.transcript.blocks.at(-1)?.id
        if (!head || !canRevise || !item.turnId || r.editing) return
        r.editing = {
          item: item.id,
          text: item.text,
          head,
          files: [],
          follow: r.follow,
          later: head !== item.turnId || r.transcript.questions.at(-1) !== item.id,
        }
        r.dismissPrediction()
        r.follow = false
        rooms.redraw()
      },
      close() {
        if (r.editing?.request) return
        if (r.editing?.follow && !r.awayFromTail) r.follow = true
        r.editing = undefined
        rooms.redraw()
      },
      send(item) {
        const draft = r.editing
        if (!canRevise || !draft || draft.request || draft.item !== item.id || !item.turnId || r.busy)
          return
        if (r.transcript.blocks.at(-1)?.id !== draft.head) {
          r.editing = { ...draft, error: '对话已变化，请重新打开后编辑' }
          rooms.redraw()
          return
        }
        const row = r.delivery.beginRevision(draft.text, draft.files)
        if (!row) return
        r.editing = { ...draft, request: row.id, error: undefined }
        rooms.redraw()
        revise.current(r, row, {
          op: 'edit',
          beforeTurnId: item.turnId,
          itemId: item.id,
          expectedHead: draft.head,
          confirmed: draft.later,
          dropImages: !!draft.dropImages,
          preserveTitle: !side && !!(chat.customName || chat.imported || chat.branch),
        })
      },
    }),
    [
      r,
      canRevise,
      r.editing,
      rooms,
      r.caps.files,
      imageInput,
      side,
      chat.customName,
      chat.imported,
      chat.branch,
    ],
  )
  function stop() {
    if (r.launch) {
      if (!r.launch.dispatched) {
        rooms.cancelLaunch('', !page && !r.loaded)
        if (!page && !r.standby) model.finishLaunch(id)
      } else {
        r.stopping = true
        r.delivery.pause()
        rooms.redraw()
      }
      return
    }
    if (transport || !r.busy || r.stopping) return
    r.stopping = true
    r.delivery.pause()
    rooms.redraw()
    write({ op: 'stop', expectedTurnId: r.turn })
  }
  const inlineError = r.startupError && !!r.notice
  const empty = !inlineError && !page && !entries.length && r.phase === 'closed'
  const slot = slotOf(id)
  const offline = !side && !page && !model.servers.get(slot) && !model.saved.disconnected.includes(id)
  const opening = offline && model.servers.loading.includes(slot)
  const issue = offline && model.servers.errors[slot]
  const auth = issue && issue.includes('需要验证')
  const resuming =
    !page &&
    !preview &&
    !waitingTerminal &&
    !locked &&
    !inlineError &&
    (opening || r.phase === 'opening') &&
    transport < 4 &&
    (!r.modelWait || r.modelWait === 'loading')
  const silent = r.quietIdle && !model.saved.disconnected.includes(id)
  const reason =
    resuming || (silent && (issue || r.issue || r.notice === '设备连接已断开'))
      ? ''
      : auth
        ? '需要验证身份'
        : issue || r.notice
  const inTranscript = inlineError || (!empty && r.phase === 'closed' && !!r.issue)
  const notice = reason && !locked && (
    <InlineError
      message={reason}
      quiet={!!r.issue || reason === '已关闭连接' || !!auth}
      className={'thread-state pt-notice' + (empty ? ' pt-empty-error' : '')}
      details={
        r.issue &&
        r.phase === 'closed' && (
          <SessionDetails
            issue={r.issue}
            agent={agent}
            device={execution?.host || ''}
            reason={r.notice}
          />
        )
      }
    >
      {r.needsSetup && (
        <button
          onClick={() => {
            const station = model.servers.get(slotOf(id))?.c.station
            model.showDevice(
              station ? { kind: 'device', id: station.device } : { kind: 'server', id: slotOf(id) },
            )
          }}
        >
          管理 Agent
        </button>
      )}
      {r.phase === 'closed' && !opening && (
        <button onClick={retry}>
          {auth ? '继续连接' : issue || r.issue?.code === 81 ? '重试' : '重新连接'}
        </button>
      )}
      {issue && !opening && !auth && (
        <button onClick={() => model.showDevice({ kind: 'server', id: slot })}>查看详情</button>
      )}
      {inlineError && compose?.editor.canSend && <button onClick={() => compose.send()}>重试</button>}
    </InlineError>
  )
  return (
    <div className={side ? 'thread-companion' : 'thread-main'} data-room={r.key}>
      {!side &&
        slotNode &&
        createPortal(compose ? compose.stamp : <ChatAgent m={model} chat={chat} />, slotNode)}
      {!side && !compose && <WorkspaceOffline m={model} chat={chat} />}
      <div className="pt-reading">
        {find.bar}
        <div
          ref={log}
          className="thread-log"
          data-with-history={entries.length > 0 || undefined}
          data-streaming={
            (r.busy && !transport && !r.stopping && !r.retrying && !r.approvals.size) || undefined
          }
        >
          <TranscriptFrame room={r}>
            {() => (
              <>
                <MessageNavigation
                  room={r}
                  memory={memory}
                  log={log}
                  ids={r.transcript.questions}
                  editing={r.editing?.item}
                />
                <div className="thread-column">
                  {origin && (
                    <button className="pt-source" onClick={() => model.select(origin.id)}>
                      分支自「{origin.name}」
                    </button>
                  )}
                  {r.more && (
                    <button
                      className="thread-state"
                      disabled={r.fetching || !r.loaded}
                      onClick={() => {
                        r.fetching = true
                        rooms.redraw()
                        write({ op: 'older' })
                      }}
                    >
                      查看更早的消息
                    </button>
                  )}
                  <Folds.Provider value={folds}>
                    <AgentDirectory.Provider value={r.agents}>
                      <RevisionContext.Provider value={revision}>
                        <AwaitingApproval.Provider value={r.awaitingTools}>
                          <ControlContext.Provider
                            value={{
                              visible: visible && foreground,
                              paused: !!transport || r.stopping || !!r.approvals.size || !!r.retrying,
                              stop,
                              title: r.activityTitle,
                            }}
                          >
                            <Timeline
                              quote={quote}
                              more={r.more}
                              fork={
                                !side && r.caps.fork && !blocked && r.loaded
                                  ? (turn, text) => void model.fork(id, turn, text)
                                  : undefined
                              }
                              entries={r.transcript.blocks}
                              inspect={(id) => write({ op: 'inspect', id })}
                              append={(v) => update([r.text, v].filter(Boolean).join('\n'))}
                            />
                          </ControlContext.Provider>
                        </AwaitingApproval.Provider>
                      </RevisionContext.Provider>
                    </AgentDirectory.Provider>
                  </Folds.Provider>
                  {inTranscript && notice}
                  {r.wakeLetter ? (
                    <PendingMessage item={r.wakeLetter} />
                  ) : waitingTerminal ? (
                    <PendingMessage item={r} />
                  ) : launch && !r.sending && !entries.length ? (
                    <PendingMessage item={launch.letter} />
                  ) : (
                    r.sending && (
                      <PendingMessage
                        item={r.sending}
                        label={
                          launching || r.progress.startsWith('正在上传')
                            ? undefined
                            : r.delivery.pending
                              ? r.progress
                              : '已发送'
                        }
                      />
                    )
                  )}
                  <WorkStatus
                    room={r}
                    agent={agent}
                    starting={launching || waitingTerminal}
                    resuming={resuming}
                    transport={transport}
                    device={execution?.host || ''}
                    retry={retry}
                    retryModels={() => write({ op: 'retryModels' })}
                  />
                </div>
              </>
            )}
          </TranscriptFrame>
          <div className="pt-response-space" aria-hidden />
        </div>
        {!inlineError && compose?.greeting}
        {empty && notice}
      </div>
      <SelectionTools log={log} quote={quote} />
      {r.approvals.size > 0 && (
        <ApprovalDeck
          requests={r.approvals}
          attempt={r.attempt}
          origin={agent}
          host={execution?.local ? undefined : execution?.host}
          cwd={execution?.target ? chat.cwd : (chat.workspace?.path ?? chat.cwd)}
          workspace={
            execution?.target && chat.workspace
              ? execution.target + ' · ' + chat.workspace.path
              : undefined
          }
          blocked={blocked}
          paused={transport > 0}
          submit={(data) => write({ op: 'decide', ...data })}
        />
      )}
      {planTurn && !r.approvals.size && !r.busy && !r.delivery.rows.length && r.loaded && !locked && (
        <div className="thread-column thread-approvals">
          <section className="thread-approval plan-confirm">
            <div className="approval-body">
              <div className="approval-title">按此计划执行吗？</div>
            </div>
            <div className="pt-decisions">
              <button
                disabled={!available}
                onClick={() => {
                  r.dismissedPlan = planTurn
                  root.current?.querySelector('textarea')?.focus()
                  rooms.redraw()
                }}
              >
                继续调整
              </button>
              <button
                data-primary
                disabled={!available || !!r.editing}
                onClick={() => {
                  if (!r.settings || r.settings.applying || r.lastDone !== planTurn) return
                  r.planRequest = planTurn
                  r.settings = { ...r.settings, applying: true }
                  write({ op: 'configure', field: 'mode', value: 'default' })
                  rooms.redraw()
                }}
              >
                执行计划
              </button>
            </div>
          </section>
        </div>
      )}
      {!compose?.noAgent && (
        <div className="thread-column thread-foot">
          {!goal && !r.key && r.draftGoal && (
            <DraftGoal rooms={rooms} disabled={launching || !!r.delivery.pending} />
          )}
          {goal && (
            <div className="thread-goal">
              <span title={goal.objective}>目标 · {goal.objective}</span>
              {goal.seconds != null && (
                <time title="目标累计用时">
                  {Math.floor(goal.seconds / 60)} 分 {goal.seconds % 60} 秒
                </time>
              )}
            </div>
          )}
          {external && !locked && !resuming && (
            <div className="thread-state" role="status">
              {external}
            </div>
          )}
          {!empty && !inTranscript && notice}
          {locked && r.phase !== 'opening' ? (
            <section className="pt-lock" role="status">
              <LockKeyhole size={17} />
              <div>
                <strong>已在另一个应用中打开</strong>
                <p>请先在另一个应用中关闭此对话。</p>
              </div>
              <footer>
                <button onClick={retry}>重试</button>
                {forkTurn && <button onClick={() => void model.fork(id, forkTurn)}>创建聊天分支</button>}
              </footer>
            </section>
          ) : (
            <>
              <Queue
                delivery={r.delivery}
                moveSide={!side && r.caps.sideChat && available ? startSide : undefined}
                steerTurn={canSteer && !launching && !r.stopping && !r.retrying ? r.turn : undefined}
                exclude={launch?.letter ?? r.wakeLetter}
                resume={
                  compose?.send ??
                  (r.standby ? (letter) => rooms.beginLaunch(r.standby!, letter) : undefined)
                }
                enabled={compose?.ready ?? (available && !r.waiting)}
              />
              {visible &&
                r.busy &&
                r.started != null &&
                !r.retrying &&
                !r.approvals.size &&
                (r.settings?.effort === 'persistent' ||
                  r.controls?.fields.some((f) => f.field === 'effort' && f.value === 'persistent')) && (
                  <PersistentStatus key={r.turn} started={r.started} />
                )}
              <div
                ref={root}
                className="pt-compose-wrap"
                onPointerDownCapture={(e) => {
                  if (canWake && (e.target as HTMLElement).closest('button:disabled:not(.thread-send)'))
                    wake()
                }}
              >
                <CatalogContext.Provider value={compose?.menu ?? preview?.menu ?? catalog}>
                  <Editor
                    room={r}
                    book={rooms}
                    id={id}
                    side={side}
                    agent={agent}
                    model={model}
                    prompts={() => r.transcript.prompts()}
                    value={waitingTerminal ? '' : r.text}
                    update={update}
                    ready={ready}
                    disconnected={!!transport || (!launching && (!r.loaded || !rooms.main.loaded))}
                    steer={canSteer}
                    busy={launching || r.busy}
                    canSend={canSend}
                    send={() => submit()}
                    stop={stop}
                    settings={preview?.settings ?? r.settings}
                    controls={
                      preview?.controls ??
                      (r.modelWait && r.previousControls ? r.previousControls : r.controls) ??
                      r.previousControls
                    }
                    chooseControl={(field, value) => {
                      if (r.controls) r.controls = { ...r.controls, saving: true }
                      note('')
                      write({ op: 'configure', field, value })
                    }}
                    usage={r.usage}
                    configure={(s) => {
                      if (s.model !== r.settings?.model) r.usage = undefined
                      if ((s.policy || s.selectedMode) && !temporary(r.key)) {
                        if (r.settings) r.settings = { ...r.settings, applying: true }
                        write(
                          s.policy
                            ? { op: 'permission', access: s.policy }
                            : { op: 'configure', field: 'mode', value: s.selectedMode },
                        )
                      } else {
                        r.settings = s
                        if (!side) saveSelection()
                      }
                      rooms.redraw()
                    }}
                    add={caps.files || imageInput ? add : undefined}
                    picturesOnly={!caps.files}
                    useImages={imageInput}
                    workspace={
                      caps.files
                        ? folderSource(
                            model,
                            chat.projectId,
                            slotOf(id),
                            model.servers.get(slotOf(id))?.c.station?.device,
                            chat.instance,
                          )
                        : undefined
                    }
                    refs={r.refs}
                    reference={(refs) => rooms.reference(r, refs)}
                    skills={tools.skills}
                    goal={
                      !r.key && r.caps.goal
                        ? { objective: goal?.objective, status: goal?.status, write }
                        : undefined
                    }
                    prediction={eligible ? r.prediction : undefined}
                    choices={tools.commands}
                    descriptions={tools.descriptions}
                    query={tools.caps.skills && !tools.commands ? () => querySkills(tools) : undefined}
                    commands={{
                      ...(r.caps.sideChat ? { '/side': startSide } : {}),
                      ...(r.busy ? { '/stop': stop } : {}),
                    }}
                    {...compose?.editor}
                  >
                    {r.quote && (
                      <Quoted
                        key={r.source}
                        text={r.quote}
                        source={r.source}
                        log={log}
                        clear={() => rooms.quote(r)}
                      />
                    )}
                    <Attachments files={waitingTerminal ? [] : r.files} save={save} />
                  </Editor>
                </CatalogContext.Provider>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
