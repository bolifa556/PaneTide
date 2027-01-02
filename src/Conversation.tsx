import { listen } from '@tauri-apps/api/event'
import { Continuation, transferOf, runtimeId } from './chat/continuation'
import { Exchanges, selectedChats } from './chat/consultation'
import { referenceLines } from './chat/context'
import {
  syncHistory,
  publishHistory,
  HistoryWriter,
  historyPage,
  historyKey,
  saveHistory,
  queryLibrary,
  storeFile,
  storedBlocks,
} from './chat/library'
import { TurnLog } from './chat/turnLog'
import { mustKeep } from './chat/retention'
import { advanceControl, settleControl, watchControls } from './chat/controlStream'
import { pages } from './chat/transcript'
import { receiveQuota } from './agentInfo'
import { useNativeOccupation, noteTraffic, watchTransport } from './connectionHealth'
import { CatalogContext, type Catalog, allowsImages, useCatalog } from './catalog'
import { AgentList, Mark } from './chat/Agents'
import { LinkSource } from './chat/MessageLink'
import { isLocalSource } from './chat/links'
import { expand } from './chat/editing'
import { sessionExit } from './chat/sessionStatus'
import { agentTitle, programLocation, protocol } from './agents'
import {
  type ComposePage,
  choiceFor,
  known,
  lastSelection,
  rememberProgram,
  programScope,
  rememberSelection,
  selectedOptions,
} from './newChat'
import { draftControls, initialCodex, initialFields } from './chat/defaults'
import { ChatView } from './chat/viewState'
import { Shell } from './chat/Shell'
import { Companions, terminalTab, type Side } from './chat/Companions'
import { useMemo, useContext, useEffect, useReducer, useLayoutEffect, useRef, useState } from 'react'
import { Channel, invoke as invokeDesktop } from '@tauri-apps/api/core'
import { ArrowLeft, UsersRound, X } from 'lucide-react'
import { Editor } from './chat/Editor'
import { options, idOf } from './chat/controls'
import { SummaryTimeline } from './chat/Timeline'
import { ConversationImages, imageStream } from './chat/Images'
import { pointer } from './drag'
import { annotatedFile, annotationNotes } from './chat/annotations'
import { uploadFile } from './upload'
import { deliveredText, type Letter } from './chat/delivery'
import { type SavedDraft, loadPreview, savePreview } from './drafts'
import { displaySelection, recentIdentity, readPreview, previewText } from './chat/recent'
import { onServer, raw, slotOf } from './routes'
import type { Chat } from './types'
import type { Model } from './useWorkspace'
import './conversation.css'
import { Rooms, type Room, temporary, type Packet, type Command } from './chat/room'
import { RenderGuard } from './chat/RenderGuard'
import { RoomView } from './chat/RoomView'

