import { draftControls } from './defaults'
import { transferOf, runtimeId } from './continuation'
import { historyPage } from './library'
import { TurnLog } from './turnLog'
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
import { useState, useMemo, useContext, useEffect, useReducer, useLayoutEffect, useRef } from 'react'
import { Editor } from './Editor'
import { DraftGoal, Folders } from './AddMenu'
import { folderSource, attachRef, type FolderSource } from './context'
import { LinkSource } from './MessageLink'
import { childPath, windowsPath } from '../devicePath'
import { AwaitingApproval, Timeline, ProviderChange } from './Timeline'
import { Attachments, addFiles, PendingMessage } from './PendingMessage'
import { type PendingFile, originalInput } from '../drafts'
import { slotOf, local, raw, wireSlot } from '../routes'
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
  const slot = slotOf(runtimeId(chat))
  const linkSource = useContext(LinkSource)
  const [browse, openFolder] = useState<FolderSource>()
  const links = useMemo(
    () => ({
      ...linkSource,
      browse: (path: string) => {
        const ws = chat.workspace
        if (ws && !model.workspaceOnline(ws)) return
        const device =
          ws?.kind === 'device' ? ws.id : ws ? undefined : model.servers.get(slot)?.c.station?.device
        const host = ws?.kind === 'server' ? (ws.id === wireSlot('') ? '' : ws.id) : slot
        const cwd = ws?.path || chat.cwd
        const initial =
          path.startsWith('/') || windowsPath(path) || path.startsWith('~/')
            ? path
            : cwd
              ? childPath(cwd, path)
              : undefined
        if (initial) openFolder({ slot: host, device, initial, workspace: !!ws })
      },
    }),
    [linkSource, chat.workspace, chat.cwd, slot, model.servers.list, model.stations.list],
  )
  const execution =
    r.approvals.size || r.issue || r.modelWait || rooms.main.transport === 4
      ? executionLocation(model, chat)
      : undefined
  const tools = temporary(r.key) ? rooms.main : r
  const source = transferOf(chat)?.source
  const origin =
    source && !side
      ? model.profile.chats.find((h) => raw(h.id) === source && !h.archived)
      : !side && chat.branch
        ? model.profile.chats.find((h) => h.id === local(slotOf(id), chat.branch!.source) && !h.archived)
        : undefined
  const log = useRef<HTMLDivElement>(null)
  const search = model.searchState.current.target
  const target = search?.chat === id && (search.room || '') === r.key ? search : undefined
  const pagedDisk =
    (!r.loaded || r.resumeOnly || r.previewOnly || r.continuing || r.keepHistory) && r.diskBefore != null
  const find = useThreadFind(
    log,
    r.transcript.blocks,
    foreground && model.active === id,
    side,
    r.key,
    chat,
    !!(pagedDisk || r.more),
    (message, snippet, query, occurrence, turn) => {
      const request = { chat: id, room: r.key, message, snippet, query, occurrence, turn }
      model.searchState.current.target = request
      rooms.redraw()
      return () => {
        if (model.searchState.current.target === request) model.searchState.current.target = undefined
      }
    },
    r.caps.occurrences && r.loaded && !r.locked
      ? (query, accept) => {
          const requestId = crypto.randomUUID()
          r.search = { id: requestId, accept }
          write({ op: 'find', query, requestId })
          return () => {
            if (r.search?.id === requestId) {
              r.search = undefined
              if (r.loaded) write({ op: 'find' })
            }
          }
        }
      : undefined,
  )
  const older = () => {
    if (r.fetching) return
    r.fetching = true
    rooms.redraw()
    if (!pagedDisk) {
      // Use an already-complete journal when the same Codex turn exists
      // there. An incomplete, stale or unavailable page falls back to native.
      const anchor = r.transcript.blocks[0]?.id
      if (!anchor || r.acp) return write({ op: 'older' })
      void historyPage(id, r.key, undefined, 30, anchor)
        .catch(() => undefined)
        .then((p) => {
          if (!r.fetching || !r.loaded || r.transcript.blocks[0]?.id !== anchor) return
          if (!p?.complete || !p.turns.length) return write({ op: 'older' })
          if (log.current) r.before = log.current.scrollHeight - log.current.scrollTop
          r.transcript.prepend(new TurnLog(p.turns.flatMap((b) => b.items)))
          r.more = p.before != null
          r.fetching = false
          rooms.redraw()
        })
      return
    }
    void historyPage(id, r.key, r.diskBefore)
      .then((p) => {
        if (r.loaded && !r.resumeOnly && !r.previewOnly && !r.continuing && !r.keepHistory) return
        if (log.current) r.before = log.current.scrollHeight - log.current.scrollTop
        r.transcript.prepend(new TurnLog(p.turns.flatMap((b) => b.items)))
        r.diskBefore = p.before ?? undefined
      })
      .catch(() => {
        r.diskBefore = undefined
        model.setToast('无法读取本机记录')
      })
      .finally(() => {
        r.fetching = false
        rooms.redraw()
      })
  }
  const paging = useRef('')
  useEffect(() => {
    if (target && target.chat === id && foreground && model.active === id && find.locate(target)) {
      model.searchState.current.target = undefined
      r.follow = false
    } else if (
      target?.chat === id &&
      foreground &&
      model.active === id &&
      (r.loaded || pagedDisk || r.previewOnly) &&
      !r.busy &&
      !r.fetching
    ) {
      // Page while the cursor advances. Stop on a stalled read, not page four.
      const key = JSON.stringify([
        target.turn,
        target.message,
        target.snippet,
        r.diskBefore,
        r.transcript.blocks[0]?.id,
        r.transcript.size,
      ])
      if ((pagedDisk || (r.loaded && r.more)) && paging.current !== key) {
        paging.current = key
        older()
      } else {
        paging.current = ''
        model.searchState.current.target = undefined
        model.setToast('当前记录中未找到这条消息')
      }
    }
  })
  const outputWrite = useRef(write)
  outputWrite.current = write
  const canLoadOutput = r.loaded && !r.locked && !rooms.main.transport && !!r.caps.itemOutput
  const loadOutput = useMemo(
    () =>
      canLoadOutput
        ? (e: import('./turnLog').Entry) => r.outputs.read(e, outputWrite.current)
        : undefined,
    [r, canLoadOutput],
  )
  const folds = useMemo(
    () => ({ view: memory, room: r.key, hit: find.hit, output: loadOutput }),
    [memory, r.key, find.hit, loadOutput],
  )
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
  const lease = rooms.main.lease
  const peer = !side && locked && !external && !!lease
  const automatic = peer && (lease === 'idle' || lease === 'busy' || lease === 'closed')
  const ready = rooms.restored && !external && (!locked || peer)
  const owner = rooms.main.leaseDevice
  const ownerName =
    owner &&
    (model.stations.list.find((d) => d.id === owner)?.name ??
      model.servers.get(slot)?.c.profile.devices.find((d) => d.id === owner || d.route === owner)?.name)
  const available =
    ready &&
    !locked &&
    !launching &&
    !blocked &&
    (r.loaded || !!r.standby) &&
    !r.settings?.applying &&
    !r.controls?.saving
  const last = entries.at(-1)
  const previous = last?.items[0]
  const pendingLaunch = launch && !r.sending && (!entries.length || (!launch.dispatched && r.continuing))
  const changing = r.continuing && previous && (previous.runtime || raw(id)) !== raw(runtimeId(chat))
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
    !locked &&
    ready &&
    !r.busy &&
    !r.wakeLetter &&
    !r.delivery.rows.length &&
    !model.saved.disconnected.includes(id) &&
    (!r.loaded || !!transport) &&
    !!(
      r.phase === 'opening' ||
      r.everLoaded ||
      entries.length ||
      r.modelWait ||
      (side && temporary(r.key))
    ) &&
    !(chat.linkedWorkspace && !chat.workspace)
  const configuring =
    ready && !locked && r.loaded && !blocked && (r.settings?.applying || r.controls?.saving)
  const queueDuringRecovery =
    !!transport && r.busy && ready && !locked && !r.launch && !r.delivery.pending
  const canSend =
    !!(
      available ||
      configuring ||
      queueDuringRecovery ||
      canWake ||
      (automatic && ready && !r.delivery.rows.length) ||
      (launching && ready && !blocked)
    ) &&
    !r.wakeLetter &&
    !r.editing &&
    !r.resuming &&
    !r.stopping &&
    !r.retrying &&
    !r.waiting &&
    (!r.busy || !r.caps.steer || !!r.turn) &&
    !r.files.some((f) => f.missing) &&
    (r.hasText || !!r.files.length || !!r.refs.length)
  const canSteer =
    !r.manualCompact && !!((launching && caps.steer) || (r.busy && r.caps.steer && r.turn && !r.waiting))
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
    if (!rooms.restored || !list.length) return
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
      (r.phase !== 'opening' && !model.servers.loading.includes(slot)) ||
      r.modelWait === 'restart'
    )
      retry()
    rooms.redraw()
  }
  function submit() {
    if (queueDuringRecovery && canSend) {
      rooms.enqueue(r, canSteer ? r.turn : undefined)
      if (transport === 4) retry()
      return
    }
    if (automatic && canSend) {
      if (chat.workspace && !model.workspaceOnline(chat.workspace)) return note('请先连接工作区设备')
      r.wakeLetter = rooms.enqueue(r)
      if (!r.wakeLetter) return
      r.follow = true
      r.requested = true
      rooms.redraw()
      return
    }
    if (canWake && canSend) {
      if (chat.workspace && !model.workspaceOnline(chat.workspace) && model.servers.get(slot))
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
    else rooms.enqueue(r, r.busy && canSteer ? r.turn : undefined)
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
    !r.manualCompact &&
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
      async begin(item) {
        const head = r.transcript.blocks.at(-1)?.id
        if (!head || !canRevise || !item.turnId || r.editing) return
        const input = await originalInput(id, item)
        if (r.editing || r.busy || r.transcript.blocks.at(-1)?.id !== head) return
        r.editing = {
          ...input,
          original: input,
          item: item.id,
          head,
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
        if (draft.files.some((f) => f.missing)) return
        const row = r.delivery.beginRevision(draft.text, draft.files, {
          refs: draft.refs,
          quote: draft.quote,
          source: draft.source,
        })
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
    if (!r.busy || r.stopping || locked) return
    if (transport && r.turn) {
      r.stopOnResume = r.turn
      r.stopping = true
      r.delivery.pause()
      rooms.redraw()
      if (transport === 4) retry()
      return
    }
    r.stopping = true
    r.delivery.pause()
    rooms.redraw()
    write({ op: 'stop', expectedTurnId: r.turn })
  }
  const stoppedTurn = last?.items.find((e) => e.kind === 'turnEnd' && e.status === 'interrupted')?.turnId
  const resume =
    stoppedTurn &&
    r.caps.resumeInterrupted &&
    available &&
    !r.nativeBusy &&
    !r.busy &&
    !r.waiting &&
    !r.resuming &&
    !r.editing &&
    !r.delivery.rows.length &&
    !r.nativeQueue.length
      ? () => {
          if (r.resuming || r.busy || r.turn || r.transcript.blocks.at(-1)?.id !== stoppedTurn) return
          r.resuming = true
          rooms.redraw()
          write({ op: 'continue', expectedTurnId: stoppedTurn })
        }
      : undefined
  const read = r.readRevision
  const [armed, arm] = useState<{ turn?: string; top: number; right: number }>()
  const focusedPane = foreground && visible && model.active === id
  useEffect(() => {
    if (!read || !focusedPane || !r.loaded || r.locked) return
    const mark = () => {
      if (!document.hasFocus() || r.readRevision !== read) return
      r.readRevision = undefined
      write({ op: 'markRead', token: read })
    }
    mark()
    if (r.readRevision) {
      window.addEventListener('focus', mark)
      return () => window.removeEventListener('focus', mark)
    }
  }, [read, focusedPane, r.loaded, r.locked])
  useEffect(() => {
    if (!r.busy || !focusedPane || r.waiting || r.stopping || transport) return
    let lastEsc = 0
    let timer = 0
    const clear = () => {
      clearTimeout(timer)
      arm(undefined)
      lastEsc = 0
    }
    const key = (e: KeyboardEvent) => {
      if (
        e.repeat ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        e.altKey ||
        e.metaKey ||
        e.shiftKey ||
        e.ctrlKey ||
        document.querySelector(
          '[role=dialog],[role=menu],.pt-mention,[data-radix-popper-content-wrapper]',
        )
      )
        return clear()
      const focused = document.activeElement?.closest('.thread-main,.thread-companion')
      if (
        focused
          ? !root.current?.closest('.thread-main,.thread-companion')?.isSameNode(focused)
          : side || document.activeElement !== document.body
      )
        return clear()
      const now = performance.now()
      if (lastEsc && now - lastEsc < 2000) {
        e.preventDefault()
        clear()
        stop()
      } else {
        lastEsc = now
        const rect = root.current?.getBoundingClientRect()
        if (rect) arm({ turn: r.turn, top: rect.top - 6, right: innerWidth - rect.right + 5 })
        timer = window.setTimeout(clear, 2000)
      }
    }
    window.addEventListener('keydown', key)
    window.addEventListener('focusin', clear)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('keydown', key)
      clear()
      window.removeEventListener('focusin', clear)
      window.removeEventListener('blur', clear)
    }
  }, [r.busy, r.turn, focusedPane, r.waiting, r.stopping, transport])
  const inlineError = r.startupError && !!r.notice
  const empty = !inlineError && !page && !entries.length && r.phase === 'closed'
  const offline = !side && !page && !model.servers.get(slot) && !model.saved.disconnected.includes(id)
  const opening = offline && model.servers.loading.includes(slot)
  const issue = offline && model.servers.errors[slot]
  const auth = issue && issue.includes('需要验证')
  const claiming = peer && lease === 'claiming'
  const pendingWake = !peer || claiming ? r.wakeLetter : undefined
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
    !side && chat.missingRuntime
      ? '当前 Agent 不可用，请连接所在设备或切换 Agent'
      : resuming || (silent && (issue || r.issue || r.notice.startsWith('设备连接已断开')))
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
            const station = model.servers.get(slot)?.c.station
            model.showDevice(
              station ? { kind: 'device', id: station.device } : { kind: 'server', id: slot },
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
                  {(r.more || pagedDisk) && (
                    <button
                      className="thread-state"
                      disabled={r.fetching || (!r.loaded && !pagedDisk)}
                      onClick={older}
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
                              title: r.activityTitle,
                            }}
                          >
                            <LinkSource.Provider value={links}>
                              <Timeline
                                resume={resume}
                                more={r.more || pagedDisk}
                                fork={
                                  !side && chat.structured && !r.busy
                                    ? (turn, text) => void model.fork(id, turn, text)
                                    : undefined
                                }
                                entries={r.transcript.blocks}
                                inspect={(id) => write({ op: 'inspect', id })}
                                append={(v) => update([r.text, v].filter(Boolean).join('\n'))}
                              />
                            </LinkSource.Provider>
                          </ControlContext.Provider>
                        </AwaitingApproval.Provider>
                      </RevisionContext.Provider>
                    </AgentDirectory.Provider>
                  </Folds.Provider>
                  {inTranscript && notice}
                  {changing && (pendingWake || pendingLaunch || r.sending) && (
                    <ProviderChange agent={agent} />
                  )}
                  {pendingWake ? (
                    <PendingMessage item={pendingWake} />
                  ) : waitingTerminal ? (
                    <PendingMessage item={r} />
                  ) : pendingLaunch ? (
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
                    resuming={resuming || claiming}
                    peer={peer ? lease : undefined}
                    owner={ownerName}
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
      {armed &&
        armed.turn === r.turn &&
        r.busy &&
        !r.stopping &&
        createPortal(
          <span role="status" className="pt-stop-hint" style={{ top: armed.top, right: armed.right }}>
            再次按 Esc 停止
          </span>,
          document.body,
        )}
      {browse && (
        <Folders
          model={model}
          workspace={browse}
          select={(...items) => rooms.reference(r, items.reduce(attachRef, r.refs))}
          close={() => openFolder(undefined)}
        />
      )}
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
              <span data-hint={goal.objective}>目标 · {goal.objective}</span>
              {goal.seconds != null && (
                <time data-hint="目标累计用时">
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
          <Queue
            native={r.nativeQueue}
            editNative={(id, value) => {
              const row = r.nativeQueue.find((item) => item.id === id)
              if (row?.editable) {
                row.revision = value
                rooms.redraw()
              }
            }}
            idle={!r.busy && !r.nativeBusy && !r.delivery.pending}
            change={
              available && !r.waiting && !r.queueRequest && r.queueVersion != null
                ? (id, action, details) => {
                    if (r.queueRequest) return
                    r.queueRequest = crypto.randomUUID()
                    write({
                      op: 'queue',
                      id,
                      action,
                      ...details,
                      version: r.queueVersion,
                      requestId: r.queueRequest,
                    })
                    rooms.redraw()
                  }
                : undefined
            }
            delivery={r.delivery}
            moveSide={!side && r.caps.sideChat && available ? startSide : undefined}
            steerTurn={canSteer && !launching && !r.stopping && !r.retrying ? r.turn : undefined}
            exclude={launch?.letter ?? pendingWake}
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
                ready={rooms.restored}
                disconnected={
                  !!locked ||
                  !!transport ||
                  (!r.standby && !launching && (!r.loaded || !rooms.main.loaded))
                }
                steer={canSteer}
                busy={launching || r.busy}
                canSend={canSend}
                send={() => submit()}
                stop={stop}
                settings={preview?.settings ?? r.displayedSettings}
                controls={preview?.controls ?? r.displayedControls ?? r.previousControls}
                chooseControl={(field, value) => {
                  if (r.standby) {
                    r.standby.controls = draftControls(r.standby.controls, undefined, {
                      [field]: value,
                    }).controls
                    rooms.redraw()
                    return
                  }
                  note('')
                  r.selectConfig(field, value, write)
                  rooms.redraw()
                }}
                usage={r.usage}
                configure={(s) => {
                  if (r.standby) {
                    r.standby.settings = { ...s, changed: true }
                    rooms.redraw()
                    return
                  }
                  if (s.model !== r.settings?.model) r.usage = undefined
                  if (temporary(r.key)) {
                    r.settings = s
                  } else if (s.policy || s.selectedMode) {
                    if (s.policy) r.selectConfig('permission', s.policy, write)
                    else if (s.selectedMode) r.selectConfig('mode', s.selectedMode, write)
                  } else {
                    r.settings = {
                      ...s,
                      access: r.settings?.access,
                      mode: r.settings?.mode,
                      applying: r.settings?.applying,
                    }
                    if (!transport && !locked && r.busy && r.turn && r.caps.stepModel) {
                      r.stepRequest = crypto.randomUUID()
                      write({
                        op: 'stepSettings',
                        expectedTurnId: r.turn,
                        requestId: r.stepRequest,
                        model: s.model,
                        effort: s.effort === 'default' ? undefined : s.effort,
                        tier: s.tier,
                      })
                    }
                    if (!side) saveSelection()
                  }
                  rooms.redraw()
                }}
                add={caps.files || imageInput ? add : undefined}
                picturesOnly={!caps.files}
                useImages={imageInput}
                workspace={
                  chat.structured
                    ? folderSource(
                        model,
                        chat.projectId,
                        slot,
                        model.servers.get(slot)?.c.station?.device,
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
                  ...(r.caps.compact &&
                  available &&
                  !r.manualCompact &&
                  !r.nativeBusy &&
                  !r.busy &&
                  !r.waiting &&
                  !r.editing &&
                  !r.delivery.rows.length &&
                  !r.nativeQueue.length &&
                  entries.some((b) => !!b.completed)
                    ? {
                        '/compact': () => {
                          if (r.manualCompact) return
                          r.manualCompact = 'pending'
                          r.dismissPrediction()
                          write({ op: 'compact' })
                          rooms.redraw()
                        },
                      }
                    : {}),
                }}
                {...compose?.editor}
              >
                {r.quote && <Quoted key={r.source} text={r.quote} clear={() => rooms.quote(r)} />}
                <Attachments files={waitingTerminal ? [] : r.files} save={save} />
              </Editor>
            </CatalogContext.Provider>
          </div>
        </div>
      )}
    </div>
  )
}