export default function Conversation({
  page,
  chat,
  draft,
  model,
  connected,
  visible,
  route: sourceRoute,
  generation,
}: {
  page?: ComposePage
  route: string
  generation: number
  visible: boolean
  chat: Chat
  draft: SavedDraft
  model: Model
  connected: boolean
}) {
  const { id } = chat
  const execution = runtimeId(chat)
  const slot = slotOf(execution)
  const transfer = transferOf(chat)
  const continuation = useRef<Continuation | undefined>(undefined)
  const agent = agentTitle(chat.agent)
  const binding = model.servers.get(slot)?.c.station
  const station = !!binding
  const local = isLocalSource(binding, model.stations.snapshot?.local.id, chat)
  const device = binding && model.stations.list.find((d) => d.id === binding.device)
  const program = device && device.agents.find((p) => p.key === binding?.program)
  const sourceName = chat.workspace
    ? model.workspaceName(chat.workspace)
    : device && program
      ? programLocation(device.name, program)
      : model.servers.name(slot)
  const personalSource = chat.workspace
    ? chat.workspace.kind === 'device'
    : !!binding && !binding.program.startsWith('ssh:')
  const identified = !!(chat.workspace || (!chat.linkedWorkspace && (!chat.direct || binding?.program)))
  const reachable = chat.workspace ? model.workspaceOnline(chat.workspace) : connected
  const linkSource = useMemo(
    () => ({
      local,
      name: sourceName,
      personal: personalSource,
      chat: id,
      workspace: chat.workspace,
      identified,
      reachable,
      openChat: (source: string) => {
        const m = live.current
        const target =
          m.profile.chats.find((h) => raw(h.id) === source && !h.archived) ??
          m.profile.chats.find((h) => h.runtimeId && raw(h.runtimeId) === source && !h.archived)
        if (target) m.select(target.id)
        else m.setToast('来源对话当前不可用')
      },
      reconnect: () =>
        model.showDevice(
          chat.workspace ||
            (binding ? { kind: 'device', id: binding.device } : { kind: 'server', id: slot }),
        ),
    }),
    [
      local,
      sourceName,
      personalSource,
      id,
      chat.workspace,
      identified,
      reachable,
      binding?.device,
      slot,
    ],
  )
  const catalog = useContext(CatalogContext)
  const menu = useCatalog(catalog)
  const live = useRef(model)
  live.current = model
  const rendering = useRef(false)
  const reading = useRef({ main: false, side: '' })
  const foreground = visible && !model.home && !model.view && !model.windowHidden
  rendering.current = foreground
  const view = useRef<HTMLDivElement>(null)
  const channel = useRef('')
  const imageDevice = binding?.device || 'server:' + slot
  const images = useMemo(
    () => imageStream(imageDevice, page ? undefined : id),
    [imageDevice, !!page, id],
  )
  const [parked, park] = useState(false)
  useLayoutEffect(() => {
    images.visible(foreground)
  }, [images, foreground])
  const [retired, retire] = useState(false)
  const dormant = retired && !foreground
  const idleRelease = useRef<() => boolean>(() => false)
  const suspended = parked && !foreground
  const memory = useMemo(() => new ChatView(id), [id])
  useLayoutEffect(() => (page ? undefined : memory.mount()), [memory, !!page])
  const [restoringTabs, restoreTabs] = useState<'start' | 'loading' | 'known' | 'done'>('start')
  const [goal, setGoal] = useState<Packet>()
  const [summary, setSummary] = useState<Packet>()
  const selectedWorker = useRef('')
  // A refresh (or an earlier page) can finish after a close or another click.
  // Keep only the selected request; partial pages never own the visible panel.
  const inspection = useRef<{ id: string; worker: string; parent: string; log?: TurnLog } | undefined>(
    undefined,
  )
  function inspect(row?: Packet) {
    inspection.current = undefined
    selectedWorker.current = row?.id || ''
    setSummary(row)
  }
  const [shell, showShell] = useState(false)
  const receive = useRef<((data: Uint8Array) => void) | null>(null)
  const [expanded, zoom] = useState(false)
  const [sideOpen, openSide] = useState(false)
  const [removedSides] = useState(
    () => new Set(model.saved.removals.flatMap((m) => (m.root === raw(id) && m.side ? [m.side] : []))),
  )
  const [sideRows, setSides] = useState<Side[]>([])
  const sides = useMemo(
    () => sideRows.filter((row) => !removedSides.has(row.id)),
    [sideRows, removedSides],
  )
  const [selected, select] = useState<Side>({ id: '', name: '' })
  const [tabs, setTabs] = useState<string[]>([])
  const counter = useRef(0)
  const current = useRef('')
  const [cycle, retry] = useState(0)
  const lastAutoRetry = useRef(0)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const [rooms] = useState(() => {
    const value = new Rooms(draft, redraw)
    value.main.acp = protocol(chat.agent) === 'acp'
    if (!page) {
      const key = choiceFor(chat, model.servers.get(slot)?.c)
      const project = model.profile.projects.find((p) => p.id === chat.projectId)
      const scope = programScope(
        key,
        model.profile.account,
        project,
        model.programs().find((a) => a.key === key),
      )
      const cached = known(scope)
      // Capability defaults are presentation-only until this conversation reports
      // its own settings. They must not trigger a mode or permission command.
      value.main.previousControls = displaySelection(cached)
      if (!transfer) return value
      value.main.continuing = true
      const prior = model.shared.settings(key) ?? lastSelection(scope)
      const codex = chat.agent === 'codex'
      value.main.phase = 'closed'
      value.main.caps = { ...cached.caps, ...(codex ? { files: true, images: true } : {}) }
      value.main.skills = cached.skills
      value.main.commands = cached.commands
      value.main.standby = {
        caps: value.main.caps,
        settings: codex ? initialCodex(prior.settings, cached.settings, menu?.models) : undefined,
        controls: codex ? undefined : draftControls(cached.controls, prior.fields).controls,
        menu: catalog ?? undefined,
      }
    }
    return value
  })
  const main = rooms.main
  const exchanges = useMemo(() => new Exchanges(main), [main])
  const identity = recentIdentity(chat, draft.key)
  const writer = useMemo(
    () => new HistoryWriter(id, agent, (notice) => live.current.setToast(notice)),
    [id, agent],
  )
  useEffect(() => writer.mount(), [writer])
  const lastPreview = useRef('')
  useEffect(() => {
    if (page || main.transcript.size || main.launch || !draft.key.startsWith('draft.')) return
    let alive = true
    if (transfer && connected)
      void syncHistory(id)
        .then(async (changed) => {
          if (!alive || !changed || main.loaded || main.launch) return
          const next = await historyPage(id)
          if (alive && !main.loaded && !main.launch) {
            main.showDisk(new TurnLog(next.turns.flatMap((b) => b.items)), next.before ?? undefined)
            redraw()
          }
        })
        .catch((e) => {
          if (alive) live.current.setToast(String(e))
        })
    void historyPage(id)
      .catch(() => undefined)
      .then(async (page) => {
        if (!alive) return
        if (page?.meta) {
          writer.restore(main, page)
          redraw()
        }
        if (page?.turns?.length) {
          if (main.showRecent(new TurnLog(page.turns.flatMap((b) => b.items)))) {
            main.diskBefore = page.before ?? undefined
            main.keepHistory = main.acp
            if (typeof page.meta?.goal === 'string' && !main.loaded)
              setGoal({ objective: page.meta.goal } as Packet)
            redraw()
          }
          return
        }
        return loadPreview(draft.key).then((raw) => {
          if (!alive) return
          const log = readPreview(raw, identity)
          if (log && main.showRecent(log)) {
            if (log.previewFields && !main.loaded) main.previousControls = log.previewFields
            lastPreview.current = raw
            redraw()
          }
        })
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [main, !!page, identity, draft.key])
  const standby = !!main.standby
  const disconnected = model.saved.disconnected.includes(id)
  useEffect(() => {
    const reclaim = () => {
      // File references in the undo stack may outlive deleted thumbnails.
      // Keep the current content and all unsent messages intact.
      if (!rendering.current) for (const room of rooms.all.values()) room.edits.clear()
    }
    window.addEventListener('panetide:memory-pressure', reclaim)
    return () => window.removeEventListener('panetide:memory-pressure', reclaim)
  }, [rooms])
  const first = useRef(model.firstPosts.current.get(id))
  const created = useRef(first.current?.started)
  useLayoutEffect(() => {
    first.current = live.current.firstPosts.current.get(id)
    created.current = first.current?.started
  }, [id])
  useLayoutEffect(() => {
    if (!transfer || !main.launch || first.current) return
    first.current = {
      ...selectedOptions(main.launch.settings, main.launch.controls),
      settings: main.launch.settings,
      pane: id,
      started: Date.now(),
    }
    applied.current.clear()
  }, [main.launch])
  const saveSelection = () => {
    if (main.locked || !main.loaded || main.controls?.saving || main.settings?.applying) return
    writer.selection(main)
    const m = live.current
    const key = choiceFor(chat, m.servers.get(slot)?.c)
    const project = m.profile.projects.find((p) => p.id === chat.projectId)
    const program = m.programs(project).find((a) => a.key === key)
    if (!program || (chat.projectId && !project)) return
    const stored = rememberSelection(
      programScope(key, m.profile.account, project, program),
      id,
      created.current,
      main.settings,
      main.controls,
    )
    if (stored) m.shared.remember(key, stored, created.current)
    created.current = undefined
  }
  const applied = useRef(new Set<string>())
  const finishFirst = (message?: string) => {
    first.current = undefined
    if (message) {
      rooms.cancelLaunch(message)
      main.notice = message
    }
    live.current.finishLaunch(id)
    redraw()
  }
  const observe =
    chat.agent === 'codex' &&
    station &&
    main.phase === 'ready' &&
    !main.locked &&
    !model.view &&
    !model.windowHidden &&
    model.active === id &&
    foreground
  const external = useNativeOccupation(execution, observe)
  // A peer without a process of its own checks the current writer through
  // the paired host. A read-only native Desktop session has a channel and
  // cannot be claimed. A stale click must never close a newer writer.
  const journalChanged = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    const watch = listen<string>('journal-changed', ({ payload }) => {
      if (payload === historyKey(id) && main.locked) journalChanged.current?.()
    })
    return () => {
      void watch.then((stop) => stop())
    }
  }, [id, main])
  const stationClaim = useRef<(() => void) | undefined>(undefined)
  const pendingHandoff = !!main.wakeLetter
  const detached = !channel.current
  const handoffRetry = useRef<string | undefined>(undefined)
  const personalLock =
    main.locked && !channel.current && !!binding && !binding.program.startsWith('ssh:')
  useEffect(() => {
    if (!personalLock || !binding || (!foreground && !pendingHandoff) || !connected) return
    let active = true,
      timer = 0,
      generation: string | undefined
    let lastPull = 0
    const check = async (claim = false, changed = false) => {
      clearTimeout(timer)
      if (!active || channel.current || !main.locked || (!claim && main.lease === 'claiming')) return
      if (claim && !generation) {
        main.lease = 'unsupported'
        redraw()
        return
      }
      try {
        const result = await invokeDesktop<{
          state: 'busy' | 'idle' | 'released' | 'closed' | 'unsupported'
          generation?: string
          ownerDevice?: string
        }>('station_index', {
          device: binding.device,
          input: {
            op: 'lease',
            program: binding.program,
            id: raw(execution),
            generation: claim ? generation : undefined,
          },
        })
        if (!active || channel.current || !main.locked || (!claim && main.lease === 'claiming')) return
        generation = result.generation
        main.leaseDevice = result.ownerDevice
        if (claim && (result.state === 'released' || result.state === 'closed')) {
          main.locked = false
          main.lease = undefined
          reconnect()
          return
        }
        if (main.lease !== result.state || changed || Date.now() - lastPull > 30000) {
          lastPull = Date.now()
          main.lease = result.state === 'released' ? 'closed' : result.state
          redraw()
          if (main.lease === 'idle' || main.lease === 'busy')
            await syncHistory(id)
              .then(async (changed) => {
                if (!active || (!changed && main.transcript.size)) return
                const page = await historyPage(id)
                if (active && main.locked && !channel.current && page.turns.length) {
                  writer.restore(main, page)
                  main.showDisk(
                    new TurnLog(page.turns.flatMap((b) => b.items)),
                    page.before ?? undefined,
                  )
                  redraw()
                }
              })
              .catch(() => {})
        }
      } catch (e) {
        if (!active || channel.current || !main.locked) return
        main.lease = 'unsupported'
        if (claim) {
          main.failWake()
          main.notice = String(e)
        }
        redraw()
      }
      if (active && main.lease !== 'closed')
        timer = window.setTimeout(() => void check(), main.lease === 'busy' ? 3000 : 8000)
    }
    journalChanged.current = () => void check(false, true)
    stationClaim.current = () => void check(true)
    main.lease = undefined
    void check()
    return () => {
      active = false
      clearTimeout(timer)
      stationClaim.current = undefined
      journalChanged.current = undefined
    }
  }, [
    personalLock,
    binding?.device,
    binding?.program,
    foreground || pendingHandoff,
    connected,
    execution,
    main,
  ])
  // A lease is observed while reading. Only a user-submitted letter may
  // request a transfer. The remote host rechecks the writer generation and
  // pending prompts/approvals before releasing it.
  useEffect(() => {
    if (!pendingHandoff || !main.locked || !connected || disconnected || external) return
    if (main.lease === 'idle') {
      if (!channel.current && !stationClaim.current) return
      main.lease = 'claiming'
      redraw()
      write({ op: 'claim' })
    } else if (main.lease === 'closed' && detached && main.wakeLetter) {
      // Only an unsent letter can follow its previous writer's exit. A
      // second lost race leaves it in the outbox rather than looping.
      if (handoffRetry.current === main.wakeLetter.id) {
        main.failWake()
        redraw()
        return
      }
      handoffRetry.current = main.wakeLetter.id
      main.locked = false
      main.lease = undefined
      reconnect()
    }
  }, [pendingHandoff, main.locked, main.lease, detached, connected, disconnected, external, main])
  const blocked =
    !!chat.missingRuntime ||
    main.transport > 0 ||
    !!main.modelWait ||
    main.locked ||
    !!external ||
    !!(chat.linkedWorkspace && !chat.workspace) ||
    !!(chat.workspace && !model.workspaceOnline(chat.workspace))
  useEffect(() => {
    let alive = true
    void rooms.load().catch(() => {
      if (alive) {
        if (first.current) finishFirst()
        main.notice = '无法读取本机草稿'
        redraw()
      }
    })
    return () => {
      alive = false
      rooms.storage.release()
    }
  }, [rooms])
  function selectRoom(key: string) {
    current.current = key
    setTabs((old) => (old.includes(key) ? old : [...old, key]))
    select({ id: key, name: rooms.get(key).title })
  }
  function route(r: Room, cmd: Command) {
    return r === main ? cmd : { ...cmd, side: true, target: r.key }
  }
  function workerReceipt(key: string, request: unknown, message?: string) {
    const worker = rooms.all.get('worker:' + key)
    if (!worker || !worker.guidance || worker.guidance !== request) return
    worker.guidance = undefined
    worker.notice = message || ''
    if (!message) {
      const text = worker.progress
      worker.text = ''
      worker.pastes = []
      worker.edits.clear()
      rooms.persist()
      if (
        !worker.transcript.blocks.at(-1)?.items.some((e) => e.kind === 'userMessage' && e.text === text)
      )
        worker.transcript.apply({ kind: 'userMessage', id: String(request), text })
    }
    worker.progress = ''
    redraw()
  }
  function write(cmd: Command, r = main) {
    const conn = channel.current
    if (cmd.op === 'inspect' && typeof cmd.id === 'string' && main.acp) {
      const w = main.agents.get(cmd.id)
      if (w) {
        showShell(false)
        inspect({
          id: w.id,
          name: w.name,
          worker: w,
          type: 'summary',
          kind: 'child',
          text: '',
          status: w.busy ? 'active' : 'idle',
        })
      }
      return
    }
    if (cmd.op === 'stop') exchanges.cancel(r, r.turn)
    if (!conn && cmd.op === 'claim') return stationClaim.current?.()
    if (!conn) return
    if (cmd.op === 'inspect' && typeof cmd.id === 'string') {
      const token = crypto.randomUUID()
      inspection.current = { id: token, worker: cmd.id, parent: r.key }
      cmd = { ...cmd, requestId: token }
    }
    void onServer(slot)('write_terminal', {
      id: conn,
      data: JSON.stringify(route(r, cmd)) + '\n',
    }).catch((e) => {
      if (conn !== channel.current || cmd.op === 'predict' || cmd.op === 'cancelPrediction') return
      if (cmd.op === 'inspect') {
        if (inspection.current?.id !== cmd.requestId) return
        inspection.current = undefined
      }
      if (cmd.op === 'claim') {
        main.lease = 'unsupported'
        main.failWake()
        redraw()
        return
      }
      if (cmd.op === 'guideWorker')
        return workerReceipt(String(cmd.id), cmd.requestId, '发送未确认，请先刷新记录')
      r.receive({
        type: 'notice',
        message: String(e),
        op: cmd.op,
        requestId: cmd.requestId,
      } as Packet)
      if (cmd.op === 'side' && typeof cmd.id === 'string') {
        const side = rooms.all.get(cmd.id)
        if (side) {
          side.opening = false
          side.phase = 'closed'
          side.notice = String(e)
        }
      }
      redraw()
    })
  }
  const readOnlySides =
    !connected ||
    disconnected ||
    main.locked ||
    !!external ||
    !main.loaded ||
    !!main.transport ||
    !main.caps.sideChat
  function chooseSide(key: string) {
    if (!key) {
      if (readOnlySides) return
      key = 'draft:' + crypto.randomUUID()
    }
    if (removedSides.has(key)) return
    const r = rooms.get(key)
    if (readOnlySides) {
      if (
        !tabs.includes(key) &&
        !sides.some((s) => s.id === key) &&
        model.searchState.current.target?.room !== key
      )
        return
      r.title ||= sides.find((s) => s.id === key)?.name || '侧边聊天'
      if (!r.transcript.size && !temporary(key))
        void historyPage(id, key)
          .then((p) => {
            if (!r.loaded && !r.transcript.size && p.turns.length) {
              writer.restore(r, p)
              r.showRecent(new TurnLog(p.turns.flatMap((b) => b.items)))
              r.phase = 'closed'
              r.diskBefore = p.before ?? undefined
              redraw()
            }
          })
          .catch(() => {})
    } else if (temporary(key)) {
      r.title ||= '侧边聊天 ' + ++counter.current
      r.phase = 'ready'
      r.caps = { ...main.caps, sideChat: false, goal: false }
      if (!r.settings && main.settings)
        r.settings = {
          ...main.settings,
          policy: main.settings.access,
          selectedMode: main.settings.mode,
          applying: false,
          changed: !!main.settings.model,
        }
    } else if (!r.loaded && !r.opening) {
      r.opening = true
      r.title = sides.find((s) => s.id === key)?.name || r.title
      r.reset('opening')
      write({ op: 'side', id: key, resumeTurn: r.resumeTurn })
    }
    inspect(undefined)
    showShell(false)
    selectRoom(key)
    openSide(true)
  }

  useEffect(() => {
    if (
      !main.loaded ||
      !rooms.restored ||
      !main.caps.sideChat ||
      restoringTabs === 'done' ||
      restoringTabs === 'loading'
    )
      return
    const saved = memory.panels
    if (tabs.length) {
      if (sideOpen && current.current && !shell) chooseSide(current.current)
      for (const id of tabs) {
        const r = rooms.all.get(id)
        if (r && r.resumeTurn && !temporary(id) && !r.loaded && !r.opening) {
          r.opening = true
          r.reset('opening')
          write({ op: 'side', id, resumeTurn: r.resumeTurn })
        }
      }
      return restoreTabs('done')
    }
    if (!saved) return restoreTabs('done')
    if (restoringTabs === 'start' && saved.tabs.some((k) => !temporary(k))) {
      restoreTabs('loading')
      write({ op: 'sides' })
      return
    }
    const live = saved.tabs.filter((k) =>
      temporary(k) ? rooms.all.has(k) : sides.some((row) => row.id === k && !row.archived),
    )
    for (const key of live) if (temporary(key)) rooms.get(key).title ||= '侧边聊天 ' + ++counter.current
    setTabs(live)
    const next = live.includes(saved.selected) ? saved.selected : live[0]
    if (next) {
      if (saved.open) {
        chooseSide(next)
        zoom(!!saved.expanded)
      } else selectRoom(next)
    }
    restoreTabs('done')
  }, [restoringTabs, main.loaded, rooms.restored, main.caps.sideChat, sides, tabs])
  useEffect(() => {
    if (!main.loaded || restoringTabs !== 'done') return
    const persisted = tabs.filter((k) => k !== terminalTab.id)
    memory.panel({ tabs: persisted, selected: selected.id, open: !!(sideOpen && !shell), expanded })
  }, [restoringTabs, main.loaded, sideOpen, shell, selected.id, tabs, expanded])
  useEffect(() => {
    if (page || (connected && !main.locked && !disconnected && !standby)) return
    let dead = false
    void queryLibrary<{ id: string; meta?: { name?: string; archived?: boolean } }[]>({
      op: 'rooms',
      chat: historyKey(id),
    })
      .then((rows) => {
        if (dead || !rows?.length) return
        setSides(
          rows
            .filter((row) => row.id && !row.id.startsWith('worker:'))
            .map((row) => ({
              id: row.id,
              name: row.meta?.name || '侧边聊天',
              archived: row.meta?.archived,
            })),
        )
      })
      .catch(() => {})
    return () => {
      dead = true
    }
  }, [id, connected, main.locked, disconnected, standby, !!page])
  function terminal() {
    inspect(undefined)
    setTabs((old) => (old.includes(terminalTab.id) ? old : [...old, terminalTab.id]))
    showShell(true)
    openSide(false)
  }
  function closeTab(key: string, others = false) {
    const remaining = tabs.filter((t) => (others ? t === key : t !== key))
    const active = shell ? terminalTab.id : selected.id
    for (const id of tabs) {
      if (remaining.includes(id)) continue
      if (id === terminalTab.id) {
        write({ op: 'shell', action: 'stop' })
        showShell(false)
        continue
      }
      const r = rooms.all.get(id)
      if (!r) continue
      if (
        temporary(id) &&
        !r.text &&
        !r.pastes.length &&
        !r.files.length &&
        !r.refs.length &&
        !r.quote &&
        !r.delivery.rows.length
      )
        rooms.forget(r)
    }
    setTabs(remaining)
    if (!remaining.length) {
      openSide(false)
      zoom(false)
      current.current = ''
      select({ id: '', name: '' })
    } else if (!remaining.includes(active)) {
      const next = remaining[Math.min(tabs.indexOf(active), remaining.length - 1)]
      if (next === terminalTab.id) terminal()
      else chooseSide(next)
    }
  }
  useEffect(() => {
    if (restoringTabs !== 'done') return
    for (const r of rooms.all.values()) {
      if (
        !r.key ||
        r.key.startsWith('worker:') ||
        temporary(r.key) ||
        !r.loaded ||
        r.busy ||
        r.waiting ||
        r.delivery.rows.length ||
        tabs.includes(r.key)
      )
        continue
      write({ op: 'side', id: r.key, action: 'release' })
      if (!r.text && !r.pastes.length && !r.files.length && !r.refs.length && !r.quote)
        rooms.all.delete(r.key)
      else r.reset('closed')
    }
  })
  // A first send is an in-memory intent, never replayed from disk. The draft
  // remains editable on any failed handshake, capability change or rejection.
  useEffect(() => {
    const f = first.current
    if (!f || standby || main.transport || !rooms.restored || !rooms.storage.active) return
    const letter = main.launch?.letter
    if (!letter) return finishFirst()
    if (!main.loaded) return
    if (
      blocked ||
      main.busy ||
      main.waiting ||
      main.delivery.rows[0] !== letter ||
      letter.state !== 'queued'
    )
      return finishFirst('请确认对话状态后发送')
    if (!letter.text.trim() && !letter.files.length && !letter.refs?.length)
      return finishFirst('草稿为空，未发送')
    if (letter.files.some((file) => file.missing || !(file.image ? main.caps.images : main.caps.files)))
      return finishFirst('附件缺失或不受支持，请检查后发送')
    if (main.controls?.saving) return
    // ACP may expose its first controls only after session/new. Select the
    // model before applying options that session/set_model can replace.
    const liveDefaults = f.fields && initialFields(main.controls, f.fields)
    const overrides = { ...liveDefaults, ...f.fields }
    const modelField = main.controls?.fields.find((v) => v.field === 'model')
    const primary = modelField && idOf(modelField)
    const keys = Object.keys(overrides).filter((k) => k !== primary)
    if (primary && primary in overrides) keys.unshift(primary)
    for (const field of keys) {
      const value = overrides[field]
      const found = main.controls?.fields.find((v) => idOf(v) === field)
      if (found?.value === value) continue
      if (!found?.choices.some((o) => o.value === value) || applied.current.has(field))
        return finishFirst('Agent 选项已变化，请确认后发送')
      applied.current.add(field)
      main.controls = { ...main.controls!, saving: true }
      write({ op: 'configure', field, value })
      return
    }
    if (f.settings) {
      if (catalog && !catalog.verified && !menu?.failed) {
        void catalog.warm(id)
        return
      }
      const seed = f.settings
      const s =
        !seed.changed && menu?.models?.length
          ? {
              ...initialCodex(seed, main.settings, menu.models),
              policy: seed.policy,
              selectedMode: seed.selectedMode,
            }
          : seed
      if (s.changed && !catalog?.verified) return finishFirst('无法核对模型，请重新选择后发送')
      if (!main.settings || (s.policy && !main.settings.profiles?.includes(s.policy)))
        return finishFirst('权限选项已变化，请确认后发送')
      if (s.selectedMode && !main.settings.modes?.some((m) => m.value === s.selectedMode))
        return finishFirst('工作模式已变化，请确认后发送')
      if (s.selectedMode)
        main.settings = { ...main.settings, mode: s.selectedMode, selectedMode: s.selectedMode }
      if (s.changed) {
        const models = catalog?.snapshot().models
        const chosen = models?.find((m) => m.id === s.model)
        if (
          !chosen ||
          (s.effort !== 'default' && !chosen.efforts.includes(s.effort)) ||
          (s.tier && !chosen.speeds.some((t) => t.id === s.tier))
        )
          return finishFirst('模型选项已变化，请确认后发送')
        main.settings = {
          ...main.settings,
          model: s.model,
          effort: s.effort,
          speed: s.speed,
          tier: s.tier,
          changed: true,
        }
      }
      if (s.policy) main.settings = { ...main.settings, access: s.policy, policy: s.policy }
    }
    if (
      main.settings &&
      letter.files.some((file) => file.image) &&
      !allowsImages(catalog, main.settings.model)
    )
      return finishFirst('当前模型不支持图片，请切换模型')
    if (letter.refs?.some((r) => r.kind === 'skill' && !main.caps.skills))
      return finishFirst('当前 Agent 不支持所选引用')
    finishFirst()
  })
  useEffect(() => {
    if (page || !rooms.restored || !rooms.storage.active) return
    exchanges.reconcile()
    if (!model.consultations.inbox.length) return
    const note = model.consultations.inbox.find((n) => n.destination === id)
    if (!note) return
    if (retired) {
      retire(false)
      return
    }
    if (parked) {
      park(false)
      return
    }
    if (!main.loaded && !main.standby && !main.locked && !main.issue && connected && !disconnected) {
      // A delivery is real activity. Wake an idle terminal once, never a disconnected device.
      if (!blocked && !channel.current && main.phase === 'closed' && main.quietIdle) reconnect()
      return
    }
    model.consultations.consume(note.id)
    if (
      (!main.loaded && !main.standby) ||
      !connected ||
      disconnected ||
      blocked ||
      (main.standby && main.delivery.rows.length)
    ) {
      void queryLibrary({
        op: 'reportMessage',
        chat: note.target,
        requestId: note.id,
        status: 'unavailable',
      }).catch(() => {})
      return
    }
    const letter = exchanges.add(note)
    if (main.standby && letter) rooms.beginLaunch(main.standby, letter)
  })
  // Serialize file transfers on the existing attachment lane only. Threads
  // continue working independently after the application accepts their input.
  const transfers = useRef(Promise.resolve())
  useEffect(() => {
    const conn = channel.current
    if (!conn || !rooms.restored || !rooms.storage.active || !connected || first.current) return
    for (const r of rooms.all.values()) {
      if (r.launch?.dispatched) continue
      if (r.wakeLetter && r.loaded && !main.transport && !main.modelWait && (r.locked || blocked)) {
        r.failWake()
        rooms.redraw()
        continue
      }
      if (r.wakeLetter && r.loaded && !blocked && !r.locked && !r.waiting && !r.busy) {
        const row = r.wakeLetter
        r.wakeLetter = undefined
        if (row.state === 'paused' && r.delivery.rows.includes(row)) r.delivery.resume(row.id)
      }
      const m = r.delivery.take({
        ready: r.loaded,
        busy: r.busy,
        blocked:
          blocked ||
          r.locked ||
          r.stopping ||
          r.resuming ||
          !!r.manualCompact ||
          (r.nativeBusy && !r.busy) ||
          !!r.editing ||
          !!r.retrying ||
          r.waiting ||
          !!r.controls?.saving ||
          !!r.settings?.applying,
        steer: !!r.caps.steer,
        turn: r.turn,
      })
      if (m) dispatch(r, m)
    }
  })
  // Original messages and confirmed edits use the same attachment transfer,
  // persistence barrier and room routing. Only the live action carries edit IDs.
  function dispatch(r: Room, m: Letter, edit?: Command) {
    const conn = channel.current
    if (!conn) {
      r.receive({
        type: 'notice',
        op: edit?.op || 'send',
        requestId: m.id,
        message: '连接已断开，请重新连接后重试',
      } as Packet)
      rooms.redraw()
      return
    }
    if (!edit) {
      r.preview = m
      r.startupError = false
    }
    r.progress = m.files.length ? '正在上传附件' : '正在发送'
    const requestId = m.id
    const valid = () =>
      channel.current === conn &&
      rooms.storage.active &&
      rooms.all.get(r.key) === r &&
      r.delivery.pending?.id === requestId &&
      (!chat.workspace || live.current.workspaceOnline(chat.workspace))
    const execute = async () => {
      let dispatched = false
      const savedFiles: { key: string; name: string; type: string }[] = []
      const imageKeys: (string | null)[] = []
      try {
        await rooms.saved
        const paths: { path: string; image: boolean; historical?: boolean }[] = []
        let size = m.files.reduce((n, f) => n + f.file.size, 0)
        let done = 0
        for (const f of m.files) {
          if (!valid()) throw Error('上传已取消')
          const file = f.image && f.marks?.length ? await annotatedFile(f.file, f.marks) : f.file
          size += file.size - f.file.size
          const path = await uploadFile(file, execution, conn, valid, (bytes) => {
            if (!valid() || !size) return
            const progress = '正在上传 · ' + Math.floor(((bytes + done) * 100) / size) + '%'
            if (r.progress !== progress) {
              r.progress = progress
              rooms.redraw()
            }
          })
          paths.push({ path, image: f.image })
          const key = 'upload:' + m.id + ':' + (paths.length - 1)
          try {
            await storeFile(id, key, file)
            savedFiles.push({ key, name: file.name, type: file.type })
            if (f.image) imageKeys.push(key)
          } catch {
            // Leave unsaved images in their native position. Keep a missing
            // document's name so an edit cannot silently drop that attachment.
            if (f.image) imageKeys.push(null)
            else savedFiles.push({ key, name: file.name, type: file.type })
            live.current.setToast('附件已上传，但未能保存在本机')
          }
          done += file.size
        }
        if (!valid()) throw Error('工作区已断开，输入未发送')
        if (m.files.length) {
          r.progress = '正在发送'
          rooms.redraw()
        }
        if (
          r.waiting ||
          !r.loaded ||
          m.expectedTurnId !== r.turn ||
          (r.busy && !m.expectedTurnId) ||
          (edit &&
            (r.editing?.request !== requestId ||
              r.locked ||
              r.fetching ||
              r.controls?.saving ||
              r.settings?.applying))
        )
          throw Error('任务状态已改变，输入未发送')
        const text = m.quote ? [m.quote.replace(/^/gm, '> '), m.text].join('\n\n') : m.text
        const sendTo = selectedChats(m)
        const folders = referenceLines(live.current, m.refs, sendTo)
        const peer = binding && binding.device !== live.current.localDevice.id ? binding.device : ''
        if (sendTo?.length) {
          exchanges.reference(requestId, raw(execution), peer, r)
          const grant = () =>
            saveHistory<boolean>(raw(execution), {
              op: 'reference',
              chats: sendTo,
              peer,
              requestId,
              sendTo,
            })
          if (!(await grant())) {
            for (const target of sendTo) {
              const h = live.current.profile.chats.find((c) => raw(c.id) === target && !c.archived)
              if (!h || !valid()) throw Error('引用的对话已不可用')
              if (!(await historyPage(h.id, '', undefined, 1)).turns.length)
                await syncHistory(h.id).catch(() => false)
            }
            if (!valid() || !(await grant())) throw Error('未获取到聊天记录，请先打开引用的对话')
          }
          if (!valid()) throw Error('连接已断开，输入未发送')
        }
        const skills = m.refs
          ?.filter((f) => f.kind === 'skill')
          .map(({ name, pluginId }) => ({ name, pluginId }))
        const context = r === main && !edit && !m.expectedTurnId ? continuation.current : undefined
        const payload = {
          requestId,
          ...(!edit && !m.expectedTurnId && r === main && r.draftGoal ? { objective: r.draftGoal } : {}),
          text: [deliveredText(text, m.origin), ...annotationNotes(m.files), ...folders]
            .filter(Boolean)
            .join('\n'),
          ...(skills?.length ? { skills } : {}),
          files: paths,
          ...(!m.expectedTurnId
            ? options(r.settings)
            : { steer: true, expectedTurnId: m.expectedTurnId }),
        }
        const cmd = temporary(r.key)
          ? { ...payload, op: 'side', fresh: true, tab: r.key }
          : route(r, { ...payload, ...(edit || { op: 'send' }) })
        const incoming = await context?.begin(
          cmd,
          binding && binding.device !== live.current.localDevice.id ? binding.device : '',
          r.usage,
          {
            selected: paths,
            images: !!r.caps.images && allowsImages(catalog, r.settings?.model),
            documents: !!r.caps.files,
            send: async (file) => {
              if (!valid()) throw Error('附件传输已取消')
              r.progress = '正在传输文件'
              rooms.redraw()
              return uploadFile(file, execution, conn, valid)
            },
            absent: () => live.current.setToast('部分历史附件不可用，已保留文件名和原对话记录'),
          },
        )
        if (!valid()) {
          if (incoming) await context?.receipt(incoming.token, false)
          throw Error('对话已断开，未发送')
        }
        if (incoming) Object.assign(cmd, { continuation: incoming })
        const priorImages = paths.some((file) => file.historical)
        if (m.origin || savedFiles.length || m.refs?.length || m.quote || priorImages)
          r.outgoing.set(requestId, {
            text,
            origin: m.origin,
            quote: m.quote,
            source: m.source,
            refs: m.refs,
            attachments: savedFiles,
            imageKeys,
            priorImages,
            keepNative: !!edit && !edit.dropImages,
          })
        if (r.launch?.letter === m) r.launch.dispatched = true
        dispatched = true
        await onServer(slot)('write_terminal', { id: conn, data: JSON.stringify(cmd) + '\n' })
      } catch (e) {
        exchanges.settle(requestId, 'release')
        if (!dispatched && savedFiles.length)
          void saveHistory(historyKey(id), {
            op: 'discardUploads',
            files: savedFiles.map((f) => f.key),
          }).catch(() => {})
        if (
          channel.current !== conn ||
          rooms.all.get(r.key) !== r ||
          !rooms.storage.active ||
          r.delivery.pending?.id !== requestId
        )
          return
        if (transfer && !dispatched && !edit) {
          if (r.launch && !r.launch.dispatched) rooms.cancelLaunch(String(e).replace(/^Error: /, ''))
          else if (!rooms.recoverUpload(r, requestId, String(e))) {
            r.delivery.fail(requestId, String(e), false)
            r.preview = undefined
          }
          rooms.redraw()
          return
        }
        if (edit) {
          r.receive({
            type: 'notice',
            op: 'edit',
            requestId,
            uncertain: dispatched,
            message: dispatched ? '编辑结果未确认，请先核对对话记录' : String(e),
          } as Packet)
          rooms.redraw()
          return
        }
        if (r.launch?.letter === m) {
          if (!dispatched) return rooms.cancelLaunch(String(e))
          r.launch = undefined
        }
        if (!dispatched && rooms.recoverUpload(r, requestId, String(e))) return
        r.preview = undefined
        r.delivery.fail(requestId, String(e), dispatched && !/未发送|过长|繁忙|最多/.test(String(e)))
      }
    }
    if (m.files.length || continuation.current) transfers.current = transfers.current.then(execute)
    else void execute()
  }
  useEffect(() => {
    if (page || dormant) return
    if (disconnected) {
      main.failWake()
      main.reset('closed')
      main.notice = '已关闭连接'
      live.current.activity.set(id, 'closed')
      redraw()
      return
    }
    if (standby) {
      live.current.finishLaunch(id)
      live.current.activity.set(id, 'closed')
      return
    }
    if (!connected) {
      if (first.current) finishFirst('服务器连接已断开')
      if (main.launch?.dispatched) main.launch = undefined
      else rooms.cancelLaunch('服务器连接已断开')
      main.reset('closed')
      main.notice = '设备连接已断开'
      redraw()
      return
    }
    let replaying = !!transfer
    const checkedPages: TurnLog[] = []
    const pageStarts = new Set<string>()
    let pendingReplay: Packet | undefined
    let hasOlder = false
    const continuity = transfer ? new Continuation(id, transfer) : undefined
    continuation.current = continuity
    const invoke = onServer(slot),
      conn = crypto.randomUUID()
    const decoder = new TextDecoder()
    channel.current = conn
    const controlEvents = watchControls(
      conn,
      execution,
      model.servers.get(slot)?.c.device.route,
      station,
      rooms,
    )
    // ACP and app-server can deliver individual results up to 44/48 MiB.
    // Join a split JSON line once. Resplitting its growing prefix per chunk
    // made large patches quadratic, and the old 16 MiB guard closed the chat.
    let alive = true,
      buffered = 0
    const parts: string[] = []
    const resume = () => {
      if (alive && main.transport === 4) void invoke('resume_transport', { id: conn }).catch(() => {})
    }
    const stopWatching = watchTransport(conn, (attempt) => {
      if (!alive || attempt === main.transport) return
      main.transport = attempt
      if (attempt === 4) for (const r of rooms.all.values()) r.failWake()
      if (!attempt && !main.modelWait) main.requested = false
      if (!attempt)
        for (const room of rooms.all.values()) {
          const expectedTurnId = room.stopOnResume
          if (!expectedTurnId) continue
          room.stopOnResume = undefined
          if (room.busy && room.turn === expectedTurnId && !room.locked && !main.locked)
            write({ op: 'stop', expectedTurnId }, room)
          else room.stopping = false
        }
      if (attempt === 4) {
        window.addEventListener('online', resume)
        window.addEventListener('panetide:resume-connections', resume)
      } else {
        window.removeEventListener('online', resume)
        window.removeEventListener('panetide:resume-connections', resume)
      }
      redraw()
    })
    let startup: Packet | undefined
    let titleTimer = 0
    main.reset('opening')
    redraw()
    live.current.activity.set(id, 'opening')
    let pendingModels: ((models?: Catalog['models']) => void) | undefined
    const unbind =
      chat.agent === 'codex' && catalog
        ? catalog.bind(
            id,
            () =>
              new Promise<Catalog>((resolve, reject) => {
                const timeout = window.setTimeout(() => pendingModels?.(), 12000)
                pendingModels = (models) => {
                  pendingModels = undefined
                  clearTimeout(timeout)
                  if (models?.length) {
                    const prior = catalog.snapshot()
                    resolve({
                      models,
                      revision: prior.revision || crypto.randomUUID(),
                      scope: prior.scope || slot,
                    })
                  } else reject(Error('无法获取模型列表'))
                }
                void invoke('write_terminal', {
                  id: conn,
                  data: JSON.stringify({ op: 'models' }) + '\n',
                }).catch(() => pendingModels?.())
              }),
          )
        : undefined
    images.connect(async (request, id, priority, cancel) => {
      if (cancel && chat.agent !== 'codex') return
      await invoke('write_terminal', {
        id: conn,
        data: JSON.stringify({ op: 'image', request, id, priority, cancel }) + '\n',
      })
    })

    let activeTurn = false
    function status() {
      const list = Array.from(rooms.all.values())
      activeTurn = list.some((r) => r.busy || r.waiting)
      live.current.activity.set(
        id,
        list.some((r) => r.waiting)
          ? 'waiting'
          : list.some((r) => r.busy || r.nativeBusy)
            ? 'working'
            : main.phase === 'opening' && (!main.modelWait || main.modelWait === 'loading')
              ? 'opening'
              : 'idle',
      )
    }
    async function pullHistory(initial = false) {
      try {
        let changed = false
        try {
          changed = await syncHistory(id)
        } catch (e) {
          if (!initial || String(e).includes('另一台设备已更新')) throw e
        }
        if ((!changed && (!initial || main.keepHistory)) || !alive || main.busy || main.launch) return
        const page = await historyPage(id)
        if (!alive || main.busy || main.launch) return
        writer.restore(main, page)
        if (!page.turns.length) {
          redraw()
          return
        }
        if (
          main.locked ||
          main.resumeOnly ||
          main.previewOnly ||
          (!main.loaded && (!main.transcript.size || main.acp))
        ) {
          main.showDisk(new TurnLog(page.turns.flatMap((b) => b.items)), page.before ?? undefined)
          if (main.locked) {
            const rows = await queryLibrary<{ id: string; meta?: Side }[]>({
              op: 'rooms',
              chat: historyKey(id),
            })
            if (alive && main.locked)
              setSides(
                rows
                  .filter((r) => r.id)
                  .map((r) => ({
                    id: r.id,
                    name: r.meta?.name || '侧边聊天',
                    archived: r.meta?.archived,
                  })),
              )
          }
          redraw()
        }
      } catch (e) {
        if (alive && String(e).includes('另一台设备已更新')) live.current.setToast(String(e))
      }
    }
    journalChanged.current = () => {
      if (alive && main.locked) void pullHistory()
    }
    // Let native startup run in parallel with journal retrieval. Only hold
    // replay completion, otherwise a fast, partial ACP load can overwrite a
    // complete journal arriving a moment later from another device.
    let hydrating = !transfer && !live.current.fresh.current.has(id) && !main.launch
    const deferred: Packet[] = []
    if (hydrating)
      void pullHistory(true).then(() => {
        hydrating = false
        if (!alive) return
        try {
          for (const event of deferred) consume(event)
        } catch {
          close('会话数据异常，请检查服务器环境')
          void invoke('detach', { id: conn }).catch(() => {})
        } finally {
          deferred.length = 0
        }
      })
    // Never interleave a background page with an interactive transcript.
    let gaveUpControl = false
    const archives = new Map<string, TurnLog>()
    let supplemental: TurnLog | undefined
    let nativeWait: { id: string; finish: () => void } | undefined
    function nextArchive(r: Room) {
      window.setTimeout(() => {
        if (!alive || channel.current !== conn || rooms.all.get(r.key) !== r || !r.loaded) return
        if (r.busy || r.waiting || r.fetching || !rendering.current) {
          if (r.more && !r.busy)
            window.setTimeout(() => {
              if (alive) nextArchive(r)
            }, 4000)
          return
        }
        write({ op: 'archivePage' }, r)
      }, 400)
    }
    function rejectSwitch(reason: string) {
      if (!alive) return
      close(reason)
      void invoke('detach', { id: conn, drain: true }).catch(() => {})
      if (!chat.pendingSwitch) return
      void rooms.saved
        .then(() => live.current.finishSwitch(chat, reason))
        .catch((e) => live.current.setToast(String(e)))
    }
    function consume(p: Packet) {
      if (
        (p.target && removedSides.has(p.target)) ||
        ((p.type === 'selected' || p.type === 'sideChanged') && removedSides.has(p.id))
      )
        return
      if (hydrating && (deferred.length || ['historyEnd', 'modelsPending', 'loaded'].includes(p.type))) {
        deferred.push(p)
        return
      }
      if (p.type === 'lease' || p.type === 'transferred') {
        gaveUpControl = p.type === 'transferred'
        if (gaveUpControl) {
          exchanges.close()
          for (const room of rooms.all.values()) writer.flush(room)
          void syncHistory(id, true).catch((e) => live.current.setToast('聊天记录待同步 · ' + String(e)))
        }
        if (!gaveUpControl && p.state === 'idle' && main.lease === 'busy') void pullHistory()
        if (gaveUpControl || !['idle', 'busy', 'closed'].includes(p.state || '')) main.failWake()
        main.locked = true
        main.leaseDevice = p.ownerDevice
        main.lease =
          gaveUpControl || p.state === 'closed'
            ? 'closed'
            : p.state === 'busy' || p.state === 'idle'
              ? p.state
              : 'unsupported'
        main.phase = 'closed'
        main.notice = ''
        live.current.activity.set(id, 'closed')
        if (main.launch) rooms.cancelLaunch()
        if (first.current) finishFirst()
        redraw()
        return
      }
      const roomKey = p.side && p.target ? p.target : ''
      if ((p.type === 'acquired' || p.type === 'ready') && main.lease === 'claiming') {
        main.reset('opening')
        main.locked = false
        hydrating = true
        void pullHistory(true).then(() => {
          if (!alive) return
          hydrating = false
          for (const event of deferred.splice(0)) consume(event)
        })
        redraw()
        if (p.type === 'acquired') return
      }
      if (!p.side && p.type === 'nativeItem') {
        ;(supplemental ??= new TurnLog()).apply(p)
        return
      }
      if (!p.side && (p.type === 'loaded' || p.type === 'nativeEnd')) {
        if (supplemental && (p.type === 'loaded' || nativeWait?.id === p.requestId)) {
          if (continuity && replaying) continuity.supplement(supplemental)
          else main.supplement(supplemental)
        }
        supplemental = undefined
        if (p.type === 'nativeEnd') {
          if (nativeWait && nativeWait.id === p.requestId) nativeWait.finish()
          return
        }
      }
      if (continuity && !p.side) {
        if (p.type === 'contextInjected' && p.token) {
          void continuity.injected(p.token)?.catch(() => live.current.setToast('接续状态未能保存'))
          return
        }
        if (p.type === 'contextReceipt' && p.token) {
          void continuity
            .receipt(p.token, !!p.received)
            ?.catch(() => live.current.setToast('接续位置未能保存'))
          return
        }
        if (replaying) {
          if (p.type === 'archiveStart' && pendingReplay) {
            archives.set(roomKey, new TurnLog())
            return
          }
          if (p.type === 'archiveEnd' && pendingReplay) {
            const older = archives.get(roomKey)
            archives.delete(roomKey)
            if (
              p.failed ||
              !older ||
              (p.more && (!p.beforeTurn || pageStarts.has(p.beforeTurn) || !older.size))
            )
              return rejectSwitch('无法核对较早的聊天记录，请重试')
            if (p.beforeTurn) pageStarts.add(p.beforeTurn)
            checkedPages.push(older)
            if (!p.more) {
              const entries = checkedPages.reverse().flatMap((log) => Array.from(log.values()))
              checkedPages.length = 0
              continuity.replay.prepend(new TurnLog(entries))
            }
            hasOlder = !!p.more
            p = pendingReplay
            pendingReplay = undefined
          }
          if (p.type === 'notice' && p.op === 'archivePage' && pendingReplay)
            return rejectSwitch('无法核对较早的聊天记录，请重试')
          if (['item', 'delta', 'output'].includes(p.type)) {
            const older = archives.get(roomKey)
            if (!older || ['userMessage', 'agentMessage', 'turnEnd'].includes(p.kind))
              (older ?? continuity.replay).apply(p)
            return
          }
          if (p.type === 'historyEnd') hasOlder = !!p.more
          if (['historyStart', 'historyEnd'].includes(p.type)) return
          if (p.type === 'loaded') {
            if (
              chat.pendingSwitch &&
              chat.agent === 'codex' &&
              continuity.active.started &&
              !p.locked &&
              !p.busy
            ) {
              continuity.fullReplay = true
              if (hasOlder) {
                pendingReplay = p
                void attached
                  .then(() =>
                    alive && pendingReplay
                      ? invoke('write_terminal', {
                          id: conn,
                          data: JSON.stringify({ op: 'archivePage' }) + '\n',
                        })
                      : undefined,
                  )
                  .catch(() => rejectSwitch('无法核对较早的聊天记录，请重试'))
                return
              }
            }
            replaying = false
            main.more = false
            p = { ...p, resumeOnly: true }
            if (!p.locked) {
              if (p.busy) {
                rejectSwitch('原生会话正在运行，请结束后重试')
                return
              }
              // Do not change permission/model, upload attachments or enqueue
              // input until we know this is precisely the expected native head.
              hydrating = true
              void continuity
                .verify()
                .then(async () => {
                  if (!alive) return
                  if (chat.pendingSwitch) await live.current.finishSwitch(chat)
                  if (!alive) return
                  writer.metadata('', { bound: raw(execution) })
                  hydrating = false
                  consume(p)
                  for (const event of deferred) consume(event)
                  deferred.length = 0
                })
                .catch((e) => rejectSwitch(String(e).replace(/^Error: /, '')))
              return
            }
          }
        } else if (['item', 'delta'].includes(p.type)) p = { ...p, runtime: raw(execution), agent }
      }
      if (p.type === 'archiveStart') {
        archives.set(roomKey, new TurnLog())
        return
      }
      const archive = archives.get(roomKey)
      if (p.type === 'archiveEnd') {
        archives.delete(roomKey)
        const r = rooms.all.get(roomKey)
        if (!archive || !r || p.failed) return
        void saveHistory(historyKey(id), {
          op: 'write',
          room: roomKey,
          prepend: true,
          beforeTurn: p.beforeTurn,
          turns: storedBlocks(archive.blocks, agent),
          complete: !p.more,
        })
          .then(() => {
            if (p.more && alive) nextArchive(r)
            else if (!p.more && !r.locked) publishHistory(id)
          })
          .catch(() => live.current.setToast('较早的聊天记录未能保存'))
        return
      }
      if (archive && p.type === 'item') {
        archive.apply(p)
        return
      }
      if (p.type === 'startupFailure') {
        startup = p
        return
      }
      if (p.type === 'quota') {
        if (chat.agent === 'codex' || main.caps.nativeQuota)
          receiveQuota(
            live.current.servers.quotaOwner,
            choiceFor(chat, live.current.servers.get(slot)?.c),
            (p as Packet & { meters?: unknown }).meters,
            chat.agent === 'codex',
          )
        return
      }
      if (p.type === 'models' || (p.type === 'notice' && p.op === 'models'))
        return pendingModels?.(p.models)
      if (p.type === 'recover') return write({ op: 'recover', turnId: main.resumeTurn })
      if (p.type === 'image') return images.receive(p)
      if (p.type === 'shellData')
        return receive.current?.(Uint8Array.from(atob(p.text), (c) => c.charCodeAt(0)))
      if (p.type === 'shellExit') {
        setTabs((old) => old.filter((k) => k !== terminalTab.id))
        showShell(false)
        if ((p as Packet & { code: number }).code < 0) main.notice = '终端启动失败，请检查工作区权限'
        return redraw()
      }
      if (p.type === 'goal') {
        writer.track(main, p)
        main.caps = { ...main.caps, goal: true }
        if (p.objective && main.draftGoal) rooms.setDraftGoal()
        setGoal(p.objective ? p : undefined)
        return redraw()
      }
      if (p.type === 'sides') {
        const list = (p.rows || []).filter((row: Side) => !removedSides.has(row.id))
        counter.current = Math.max(counter.current, list.length)
        for (const row of list) {
          const r = rooms.all.get(row.id)
          if (r) {
            if (!row.name || row.name === '侧边聊天') row.name = r.title || '侧边聊天'
            r.title = row.name
          }
        }
        setSides(list)
        restoreTabs((t) => (t === 'loading' ? 'known' : t))
        select((prev) => list.find((row) => row.id === prev.id) || prev)
        return
      }
      if (p.type === 'notice' && p.op === 'sides') restoreTabs((t) => (t === 'loading' ? 'done' : t))
      if (p.type === 'sideChanged') {
        writer.metadata(p.id, { archived: p.action === 'archive', name: rooms.all.get(p.id)?.title })
        const r = rooms.all.get(p.id)
        if (r && p.action === 'archive') {
          live.current.taskAlerts.forget(id, r.key)
          setTabs((old) => old.filter((k) => k !== p.id))
          r.reset('closed')
          if (current.current === p.id) {
            openSide(false)
            current.current = ''
            select({ id: '', name: '' })
          }
        }
        return
      }
      if (p.type === 'selected') {
        const key = p.tab || p.id
        if (!key) return
        const r = rooms.get(key)
        if (p.created && p.id && p.id !== r.key) {
          setTabs((old) => old.map((k) => (k === key ? p.id : k)))
          rooms.bind(r, p.id)
        }
        r.title = p.name || r.title
        if (current.current === key) selectRoom(r.key)
        setSides((rows) =>
          rows.some((t) => t.id === r.key) ? rows : [...rows, { id: r.key, name: r.title }],
        )
        return
      }
      if (p.type === 'workerReceipt') return workerReceipt(p.id, p.requestId, p.message)
      if (
        p.type === 'workerPage' ||
        p.type === 'summary' ||
        (p.type === 'notice' && p.op === 'inspect')
      ) {
        const pending = inspection.current
        if (p.requestId && (p.requestId !== pending?.id || (p.target || '') !== pending.parent)) return
        if (p.type === 'notice') {
          inspection.current = undefined
        } else {
          if (pending && p.id !== pending.worker) return
          if (p.type === 'workerPage') {
            if (!pending) return
            const batch = (pending.log ??= new TurnLog())
            for (const e of p.entries || []) batch.apply(e)
            return
          }
          const child = rooms.get('worker:' + p.id)
          const incoming = pending?.log ?? new TurnLog(p.entries)
          if (p.older) child.transcript.prepend(incoming)
          else child.transcript = incoming
          child.more = !!p.more
          child.phase = 'ready'
          writer.track(child, { type: 'historyEnd' } as Packet)
          showShell(false)
          inspect(p)
          return
        }
      }
      if (p.type === 'workerItem' && p.worker) {
        const parent = p.side && p.target ? rooms.all.get(p.target) : main
        if (!parent) return
        const w = p.worker
        const child = rooms.get('worker:' + w.id)
        child.phase = 'ready'
        if (p.entry) {
          const row = p.entry as Packet
          const entry = row.kind === 'userMessage' && row.requestId ? { ...row, id: row.requestId } : row
          child.transcript.apply(entry)
          writer.track(child, { ...entry, type: entry.type || 'item' })
        }
        const previous = parent.agents.get(w.id)
        if (
          !previous ||
          previous.busy !== w.busy ||
          previous.name !== w.name ||
          previous.model !== w.model ||
          previous.effort !== w.effort
        ) {
          parent.agents = new Map(parent.agents).set(w.id, { ...previous, ...w })
          if (!w.busy) writer.flush(child)
          redraw()
        }
        if (selectedWorker.current === w.id)
          setSummary((old) =>
            old?.id === w.id
              ? {
                  ...old,
                  worker: w,
                  name: w.name,
                  status: w.busy ? 'active' : 'idle',
                  guide: w.busy ? old.guide : undefined,
                }
              : old,
          )
        return
      }
      if (p.type === 'sideError') {
        const target = p.tab || p.target
        const r = target ? rooms.all.get(target) : undefined
        const error = p.message || '侧聊暂不可用'
        if (!r) {
          main.notice = error
          return redraw()
        }
        if (p.requestId) exchanges.settle(p.requestId, 'release')
        if (p.requestId && r.delivery.pending?.id === p.requestId)
          r.delivery.fail(p.requestId, error, p.uncertain)
        else if (p.locked) r.locked = true
        else r.notice = error
        if (r !== main && r.phase === 'opening') {
          r.phase = 'closed'
          r.opening = false
        }
        if (!view.current?.querySelector('.thread-companion')) main.notice = error
        return redraw()
      }
      // A delayed event must never fall through to whichever tab has focus.
      if (p.side && !p.target) return
      const r = p.side ? rooms.all.get(p.target!) : main
      if (!r) return
      if (p.type === 'itemOutput') {
        const entry = r.outputs.receive(p, r.transcript)
        if (entry) {
          writer.track(r, entry)
          redraw()
        }
        return
      }
      if (p.type === 'nativeReadState') {
        r.readRevision = p.unread ? p.token : undefined
        if (!p.side)
          live.current.mark(id, !!p.unread && !(rendering.current && live.current.active === id))
        redraw()
        return
      }
      if (
        p.type === 'nativeState' &&
        !p.side &&
        ['archived', 'deleted', 'unarchived'].includes(p.state || '')
      ) {
        live.current.onSubmitted(id, true)
        if (p.state === 'deleted' || p.state === 'archived') {
          r.locked = true
          r.delivery.pause()
        }
      }
      if (p.type === 'title' && p.name && r === main) {
        if (transfer) return
        const m = live.current
        const c = m.servers.get(slot)?.c
        if (protocol(chat.agent) === 'acp') {
          const name = p.name
          // Coalesce the initial prompt label and a provider title from the same turn.
          clearTimeout(titleTimer)
          titleTimer = window.setTimeout(() => {
            const model = live.current
            const current = model.profile.chats.find((row) => row.id === id)
            if (
              current &&
              !current.customName &&
              !current.imported &&
              current.name !== name &&
              (current.name === p.previous ||
                /^(?:新对话|empty conversation|new chat|untitled)(?: \d+)?$/i.test(current.name))
            )
              void model
                .save({ type: 'chat', chat: { ...current, name } }, undefined, true)
                .catch(() => model.setToast('对话标题保存失败'))
          }, 200)
        } else if (c?.station && !c.profile.nativeSync) {
          const current = m.profile.chats.find((row) => row.id === id)
          if (
            current &&
            !current.customName &&
            !current.imported &&
            (p.external || current.name === p.previous || /^新对话(?: \d+)?$/.test(current.name))
          )
            void m.save({ type: 'chat', chat: { ...current, name: p.name } })
        } else m.onSubmitted(id, true)
        return
      }
      if (p.type === 'title' && p.name) {
        r.title = p.name
        setSides((old) => old.map((row) => (row.id === r.key ? { ...row, name: r.title } : row)))
      }
      if (p.type === 'loaded') r.opening = false
      if (r.launch && p.type === 'notice' && p.requestId === r.launch.letter.id) {
        r.launch = undefined
        r.stopping = false
      }
      if (r.launch?.dispatched && p.type === 'working') {
        if (r.stopping) {
          write({ op: 'stop', expectedTurnId: p.turnId }, r)
        }
      }
      if (p.invalidContext && p.requestId) exchanges.settle(p.requestId, 'release')
      if (
        p.invalidContext &&
        p.requestId &&
        rooms.recoverUpload(r, p.requestId, p.message || '请检查引用')
      )
        return redraw()
      const waiting = r.waiting
      const failed = p.type === 'done' && p.status === 'failed' && r.turn === p.turnId && r.busy
      const retrying = r.retrying
      const completed =
        p.type === 'done' && p.status === 'completed' && p.turnId && r.turn === p.turnId && r.busy
      controlEvents.reconcile(r, p)
      if (r.control) advanceControl(r, p)
      if (r.receive(p, r.log, memory) && r === main) {
        saveSelection()
        live.current.onSubmitted(id)
      } else if (
        r === main &&
        !first.current &&
        created.current === undefined &&
        ((p.type === 'permission' && p.confirmed) || (p.type === 'controls' && !p.saving))
      )
        saveSelection()
      if (p.type === 'done' || p.type === 'loaded' || p.type === 'controls')
        r.flushConfig((cmd) => write(cmd, r))
      exchanges.observe(r, p)
      writer.track(r, p)
      if (chat.agent === 'codex' && r.more && ['loaded', 'done'].includes(p.type)) {
        void historyPage(id, r.key, undefined, 1)
          .then((page) => {
            if (alive && !page.complete) nextArchive(r)
          })
          .catch(() => {})
      }
      if (
        r === main &&
        r.loaded &&
        !r.busy &&
        !r.previewOnly &&
        !r.locked &&
        (p.type === 'done' || p.type === 'loaded' || p.type === 'reverted')
      ) {
        const saved = previewText(r.transcript, identity, r)
        if (saved !== lastPreview.current) {
          lastPreview.current = saved
          void savePreview(draft.key, saved).catch(() => {
            lastPreview.current = ''
          })
        }
      }
      const pending = p.type === 'approval' && !waiting && r.waiting
      if (waiting && !r.waiting && !completed && !failed) live.current.taskAlerts.forget(id, r.key)
      if (
        (pending || completed || failed) &&
        (!document.hasFocus() ||
          document.hidden ||
          (r.key ? r.key !== reading.current.side : !reading.current.main))
      ) {
        if (r.key && (completed || failed)) memory.markUnread(r.key, true)
        live.current.taskAlerts.alert(
          id,
          r.key,
          chat.agent,
          pending ? (p.questions?.length ? 'answer' : 'approve') : failed ? 'failed' : 'done',
        )
      }
      if (
        completed &&
        r.caps.prediction &&
        r.canPredict &&
        r.log?.clientHeight &&
        rendering.current &&
        live.current.active === id &&
        !live.current.popup &&
        document.visibilityState === 'visible' &&
        document.hasFocus()
      )
        r.predictionTurn = p.turnId
      if (p.type === 'loaded' && r === main && !r.locked) live.current.onReady(id, 'ready')
      if (
        r === main &&
        r.loaded &&
        !r.locked &&
        (p.type === 'loaded' || p.type === 'commands' || (p.type === 'controls' && !p.saving))
      ) {
        const key = choiceFor(chat, live.current.servers.get(slot)?.c)
        const project = live.current.profile.projects.find((q) => q.id === chat.projectId)
        const program = live.current.programs(project).find((q) => q.key === key)
        if (program && (!chat.projectId || project))
          rememberProgram(programScope(key, live.current.profile.account, project, program), {
            settings: r.settings,
            controls: r.controls,
            skills: r.skills,
            commands: r.commands,
            descriptions: r.descriptions,
            caps: r.caps,
          })
      }
      if (r === main && first.current && p.type === 'notice' && p.op === 'configure')
        finishFirst(p.message || 'Agent 设置未确认')
      // Incoming decisions update the owning room only. Focus, zoom,
      // terminal selection and the user's current editor are local choices.
      if (p.type === 'item' || p.type === 'delta' || p.type === 'output' || p.type === 'thinking') {
        if (retrying !== r.retrying) redraw()
        else if (rendering.current) r.repaint?.()
        return
      }
      status()
      redraw()
    }
    function close(reason?: string, needsSetup = false, locked = false) {
      if (!alive) return
      const released = locked && (gaveUpControl || main.lease === 'closed')
      alive = false
      journalChanged.current = undefined
      stopWatching()
      inspection.current = undefined
      exchanges.close()
      controlEvents.close()
      for (const r of rooms.all.values()) settleControl(r)
      window.removeEventListener('online', resume)
      window.removeEventListener('panetide:resume-connections', resume)
      channel.current = ''
      images.close()
      unbind?.()
      pendingModels?.()
      if (main.launch?.dispatched) main.launch = undefined
      else if (main.launch) rooms.cancelLaunch(reason)
      for (const r of rooms.all.values()) {
        r.opening = false
        r.reset('closed')
      }
      restoreTabs('start')
      // The transport owns the live terminal, not the tabs or reading state.
      setTabs((old) => old.filter((k) => k !== terminalTab.id))
      showShell(false)
      inspect(undefined)
      main.locked = locked
      main.lease = locked ? (released ? 'closed' : 'unsupported') : undefined
      if (reason) {
        if (activeTurn || first.current || Array.from(rooms.all.values()).some((r) => r.wakeLetter))
          main.requested = true
        for (const r of rooms.all.values()) if (r !== main || !released) r.failWake()
        if (first.current) finishFirst()
        main.needsSetup = needsSetup
        main.notice = locked ? '' : reason
        live.current.activity.set(id, 'closed')
        redraw()
      }
    }
    const data = new Channel<ArrayBuffer>((chunk) => {
      if (!alive) return
      noteTraffic(slot)
      try {
        const lines = decoder.decode(chunk, { stream: true }).split('\n')
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          buffered += line.length
          if (buffered > 64 * 1024 * 1024) throw Error()
          if (i === lines.length - 1) {
            if (line) parts.push(line)
            break
          }
          if (parts.length) parts.push(line)
          const packet = parts.length ? parts.join('') : line
          parts.length = buffered = 0
          consume(JSON.parse(packet))
        }
        void invoke('ack_terminal', { id: conn, bytes: chunk.byteLength, active: activeTurn }).catch(
          () => {},
        )
      } catch {
        close('会话数据异常，请检查服务器环境')
        void invoke('detach', { id: conn }).catch(() => {})
      }
    })
    let retryTimer = 0
    const exit = new Channel<number>((code) => {
      if (!alive) return
      if (gaveUpControl) {
        close('对话已在另一台设备上打开', false, true)
        return
      }
      if (code === 255 && !station)
        window.dispatchEvent(new CustomEvent('panetide:ssh-check', { detail: slot }))
      if (
        [0, 85, 87, 255].includes(code) &&
        (main.loaded || main.everLoaded || main.transcript.size > 0) &&
        !first.current &&
        !Array.from(rooms.all.values()).some(
          (r) =>
            r.busy ||
            r.waiting ||
            r.launch ||
            r.wakeLetter ||
            r.delivery.pending ||
            r.delivery.rows.length,
        )
      ) {
        close()
        live.current.activity.set(id, 'idle')
        redraw()
        return
      }
      if (
        ((station && code === 255) || code === 0 || code === 85 || code === 87) &&
        main.loaded &&
        !main.locked &&
        Date.now() - lastAutoRetry.current > 30000
      ) {
        lastAutoRetry.current = Date.now()
        close()
        main.reset('opening')
        redraw()
        retryTimer = window.setTimeout(() => retry((c) => c + 1), 800)
        return
      }
      if (startup && !main.transcript.size) main.requested = true
      const result = sessionExit(code, agent, startup?.op, startup?.rpcCode, startup?.message)
      if (continuity && [77, 81, 83].includes(code))
        return rejectSwitch('原生会话无法安全恢复，请转换为新对话')
      close(result.message, result.setup, result.locked)
      main.issue = result.issue
    })
    const attach = async () => {
      let restoreOnly = main.everLoaded || !!continuity?.active.started
      if (continuity) {
        await syncHistory(id)
        const stored = await historyPage(id)
        if (!stored.complete) throw Error('原对话记录未同步完整，请重试')
        if (alive && stored.turns.length && !main.busy) {
          main.showDisk(new TurnLog(stored.turns.flatMap((b) => b.items)), stored.before ?? undefined)
          redraw()
        }
        restoreOnly ||=
          stored.meta?.bound === raw(execution) ||
          stored.turns.some((t) => t.items.some((e) => e.runtime === raw(execution)))
        if (!alive) return
      }
      return invoke('attach', {
        structured: true,
        workspace: chat.workspace,
        request: {
          chatId: raw(execution),
          channelId: conn,
          restoreOnly,
          rows: 24,
          cols: 80,
          takeover: false,
          fresh: !continuity && live.current.fresh.current.has(id),
        },
        data,
        exit,
      })
    }
    const attached = attach()
      .then(() => {
        if (!alive) void invoke('detach', { id: conn }).catch(() => {})
      })
      .catch((e) => {
        if (!alive) return
        if (chat.pendingSwitch && /缺少可验证|原始对话|原生会话|原生编号/.test(String(e)))
          return rejectSwitch('原生会话不可用，请转换为新对话')
        close(String(e), false, /对话正在另一台设备上使用/.test(String(e)))
        main.issue = { stage: '建立会话' }
      })

    let detached = false
    const list = () => Array.from(rooms.all.values())
    const running = () => list().some((r) => r.busy || r.waiting)
    const sessions = live.current.liveChats.current
    const entry = {
      running,
      log: () => main.transcript,
      occupied: () =>
        !!(
          main.locked ||
          main.transport ||
          list().some((r) => r.delivery.pending || r.delivery.rows.length || r.opening)
        ),
      snapshot: async () => {
        if (main.more && !(await historyPage(id)).complete)
          await pages(main, () => write({ op: 'older' }))
        if (main.loaded && !main.busy && main.caps.nativeRead && !nativeWait && !continuity) {
          await new Promise<void>((resolve) => {
            const requestId = crypto.randomUUID()
            const finish = () => {
              clearTimeout(timer)
              nativeWait = undefined
              resolve()
            }
            const timer = window.setTimeout(finish, 5000)
            nativeWait = { id: requestId, finish }
            write({ op: 'nativeHistory', requestId })
          })
        }
        writer.flush(main)
      },
      attention() {
        const notes: { side: string; priority: number }[] = []
        for (const r of list()) {
          const waiting = Array.from(r.approvals.values())
          const priority = waiting.length
            ? waiting.every((a) => a.questions?.length)
              ? 1
              : 0
            : r.handoff
              ? 2
              : r.failedTurn ||
                  (!r.quietIdle && (r.transport === 4 || r.issue || r.modelWait === 'unavailable'))
                ? 3
                : undefined
          if (priority !== undefined) notes.push({ side: r.key, priority })
        }
        for (const side of memory.unread)
          if (!notes.some((n) => n.side === side)) notes.push({ side, priority: 4 })
        return notes
      },
      resumeTransport() {
        main.requested = true
        if (!alive || !main.transport) return false
        void invoke('resume_transport', { id: conn }).catch(() => {})
        return true
      },
      selected: () => selectedOptions(main.settings, main.controls),
      remove() {
        if (!alive) return
        for (const r of list()) {
          r.delivery.pause()
          if (r.busy || r.waiting) write({ op: 'stop' }, r)
        }
        clearTimeout(retryTimer)
        close()
        detached = true
        return attached.then(() => invoke('detach', { id: conn, drain: true })).then(() => rooms.saved)
      },
      async release(stopRunning: boolean) {
        const restore = () => {
          if (sessions.get(id) === entry) retry((n) => n + 1)
        }
        await attached
        if (sessions.get(id) !== entry) throw Error('对话状态已变化，请重试')
        if (alive && (first.current || list().some((r) => r.delivery.pending || r.opening)))
          throw Error('消息正在发送或连接中，请稍后重试')
        if (running() && !stopRunning) throw Error('任务刚刚开始，请重新确认删除')
        for (const r of list()) {
          r.delivery.pause()
          if (r.busy || r.waiting) write({ op: 'stop' }, r)
        }
        const until = Date.now() + 3600
        while (running() && alive && Date.now() < until)
          await new Promise((resolve) => setTimeout(resolve, 45))
        if (running()) throw Error('任务尚未停止，请稍后重试')
        if (sessions.get(id) !== entry) throw Error('对话状态已变化，请重试')
        clearTimeout(retryTimer)
        close()
        detached = true
        try {
          await invoke('detach', { id: conn, drain: true })
          await rooms.saved
        } catch (e) {
          restore()
          throw e
        }
        return restore
      },
    }
    sessions.set(id, entry)
    idleRelease.current = () => {
      // The last decision is synchronous with dispatch. A pending approval,
      // steering request or new turn can never be stopped by a UI timer.
      if (
        !alive ||
        rendering.current ||
        sessions.get(id) !== entry ||
        first.current ||
        !main.loaded ||
        main.locked ||
        list().some(mustKeep)
      )
        return false
      clearTimeout(retryTimer)
      close()
      detached = true
      retire(true)
      void invoke('detach', { id: conn, drain: true })
        .then(() => {
          if (!rendering.current && !channel.current) live.current.onReady(id, 'retired')
        })
        .catch(() => {
          if (channel.current === '') retire(false)
        })
      return true
    }
    return () => {
      idleRelease.current = () => false
      if (sessions.get(id) === entry) sessions.delete(id)
      clearTimeout(retryTimer)
      close()
      if (!detached) void invoke('detach', { id: conn }).catch(() => {})
    }
  }, [
    !!page,
    standby,
    connected,
    cycle,
    id,
    slot,
    rooms,
    sourceRoute,
    generation,
    disconnected,
    dormant,
  ])
  useLayoutEffect(() => {
    if (foreground) {
      if (parked) park(false)
      if (retired) retire(false)
      for (const r of rooms.all.values()) r.transcript.restore()
    }
    if (page) return
    model.retention.track(rooms, {
      stage: () => {
        if (rendering.current) return 'visible'
        if (
          first.current ||
          tabs.includes(terminalTab.id) ||
          goal?.status === 'active' ||
          Array.from(rooms.all.values()).some(mustKeep)
        )
          return 'busy'
        return main.loaded &&
          main.caps.recoverable &&
          !main.locked &&
          !main.resumeOnly &&
          !retired &&
          !disconnected &&
          connected &&
          !!channel.current
          ? 'restorable'
          : 'idle'
      },
      park: () => {
        images.trim()
        park(true)
      },
      compact: () => {
        for (const r of rooms.all.values()) {
          r.edits.clear()
          void r.transcript.compact()
        }
      },
      retire: () => idleRelease.current(),
    })
  })
  useLayoutEffect(() => () => model.retention.forget(rooms), [model.retention, rooms])
  const directory = () =>
    inspect({ id: '', name: '子智能体', kind: 'directory', type: 'summary', text: '' })
  const split = sideOpen || !!summary || shell
  const full = expanded && (sideOpen || shell) && !summary
  // Opening a chat clears its visible notices, never a pending approval in
  // another tab. A hidden side chat can remain busy in the background.
  const viewed = foreground && model.active === id && !model.popup
  const visibleSide = viewed && sideOpen && !shell && !summary ? selected.id : ''
  reading.current = { main: viewed && !full, side: visibleSide }
  useEffect(() => {
    if (!viewed) return
    const seen = () => {
      if (document.hidden || !document.hasFocus()) return
      if (!full) live.current.taskAlerts.forget(id, '')
      if (visibleSide) {
        live.current.taskAlerts.forget(id, visibleSide)
        if (memory.markUnread(visibleSide, false)) redraw()
      }
    }
    seen()
    window.addEventListener('focus', seen)
    return () => window.removeEventListener('focus', seen)
  }, [viewed, full, visibleSide, id])
  const hit = model.searchState.current.target
  useEffect(() => {
    if (hit?.chat !== id || !foreground || model.active !== id) return
    if (!hit.room) {
      if (expanded) zoom(false)
      return
    }
    if (temporary(hit.room) || hit.room.startsWith('worker:') || hit.room === terminalTab.id) return
    if (sideOpen && selected.id === hit.room && !summary) return
    if (
      !connected ||
      sides.some((s) => s.id === hit.room) ||
      tabs.includes(hit.room) ||
      main.caps.sideChat
    ) {
      chooseSide(hit.room)
    }
  }, [hit, id, foreground, model.active, connected, sides, main.caps.sideChat])
  const destination = model.taskAlerts.destination
  useEffect(() => {
    if (destination?.id !== id || !foreground || !main.loaded || model.active !== id) return
    const target =
      destination.side === ':last'
        ? selected.id || tabs.find((k) => k !== terminalTab.id) || sides.find((s) => !s.archived)?.id
        : destination.side
    if (destination.side === ':last' && !target) {
      model.setToast('还没有侧边聊天')
      model.taskAlerts.clear()
      return
    }
    if (target) {
      if (restoringTabs !== 'done' && main.caps.sideChat && !rooms.all.has(target)) return
      if (rooms.all.has(target) || sides.some((s) => s.id === target && !s.archived)) chooseSide(target)
    } else {
      inspect(undefined)
      showShell(false)
      zoom(false)
      if (view.current && view.current.clientWidth <= 760) openSide(false)
    }
    requestAnimationFrame(() => {
      if (live.current.active !== id) return
      const container = view.current?.querySelector(target ? '.thread-companion' : '.thread-main')
      const input = container?.querySelector<HTMLElement>(
        '.thread-approval input,.thread-approval textarea,.thread-editor textarea:enabled',
      )
      input?.focus({ preventScroll: true })
    })
    model.taskAlerts.clear()
  }, [destination, foreground, id, model.active, main.loaded, restoringTabs, sides])
  const side = selected.id ? rooms.all.get(selected.id) : undefined
  const guide = summary?.id && summary.guide ? rooms.get('worker:' + summary.id) : undefined
  const workers = main.agents
  const viewRow = (id: string): Side => {
    if (id === terminalTab.id) return terminalTab
    const r = rooms.all.get(id),
      prior = sides.find((s) => s.id === id)
    return {
      id,
      name: r?.title || prior?.name || '侧边聊天',
      draft: temporary(id),
      busy: r?.loaded ? r.busy : prior?.busy,
      waiting: r?.waiting,
      unread: memory.unread.includes(id),
      archived: prior?.archived,
    }
  }
  const directoryRows = [
    ...sides.map((s) => viewRow(s.id)),
    ...Array.from(rooms.all.values())
      .filter((r) => r !== main && r.waiting && !temporary(r.key) && !sides.some((s) => s.id === r.key))
      .map((r) => viewRow(r.key)),
    ...Array.from(rooms.all.values())
      .filter(
        (r) =>
          temporary(r.key) &&
          (r.text ||
            r.pastes.length ||
            r.quote ||
            r.refs.length ||
            r.files.length ||
            r.delivery.rows.length),
      )
      .map((r) => ({ ...viewRow(r.key), name: r.text.slice(0, 50) || r.title || '未发送的草稿' })),
  ]

  const props = {
    visible: foreground,
    foreground: foreground && model.active === id && !model.popup,
    saveSelection,
    sendEdit: dispatch,
    model,
    chat,
    blocked,
    external,
    memory,
    rooms,
    id,
    agent,
    startSide: (letter?: Letter) => {
      if (!letter) return chooseSide('')
      if (
        !main.loaded ||
        main.locked ||
        !main.caps.sideChat ||
        main.transport ||
        letter.state !== 'queued' ||
        letter.revision !== undefined ||
        letter.expectedTurnId ||
        !main.delivery.rows.includes(letter) ||
        main.delivery.pending === letter
      )
        return
      const key = 'draft:' + crypto.randomUUID()
      const next = rooms.get(key)
      next.text = letter.text
      next.quote = letter.quote || ''
      next.source = letter.source || ''
      next.files = letter.files
      next.refs = letter.refs || []
      next.edits.restore = [next.text.length, next.text.length]
      // One persistence transaction for the new draft and removed outbox row.
      main.delivery.remove(letter.id)
      chooseSide(key)
    },
    querySkills: (room: Room) => write({ op: 'skills' }, room),
  }
  function reconnect() {
    main.requested = true
    if (main.transport && channel.current) {
      void onServer(slot)('resume_transport', { id: channel.current }).catch(() => {})
      return
    }
    live.current.resumeChat(id)
    if (connected) retry((c) => c + 1)
    else
      void model.servers.connect(slot).catch((e) => {
        for (const room of rooms.all.values()) room.failWake()
        main.notice = String(e)
        redraw()
      })
  }
  useLayoutEffect(() => {
    const pane = view.current?.closest<HTMLElement>('.pane')
    if (!pane) return
    pane.style.setProperty('--pt-side', memory.width + '%')
    return () => {
      pane.style.removeProperty('--pt-side')
    }
  }, [])
  return (
    <LinkSource.Provider value={linkSource}>
      <ConversationImages source={images}>
        <div
          ref={view}
          className={page ? 'thread-view new-chat' : 'thread-view'}
          data-paused={!foreground || undefined}
          data-split={split}
          data-full={full}
        >
          {((main.caps.sideChat && main.loaded) ||
            workers.size > 0 ||
            tabs.length > 0 ||
            sides.length > 0) && (
            <Companions
              readOnly={readOnlySides}
              sideEnabled={!!main.caps.sideChat}
              shell={chat.workspace || !main.caps.sideChat ? undefined : terminal}
              rows={directoryRows}
              mainWaiting={main.waiting}
              tabs={tabs.map(viewRow)}
              current={shell ? terminalTab.id : selected.id}
              closeTab={closeTab}
              removeSide={
                readOnlySides &&
                (main.locked ||
                  !!external ||
                  chat.agent !== 'codex' ||
                  (connected && !disconnected && !main.transport))
                  ? undefined
                  : (key) => {
                      if (
                        !key ||
                        temporary(key) ||
                        key === terminalTab.id ||
                        viewRow(key).busy ||
                        viewRow(key).waiting
                      )
                        return
                      removedSides.add(key)
                      model.removeSide(chat, key)
                      writer.removeRoom(key)
                      model.taskAlerts.forget(id, key)
                      memory.forgetRoom(key)
                      if (tabs.includes(key)) closeTab(key)
                      const room = rooms.all.get(key)
                      if (room) rooms.forget(room)
                      setSides((old) => old.filter((s) => s.id !== key))
                      if (!readOnlySides) write({ op: 'side', action: 'release', id: key })
                    }
              }
              agents={Array.from(workers.values())}
              switchTo={chooseSide}
              inspect={() => {
                showShell(false)
                directory()
              }}
              write={write}
              visible={(shell || sideOpen) && !summary}
              close={() => {
                showShell(false)
                openSide(false)
                zoom(false)
              }}
              expanded={full}
              zoom={() => zoom(!expanded)}
            />
          )}
          {split && (
            <div
              className="pt-divider"
              role="separator"
              aria-label="调整面板宽度"
              aria-orientation="vertical"
              onDoubleClick={() => {
                view.current?.closest<HTMLElement>('.pane')?.style.setProperty('--pt-side', '50%')
                memory.resize(50)
              }}
              onPointerDown={(e) => {
                if (e.button !== 0 || !e.isPrimary || e.ctrlKey) return
                const pane = view.current?.closest<HTMLElement>('.pane')
                if (!pane || !view.current) return
                const box = view.current.getBoundingClientRect()
                let width = memory.width
                document.body.classList.add('resizing', 'ew')
                pointer(
                  e,
                  (x) => {
                    width = Math.max(30, Math.min(70, ((box.right - x) * 100) / box.width))
                    pane.style.setProperty('--pt-side', width + '%')
                  },
                  (cancel) => {
                    document.body.classList.remove('resizing', 'ew')
                    if (cancel) pane.style.setProperty('--pt-side', memory.width + '%')
                    else memory.resize(width)
                  },
                )
              }}
            />
          )}
          {(!suspended || main.approvals.size > 0) && (
            <RenderGuard label="主对话" key={main.clientKey}>
              <RoomView {...props} page={page} room={main} goal={goal} write={write} retry={reconnect} />
            </RenderGuard>
          )}
          {tabs.includes(terminalTab.id) && (
            <Shell
              hidden={!shell || !!summary}
              receive={receive}
              look={model.saved.look}
              write={write}
            />
          )}
          {summary && (
            <section className="thread-companion">
              <header>
                <div className="pt-worker-tab">
                  {summary.id ? (
                    <>
                      <button aria-label="返回子智能体" onClick={directory}>
                        <ArrowLeft size={14} />
                      </button>
                      <Mark id={summary.id} />
                    </>
                  ) : (
                    <UsersRound size={15} />
                  )}
                  <span>{summary.name}</span>
                </div>
                {summary.id && !main.acp && (
                  <button
                    className="pt-refresh"
                    onClick={() =>
                      write(
                        { op: 'inspect', id: summary.id },
                        rooms.all.get(summary.target || '') || main,
                      )
                    }
                  >
                    刷新
                  </button>
                )}
                <button className="icon" aria-label="关闭子代理" onClick={() => inspect(undefined)}>
                  <X size={15} />
                </button>
              </header>
              {summary.id ? (
                <>
                  <div className="thread-log">
                    <div className="thread-column">
                      <div className="thread-state">
                        {[
                          summary.status === 'active' ? '运行中' : '最近消息',
                          summary.worker?.model,
                          summary.worker?.effort,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                      {summary.more && (
                        <button
                          className="pt-refresh"
                          onClick={() =>
                            write(
                              { op: 'inspect', id: summary.id, older: true },
                              rooms.all.get(summary.target || '') || main,
                            )
                          }
                        >
                          加载更早消息
                        </button>
                      )}
                      <SummaryTimeline
                        log={rooms.get('worker:' + summary.id).transcript}
                        inspect={(id) => write({ op: 'inspect', id })}
                      />
                    </div>
                  </div>
                  {guide && (
                    <div className="thread-column thread-foot">
                      {guide.notice && (
                        <div role="status" className="thread-state">
                          {guide.notice}
                        </div>
                      )}
                      <Editor
                        key={guide.clientKey}
                        room={guide}
                        book={rooms}
                        id={id}
                        side
                        agent={agent}
                        model={model}
                        ready={rooms.restored && !blocked && !guide.guidance}
                        value={guide.text}
                        update={(v, k, s) => rooms.edit(guide, v, k, s)}
                        refs={[]}
                        reference={() => {}}
                        prompts={() => []}
                        canSend={!!guide.hasText && !blocked && !guide.guidance}
                        busy={false}
                        stop={() => {}}
                        configure={() => {}}
                        send={() => {
                          const parent = rooms.all.get(summary.target || '')
                          if (
                            !guide.hasText ||
                            guide.guidance ||
                            !parent?.loaded ||
                            !channel.current ||
                            blocked
                          )
                            return
                          guide.guidance = crypto.randomUUID()
                          guide.progress = expand(guide)
                          guide.notice = ''
                          redraw()
                          write(
                            {
                              op: 'guideWorker',
                              id: summary.id,
                              expectedTurnId: summary.guide,
                              requestId: guide.guidance,
                              text: guide.progress,
                            },
                            parent,
                          )
                        }}
                      />
                    </div>
                  )}
                </>
              ) : (
                <AgentList
                  agents={Array.from(workers.values())}
                  inspect={(id) => write({ op: 'inspect', id })}
                />
              )}
            </section>
          )}
          {sideOpen && !shell && !summary && side && (!suspended || side.approvals.size > 0) && (
            <RenderGuard label="侧边聊天" key={side.clientKey}>
              <RoomView
                {...props}
                room={side}
                write={(cmd) => write(cmd, side)}
                retry={() =>
                  main.loaded && !main.locked && !main.transport ? chooseSide(side.key) : reconnect()
                }
              />
            </RenderGuard>
          )}
        </div>
      </ConversationImages>
    </LinkSource.Provider>
  )
}

// Only the receiving transcript needs a React update for streamed output.
// Menus, text selection, drafts and unrelated panes keep their current tree.
