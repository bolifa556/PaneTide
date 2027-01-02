import {
  bindingKey,
  canAccess,
  checkpoint,
  cloneHistory,
  programKey,
  projectTransfers,
  resolveWorkspace,
  sourceWorkspace,
  through,
  transferOf,
  runtimeId,
  missing,
} from './chat/continuation'
import { useConsultations } from './chat/consultation'
import type { Transfer, NativeBinding } from './types'
import type { ProgramOption } from './newChat'
import { TurnLog, type Entry } from './chat/turnLog'
import {
  syncHistory,
  cancelHistory,
  removeHistory,
  historyPage,
  historyLog,
  saveHistory,
} from './chat/library'
import { branchTitle } from './branchTitle'
import { recentIdentity, readPreview } from './chat/recent'
import { copyTranscript, transcriptText } from './chat/transcript'
import { loadPreview } from './drafts'
import { agentTitle, protocol } from './agents'
import {
  canGroup,
  mergeProjects,
  serverIdentity,
  serverMatches,
  type ProjectBindings,
} from './workspaceMoves'
import {
  availablePrograms,
  choosePage,
  choiceFor,
  isPage,
  type ComposePage,
  type FirstPost,
} from './newChat'
import type { Rooms } from './chat/room'
import { preferences } from './desktopStore'
import { stationChange, removalConfirmed } from './useServers'
import { Retention } from './chat/retention'
import { forgetChatView } from './chat/viewState'
import { discardDraft, pageKey, draftKey, branchDraft } from './drafts'
import { useSharedChoices } from './sharedChoices'
import { useStations } from './useStations'
import { useServers } from './useServers'
import { raw, local, slotOf, wireSlot, onServer } from './routes'
import { invoke } from '@tauri-apps/api/core'
import { useTaskAlerts } from './chat/taskAlerts'
import { useActivity } from './activity'
import { captureBoard } from './boardMotion'
import { shortcutsFor } from './shortcuts'
import type { useWallpaper } from './wallpaper'

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Account, Chat, Connection, Project, Workspace } from './types'
import { checkRemoval, deleteChat, stop, changeSlot, update, type Change } from './api'
import {
  applyLook,
  restoreLook,
  lastAppearance,
  themes,
  rememberAppearance,
  setMaterial,
  syncControlColors,
  setWindowOpacity,
  type Look,
} from './preferences'
import { presetTree, selectPanes, type Preset } from './paneLayouts'
import { dock, ids, leaf, prune, restore, type Tree, type Edge } from './layout'

type View = 'plugins' | 'appearance' | 'remote' | 'identity'
type Popup =
  | { kind: 'search'; project?: Project }
  | { kind: 'removeProject'; project: Project }
  | { kind: 'project'; project?: Project }
  | { kind: 'rename'; chat: Chat }
  | { kind: 'stop'; chat: Chat }
  | { kind: 'logout' }
  | { kind: 'directory' }
  | {
      kind: 'transfer'
      chat: Chat
      branch: boolean
      turn?: string | null
      item?: Entry
      newOnly?: boolean
      preferred?: string
      reason?: string
    }
type Position = { tree: Tree; active: string }
type LayoutStep = Position & { blanks: ComposePage[] }
type Removal = {
  side?: string
  id: string
  root: string
  native?: boolean
  ids?: string[]
  local?: boolean
  draft?: string
  thread?: string
  scope?: string
  program?: string
  created?: number
  agent: Chat['agent']
  revision?: number
}
function validCompanion(m: Removal) {
  return (
    m.agent === 'codex' &&
    typeof m.side === 'string' &&
    /^[a-zA-Z0-9-]+$/.test(m.side) &&
    m.side !== m.id &&
    m.side !== m.root &&
    m.side !== m.thread
  )
}
type Local = ProjectBindings & {
  view: View | null
  zoom: string | null
  original?: Position
  home: boolean
  pages: ComposePage[]
  defaultAgent?: string
  projectAgents: Record<string, string>
  removals: Removal[]
  disconnected: string[]
  nativeInput: string[]
  locked: string[]
  tree: Tree | null
  active: string
  folded: string[]
  width: number
  unread: string[]
  sidebar: boolean
  look: Look
}
function readLayout(c: Connection, key: string, loading: string[]): Local {
  let raw: Partial<Local> = {}
  try {
    raw = JSON.parse(preferences.getItem(key) ?? '{}') || {}
    const stored = preferences.getItem(key + '.removals')
    if (stored != null) raw.removals = JSON.parse(stored)
    else if (Array.isArray(raw.removals))
      raw.removals = raw.removals.map((row) => ({ ...row, native: false }))
  } catch {
    /* invalid saved view */
  }
  const valid = new Set(c.profile.chats.filter((chat) => !chat.archived).map((chat) => chat.id))
  if (loading.length) {
    // Only preserve placeholders for saved servers while they reconnect.
    const walk = (node: unknown, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 80) return
      const n = node as Tree
      if (n.kind === 'leaf' && typeof n.id === 'string' && loading.includes(slotOf(n.id)))
        valid.add(n.id)
      if (n.kind === 'split') {
        walk(n.a, depth + 1)
        walk(n.b, depth + 1)
      }
    }
    walk(raw.tree)
    walk(raw.original?.tree)
  }
  const pages = (Array.isArray(raw.pages) ? raw.pages : []).filter(
    (p) => p && isPage(p.id) && typeof p.choice === 'string',
  )
  for (const page of pages) valid.add(page.id)
  const tree = restore(raw.tree, valid)
  const origin = tree && restore(raw.original?.tree, valid)
  const original = origin
    ? {
        tree: origin,
        active:
          raw.original && ids(origin).includes(raw.original.active)
            ? raw.original.active
            : ids(origin)[0],
      }
    : undefined
  const last = lastAppearance()
  const fallback = last.wall && last.wall !== key ? { ...last.look, scene: 3 } : last.look
  const active = raw.active && ids(tree).includes(raw.active) ? raw.active : ids(tree)[0] || ''
  return {
    view:
      raw.view === 'appearance' ||
      raw.view === 'identity' ||
      raw.view === 'remote' ||
      raw.view === 'plugins'
        ? raw.view
        : null,
    original,
    zoom: !original && tree?.kind === 'split' && raw.zoom === active ? active : null,
    home: raw.home === true || !tree,
    tree,
    active,
    pages,
    personalProjects: Array.isArray(raw.personalProjects)
      ? raw.personalProjects.filter((p) => p.device && p.id && p.path)
      : [],
    bindings: raw.bindings ?? {},
    defaultAgent: typeof raw.defaultAgent === 'string' ? raw.defaultAgent : undefined,
    projectAgents: raw.projectAgents ?? {},
    removals: Array.isArray(raw.removals)
      ? raw.removals.filter(
          (r) =>
            r?.id &&
            r.root &&
            (r.scope || r.program || r.local) &&
            (!Object.hasOwn(r, 'side') || validCompanion(r)),
        )
      : [],
    nativeLinks: raw.nativeLinks ?? {},
    disconnected: Array.isArray(raw.disconnected)
      ? raw.disconnected.filter((id) => typeof id === 'string')
      : [],
    nativeInput: Array.isArray(raw.nativeInput)
      ? raw.nativeInput.filter((id) => typeof id === 'string')
      : [],
    locked: Array.isArray(raw.locked)
      ? raw.locked.filter((id) => ids(tree).includes(id) || ids(origin).includes(id))
      : [],
    folded: Array.isArray(raw.folded) ? raw.folded : c.profile.projects.slice(1).map((p) => p.id),
    width: Math.max(190, Math.min(Number(raw.width) || 244, 418)),
    unread: Array.isArray(raw.unread) ? raw.unread.filter((id) => valid.has(id)) : [],
    sidebar: raw.sidebar !== false,
    look: raw.look && themes[raw.look.theme] ? restoreLook(raw.look) : fallback,
  }
}
// A pane owns its view only. Keep every started session mounted off-board
// until the user disconnects, archives it, signs out, or removes the chat.
function useRetainedTerminals(tree: Tree | null, profile: Account) {
  const [warm, setWarm] = useState(() => new Set<string>())
  const forget = useCallback((id: string) => {
    setWarm((old) => {
      if (!old.has(id)) return old
      const next = new Set(old)
      next.delete(id)
      return next
    })
  }, [])
  const reconcile = (current: Tree | null, next: Tree) => {
    const after = new Set(ids(next))
    const removed = ids(current).filter((id) => !after.has(id) && !isPage(id))
    setWarm((old) => {
      if (!removed.length && !Array.from(after).some((id) => old.has(id))) return old
      const set = new Set(old)
      for (const id of after) set.delete(id)
      for (const id of removed) set.add(id)
      return set
    })
  }
  const live = useMemo(
    () => new Set(profile.chats.filter((c) => !c.archived).map((c) => c.id)),
    [profile.chats],
  )
  useEffect(() => {
    setWarm((old) =>
      Array.from(old).some((id) => !live.has(id))
        ? new Set(Array.from(old).filter((id) => live.has(id)))
        : old,
    )
  }, [live])
  const retained = useMemo(() => {
    const open = new Set(ids(tree))
    return Array.from(warm).filter((id) => live.has(id) && !open.has(id))
  }, [warm, tree, live])
  const retain = (id: string) => setWarm((old) => new Set(old).add(id))
  return { retained, reconcile, forget, retain }
}

// A double-click or toolbar press moves focus out of an already-active
// pane. Put it back without scrolling an overflowing board or stealing a menu.
function focusInput(id: string) {
  requestAnimationFrame(() => {
    const pane = document.getElementById('pane-' + id)
    // Another selection or a completed SSH create may already have won.
    if (!pane?.matches('.pane.active:not([hidden])') || pane.closest('[inert]')) return
    if (document.querySelector('.approval,.model-anchor[data-state=open],.menu[data-state=open]')) return
    const editor = pane.querySelector<HTMLTextAreaElement>(
      '.compose-input,.thread-main .thread-editor textarea,.new-chat .thread-editor textarea',
    )
    if (editor?.readOnly && !pane.querySelector('.composer-choices.slash')) return
    const field =
      editor && !editor.readOnly
        ? editor
        : pane.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')
    field?.focus({ preventScroll: true })
  })
}

export function useWorkspace(
  machine: Connection,
  hidden: boolean,
  wallpaper: ReturnType<typeof useWallpaper>,
  key: string,
) {
  const [adding, setAdding] = useState<string>()
  const settingsScroll = useRef(new Map<string, number>())
  const stations = useStations()
  const servers = useServers(machine, key, stations.snapshot, hidden)
  const { receive, sync } = servers
  const keys = useMemo(() => shortcutsFor(machine.device.platform), [machine.device.platform])
  const [saved, setSaved] = useState(() => {
    const layout = readLayout(
      machine,
      key,
      servers.saved.map((s) => s.id),
    )
    if (!servers.saved.length && !layout.view && !layout.tree) layout.view = 'remote'
    return layout
  })
  const [tree, setTree] = useState<Tree | null>(saved.tree)
  const [active, setActive] = useState(saved.active)
  const [zoom, setZoom] = useState<string | null>(saved.zoom)
  const [original, setOriginal] = useState(saved.original)
  const visibleTree = useMemo(() => (zoom ? leaf(zoom) : tree), [zoom, tree])
  const originals = useMemo(() => ids(original?.tree ?? null), [original])
  const restoring = !!(zoom || original)
  const [view, setView] = useState<View | null>(saved.view)
  const destination =
    active && !isPage(active)
      ? slotOf(active)
      : servers.last !== null && servers.saved.some((s) => s.id === servers.last)
        ? servers.last
        : servers.saved.length === 1
          ? servers.saved[0].id
          : '*'
  const scope = servers.detail ?? destination
  const c = servers.get(scope)?.c ?? machine
  const references = stations.snapshot?.references
  // Selecting an already-used instance is a local preview. Never publish a
  // new active binding until the provider has confirmed the native history.
  const [switches, stageSwitch] = useState<Record<string, Transfer>>({})
  const profile = useMemo(() => {
    const merged = mergeProjects(servers.profile, saved, references, servers.nativeDevices)
    const chats = merged.chats
      .filter(
        (h) =>
          !saved.removals.some(
            (row) =>
              !row.side &&
              row.id === raw(h.id) &&
              row.root === raw(h.id) &&
              row.agent === h.agent &&
              (row.revision == null || row.revision === transferOf(h)?.revision) &&
              row.scope === servers.saved.find((s) => s.id === slotOf(h.id))?.scope &&
              (row.created == null || h.created === row.created),
          ),
      )
      .map((h) => {
        const proposal = switches[h.id]
        const existing = transferOf(h)
        if (!proposal || !existing || existing.revision + 1 !== proposal.revision) return h
        return { ...h, transfer: proposal, pendingSwitch: true }
      })
    // A disconnected server must not change the local account that owns
    // the cache and settings. The verified SSH user is a separate identity.
    const account = stations.snapshot?.username ?? c.profile.account
    return { ...c.profile, ...merged, account, chats: projectTransfers(chats, servers.list) }
  }, [
    stations.snapshot?.username,
    references,
    switches,
    c.profile,
    servers.profile,
    servers.list,
    servers.nativeDevices,
    saved.removals,
    servers.saved,
    saved.nativeLinks,
    saved.bindings,
    saved.personalProjects,
  ])
  useEffect(() => {
    const additions = profile.projects.filter(
      (p) =>
        p.nativeId &&
        p.device &&
        p.id !== 'local-' + p.nativeId &&
        saved.nativeLinks[p.id] !== 'local-' + p.nativeId,
    )
    if (additions.length)
      setSaved((old) => ({
        ...old,
        nativeLinks: {
          ...old.nativeLinks,
          ...Object.fromEntries(additions.map((p) => [p.id, 'local-' + p.nativeId])),
        },
      }))
  }, [profile.projects, saved.nativeLinks])

  const addServer = async (id?: string) => {
    try {
      await servers.connect(id)
      setView('remote')
    } catch (e) {
      setToast(String(e))
    }
  }
  const { setNeeded } = wallpaper
  useLayoutEffect(() => {
    setNeeded(saved.look.scene === 4 || view === 'appearance')
  }, [saved.look.scene, view, setNeeded])
  // Defer PTY attachment when reopening directly into settings.
  const [boardState, setBoardState] = useState<'initial' | 'deferred' | 'home' | 'chat'>(
    saved.home ? 'initial' : saved.view ? 'deferred' : 'chat',
  )
  const boardOpened = boardState === 'chat' || boardState === 'home'
  const home = boardState === 'initial' || boardState === 'home' || !tree
  useEffect(() => {
    if (servers.editor) setView('remote')
  }, [servers.editor])
  useEffect(() => {
    if (active && !isPage(active) && servers.get(slotOf(active))) servers.choose(slotOf(active))
  }, [active])
  const goHome = () => {
    setView(null)
    setPopup(null)
    setBoardState(boardOpened ? 'home' : 'initial')
  }
  const [popup, setPopup] = useState<Popup | null>(null)
  const [pluginPage, setPluginPage] = useState<string | null>(null)
  useEffect(() => {
    if (view !== 'plugins') setPluginPage(null)
  }, [view])
  const [toastSequence, nextToast] = useState(0)
  const [toast, setToast] = useState(c.loginWarning ?? '')
  const shared = useSharedChoices(stations, servers, setToast, saved)
  useEffect(() => {
    const warn = () => setToast('本机数据保存失败，请检查磁盘空间与目录权限')
    window.addEventListener('panetide:save-failed', warn)
    return () => window.removeEventListener('panetide:save-failed', warn)
  }, [])
  useEffect(() => {
    if (wallpaper.error) setToast(wallpaper.error)
  }, [wallpaper.error])
  const [busyIds, markBusy] = useState<string[]>([])
  const busy = busyIds.includes(scope)
  function setBusy(value: boolean, id = scope) {
    markBusy((old) => (value ? [...old, id] : old.filter((x) => x !== id)))
  }
  const [syncing, setSyncing] = useState(false)

  const fresh = useRef(new Set<string>())
  const firstPosts = useRef(new Map<string, FirstPost>())
  const [retention] = useState(() => new Retention())
  useEffect(() => retention.mount(), [retention])
  const liveChats = useRef(
    new Map<
      string,
      {
        selected: () => Pick<ComposePage, 'settings' | 'fields'>
        running: () => boolean
        snapshot: () => Promise<void>
        occupied: () => boolean
        attention: () => { side: string; priority: number }[]
        log: () => import('./chat/turnLog').TurnLog
        resumeTransport: () => boolean
        remove: () => Promise<unknown> | undefined
        release: (stopRunning: boolean) => Promise<() => void>
      }
    >(),
  )
  const promoting = useRef(new Set<string>())
  const [launches, setLaunches] = useState<string[]>([])
  const page = (id: string) => saved.pages.find((p) => p.id === id)
  // Vendor identity is scoped to an installation/runtime, never persisted
  // as another credential or inferred from the PaneTide username.
  const [agentLogins, setAgentLogins] = useState<Record<string, boolean>>({})
  const reportLogin = (keys: string[], active: boolean) =>
    setAgentLogins((old) => {
      if (keys.every((k) => old[k] === active)) return old
      return { ...old, ...Object.fromEntries(keys.map((k) => [k, active])) }
    })
  const programs = (project?: Project) =>
    availablePrograms(
      stations.list,
      machine.device.id,
      servers.list,
      servers.name,
      project,
      servers.saved,
    ).filter((a) => agentLogins[a.key] ?? !(a.type === 'server' && a.signedOut))
  const updatePage = (id: string, changes: Partial<ComposePage>) =>
    setSaved((s) => ({
      ...s,
      pages: s.pages.map((p) => (p.id === id ? { ...p, ...changes } : p)),
    }))
  useEffect(() => {
    const mounted = new Set([...ids(tree), ...originals])
    const empty = saved.pages.filter(
      (p) => !p.dirty && !mounted.has(p.id) && !promoting.current.has(p.id),
    )
    if (empty.length) setSaved((s) => ({ ...s, pages: s.pages.filter((p) => !empty.includes(p)) }))
  }, [tree, saved.pages, originals])
  const forgetPage = (id: string) => {
    if (promoting.current.has(id)) return
    void discardDraft(pageKey(id)).catch(() => setToast('无法清除草稿'))
    setSaved((s) => ({ ...s, pages: s.pages.filter((p) => p.id !== id) }))
    if (ids(tree).includes(id)) hide(id, true)
  }
  const look = saved.look
  const transition = useRef<ReturnType<typeof captureBoard>>(null)
  const toggleZoom = (id: string) => {
    if (original) {
      const { tree: base, active: prior } = original
      resetLayouts()
      setOriginal(undefined)
      applyBoard(base, prior)
      focusInput(prior)
      return
    }
    if (tree?.kind !== 'split' || !ids(tree).includes(id)) return
    transition.current = captureBoard(id)
    setZoom((old) => (old === id ? null : id))
    setActive(id)
    focusInput(id)
  }
  const patch = (p: Partial<Local>) => {
    if ('defaultAgent' in p) shared.select(p.defaultAgent)
    setSaved((s) => ({ ...s, ...p }))
  }
  const prefs = (p: Partial<Look>) => {
    setSaved((s) => ({ ...s, look: { ...s.look, ...p } }))
  }
  const showView = (v: View | null) => {
    setAdding(undefined)
    setPopup(null)
    const next = v === view ? null : v
    stations.inspect(null)
    if (next !== 'remote' || view === 'plugins') servers.inspect(null)
    if (!next && boardState === 'deferred') setBoardState('chat')
    setView(next)
  }
  const showDevice = (target: Pick<Workspace, 'kind' | 'id'>) => {
    showView('remote')
    const slot = target.id === wireSlot('') ? '' : target.id
    const server = servers.locations.get(slot)
    if (target.kind === 'server' && server !== undefined && !server.startsWith('legacy:')) {
      servers.inspect(server)
      return
    }
    const device =
      target.kind === 'device'
        ? target.id
        : (servers.get(slot)?.c.station?.device ??
          servers.saved.find((s) => s.id === slot)?.binding?.device)
    if (device && stations.list.some((d) => d.id === device)) {
      servers.inspect(null)
      stations.inspect(device)
    } else servers.inspect(!device && servers.saved.some((s) => s.id === slot) ? slot : null)
  }
  const toggleSide = () => patch({ sidebar: !saved.sidebar })
  const mark = useCallback((id: string, unread: boolean) => {
    setSaved((s) =>
      s.unread.includes(id) === unread
        ? s
        : { ...s, unread: unread ? [...s.unread, id] : s.unread.filter((k) => k !== id) },
    )
  }, [])
  const { retained: warm, reconcile, forget, retain } = useRetainedTerminals(tree, profile)
  const consultations = useConsultations(
    profile.chats,
    retain,
    (h) => !saved.disconnected.includes(h.id) && !!servers.get(slotOf(runtimeId(h))) && !h.pendingSwitch,
  )
  const activity = useActivity(
    profile,
    !boardOpened ? [] : ids(tree).filter((id) => !isPage(id)),
    warm,
    view || home || hidden ? '' : active,
    !hidden,
    mark,
  )
  const retained = useMemo(() => {
    const visible = new Set(ids(tree))
    const parked = originals.filter((id) => !visible.has(id) && !warm.includes(id))
    const mounted = new Set([...visible, ...warm, ...parked])
    return [
      ...warm,
      ...parked,
      ...launches.filter((id) => !mounted.has(id)),
      ...profile.chats
        .filter(
          (h) =>
            h.structured &&
            !h.archived &&
            !mounted.has(h.id) &&
            !launches.includes(h.id) &&
            ['working', 'waiting'].includes(activity.values[h.id]),
        )
        .map((h) => h.id),
    ]
  }, [tree, warm, launches, profile.chats, activity.values, originals])
  const focus = useCallback(
    (id: string) => {
      setActive(id)
      mark(id, false)
    },
    [mark],
  )
  // Keep only layout and blank-page metadata, never input or conversation data.
  // Never attach a new terminal as a side effect of undo or redo.
  const [journal] = useState(() => ({ past: [] as LayoutStep[], future: [] as LayoutStep[] }))
  const resetLayouts = () => {
    journal.past.length = 0
    journal.future.length = 0
  }
  const snapshot = (t: Tree): LayoutStep => ({
    tree: t,
    active,
    blanks: ids(t).flatMap((id) => {
      const item = page(id)
      return item && !item.dirty ? [item] : []
    }),
  })
  const remember = () => {
    if (!visibleTree || !boardOpened) return
    if (zoom) resetLayouts()
    journal.past.push(snapshot(visibleTree))
    if (journal.past.length > 40) journal.past.shift()
    journal.future.length = 0
  }
  const locked = useMemo(() => {
    if (!saved.locked.length) return saved.locked
    const visible = new Set(ids(visibleTree))
    return saved.locked.filter((id) => visible.has(id))
  }, [saved.locked, visibleTree])
  const toggleInput = (id: string) => {
    focusInput(id)
    setSaved((s) => ({
      ...s,
      nativeInput: s.nativeInput.includes(id)
        ? s.nativeInput.filter((x) => x !== id)
        : [...s.nativeInput, id],
    }))
  }
  const toggleLock = (id: string) => {
    if (!ids(tree).includes(id)) return
    patch({
      locked: saved.locked.includes(id)
        ? saved.locked.filter((key) => key !== id)
        : [...saved.locked, id],
    })
  }
  const applyBoard = (
    next: Tree,
    id: string,
    animate = true,
    scroll?: { left: number; top: number },
  ) => {
    if (zoom && tree) setOriginal({ tree, active: zoom })
    if (boardOpened) reconcile(tree, next)
    const play = animate ? captureBoard() : null
    if (play || scroll)
      transition.current = (el) => {
        if (scroll) el.parentElement?.scrollTo(scroll)
        play?.(el)
      }
    setTree(next)
    focus(id)
    setZoom(null)
  }
  const layoutStep = (from: LayoutStep[], to: LayoutStep[]) => {
    const entry = from.at(-1)
    if (!entry || !tree || zoom || view || home || busy || hidden) return
    const current = new Set([...ids(tree), ...retained])
    const dest = ids(entry.tree)
    if (
      dest.some(
        (id) =>
          !page(id) &&
          !entry.blanks.some((item) => item.id === id) &&
          (!current.has(id) || !profile.chats.some((c) => c.id === id && !c.archived)),
      ) ||
      locked.some((id) => !dest.includes(id))
    )
      return
    return () => {
      if (from.at(-1) !== entry) return
      from.pop()
      to.push(snapshot(tree))
      const missing = entry.blanks.filter((item) => !page(item.id))
      if (missing.length) setSaved((s) => ({ ...s, pages: [...s.pages, ...missing] }))
      applyBoard(entry.tree, entry.active)
    }
  }
  const openPane = (id: string, edge: Edge, target: string) => {
    const list = ids(visibleTree)
    if (list.includes(id)) {
      focus(id)
      setZoom((z) => (z ? id : null))
      return
    }
    if (!tree) {
      resetLayouts()
      applyBoard(leaf(id), id, false)
      return
    }
    if (!list.includes(target)) target = list.includes(active) ? active : list[0]
    if (edge === 'center' && locked.includes(target)) {
      const other = list.find((key) => !locked.includes(key))
      if (other) target = other
      else {
        const pane = document.getElementById('pane-' + target)
        edge = pane && pane.clientWidth < 430 ? 'bottom' : 'right'
      }
    }
    if (edge === 'center' && !restoring) resetLayouts()
    else remember()
    applyBoard(dock(visibleTree, id, target, edge), id, edge !== 'center')
  }
  // A new-chat SSH response can arrive after focus, layout or locks changed.
  const latestOpen = useRef(openPane)
  latestOpen.current = openPane
  const select = (id: string) => {
    if (!id) return
    servers.inspect(null)
    setBoardState('chat')
    setView(null)
    setPopup(null)
    openPane(id, 'center', active)
    focusInput(id)
  }
  const taskAlerts = useTaskAlerts(profile.chats, select)
  const searchState = useRef({
    query: '',
    tab: '全部',
    device: '',
    scope: '',
    offset: 0,
    limit: 60,
    expanded: new Set<string>(),
    target: undefined as
      | undefined
      | {
          chat: string
          room?: string
          turn?: string
          message: string
          query: string
          snippet: string
          occurrence?: number
          user?: boolean
        },
  })
  const cachedLog = async (h: Chat, keys?: Set<string>) => {
    const active = liveChats.current.get(h.id)?.log()
    if (active && !active.compacted && active.size) return active
    const slot = slotOf(h.id),
      c = servers.get(slot)?.c,
      scope = servers.saved.find((s) => s.id === slot)?.scope
    const key = c ? draftKey(c, h.id) : scope ? servers.offlineKey(h.id, scope) : undefined
    if (!keys) {
      const stored = await historyPage(h.id, '', undefined, 2).catch(() => undefined)
      if (stored?.turns.length) return new TurnLog(stored.turns.flatMap((b) => b.items))
    }
    if (key && (!keys || keys.has(key)))
      return readPreview(await loadPreview(key), recentIdentity(h, key))
  }
  const copyChat = (id: string) => {
    const h = profile.chats.find((h) => h.id === id)
    if (!h) return
    const live = liveChats.current.get(id)
    return copyTranscript(async () => {
      await live?.snapshot()
      const stored = await historyPage(id, '', undefined, 1).catch(() => undefined)
      const current = live?.log()
      let log: TurnLog | undefined
      if (stored?.turns.length) {
        log = await historyLog(id)
        if (
          current?.size &&
          !current.compacted &&
          !current.blocks.some((b) => b.items.some((e) => e.previewGroup))
        )
          log.refresh(current)
      } else log = current?.size ? current : await cachedLog(h)
      if (!log?.size) throw Error('没有本机记录，请先打开这条对话')
      const text = transcriptText(log, agentTitle(h.agent))
      if (!text) throw Error('没有可复制的消息')
      return { text, complete: !!stored?.complete }
    }, setToast)
  }
  const focusChat = (side: boolean) => {
    setPopup(null)
    if (!active || !liveChats.current.has(active) || view || home) return
    taskAlerts.navigate({ id: active, side: side ? ':last' : '' })
  }
  const nextAttention = () => {
    setPopup(null)
    const options: { id: string; side: string; priority: number }[] = []
    const unread = new Set(saved.unread)
    for (const h of profile.chats) {
      if (h.archived) continue
      const id = h.id
      const alerts = liveChats.current.get(id)?.attention() || []
      for (const a of alerts) options.push({ ...a, id })
      const phase = activity.values[id]
      if (phase === 'waiting' && !alerts.some((a) => a.priority < 2))
        options.push({ id, side: '', priority: 0 })
      else if (phase === 'failed' && !alerts.some((a) => a.priority === 3))
        options.push({ id, side: '', priority: 3 })
      else if (unread.has(id) && !alerts.length) options.push({ id, side: '', priority: 4 })
    }
    if (!options.length) return setToast('目前没有待处理的对话')
    const pane = document.getElementById('pane-' + active)
    const here =
      (!view &&
        !home &&
        pane?.querySelector<HTMLElement>('.thread-companion[data-room]')?.dataset.room) ||
      ''
    const sorted = options.sort((a, b) => a.priority - b.priority)
    const target = sorted.find((t) => t.id !== active || t.side !== here) || sorted[0]
    select(target.id)
    if (liveChats.current.has(target.id) || target.side) taskAlerts.navigate(target)
  }
  const location = (p: Project): Workspace => {
    const project = { id: p.nativeId ?? raw(p.id).replace(/^local-/, ''), name: p.name }
    if (p.device) return { kind: 'device', id: p.device, path: p.path, project }
    const slot = slotOf(p.id),
      server = servers.get(slot)?.c
    if (!server) throw Error('工作区服务器未连接')
    return {
      kind: 'server',
      project,
      id: wireSlot(slot),
      path: p.path,
      identity: serverIdentity(server),
    }
  }
  const bind = (id: string, p?: Project, workspace?: Workspace, agent?: string) => {
    if (references && (workspace?.kind === 'device' || references[raw(id)])) {
      void stations
        .change({ type: 'reference', id: raw(id), data: p?.device ? { project: p.id } : null })
        .catch((e) => setToast(String(e)))
    }
    if (p && agent) shared.select(agent, p.id)
    setSaved((old) => {
      const bindings = { ...old.bindings }
      if (workspace) bindings[id] = { project: p?.id ?? '', workspace }
      else delete bindings[id]
      return {
        ...old,
        bindings,
        projectAgents: p && agent ? { ...old.projectAgents, [p.id]: agent } : old.projectAgents,
      }
    })
  }
  const workspaceName = (w: Workspace) =>
    w.kind === 'device'
      ? (stations.list.find((d) => d.id === w.id)?.name ?? '离线设备')
      : servers.name(w.id === wireSlot('') ? '' : w.id)
  const workspaceOnline = (w: Workspace) =>
    w.kind === 'device'
      ? !!stations.list.find((d) => d.id === w.id)?.online
      : serverMatches(w, servers.get(w.id === wireSlot('') ? '' : w.id)?.c)
  const enterServer = (connection: Connection) => {
    const slot = servers.editor?.id
    if (!servers.enter(connection) || slot === undefined) return
    servers.inspect(null)
    if (!servers.saved.length) {
      patch({ folded: connection.profile.projects.slice(1).map((p) => local(slot, p.id)) })
    }
    setView('remote')
  }
  const relayout = (next: Tree, animate = true) => {
    if (next === tree || view || home) return
    remember()
    if (animate) transition.current = captureBoard()
    setTree(next)
  }
  const place = (
    id: string,
    next: Tree,
    scroll?: { left: number; top: number },
    createIn?: string | null,
  ) => {
    if (
      view ||
      home ||
      next === tree ||
      locked.includes(id) ||
      locked.some((key) => !ids(next).includes(key)) ||
      (createIn === undefined && !page(id) && !profile.chats.some((c) => c.id === id && !c.archived))
    )
      return
    if (createIn !== undefined) {
      if (!isPage(id) || (createIn && !profile.projects.some((p) => p.id === createIn))) return
      const matching =
        page(active)?.projectId === createIn ||
        profile.chats.find((c) => c.id === active)?.projectId === createIn
      const newPage = makePage(createIn, true, matching ? active : '', undefined, id)
      setSaved((s) => ({ ...s, pages: [...s.pages, newPage] }))
      focusInput(id)
    }
    remember()
    applyBoard(next, id, true, scroll)
  }
  const drop = (id: string, target: string, edge: Edge) => {
    if (id !== target) place(id, dock(visibleTree, id, target, edge))
  }
  function hide(id: string, discard = false) {
    if (promoting.current.has(id)) return
    const remaining = prune(tree, id)
    if (discard) {
      forget(id)
      finishLaunch(id)
      resetLayouts()
    }
    if (saved.locked.includes(id)) patch({ locked: saved.locked.filter((k) => k !== id) })
    if (!discard && !remaining && original) {
      toggleZoom(id)
      return
    }
    const cancelPending =
      activity.values[id] === 'opening' &&
      !firstPosts.current.has(id) &&
      profile.chats.some((chat) => chat.id === id && !chat.structured)
    if (!discard && !zoom) remember()
    if (remaining && !discard && !zoom) {
      const next = active === id ? ids(remaining)[0] : active
      applyBoard(remaining, next)
      if (cancelPending) forget(id)
      focusInput(next)
      return
    }
    if (!remaining && !discard) {
      // A new local page is cheap. Never close the last live connection or
      // silently reuse the very draft the user just moved out of the board.
      const other = saved.pages.find((p) => p.id !== id && !p.projectId && !p.separate)
      const blank = other ?? makePage(null, false, undefined)
      if (!other)
        setSaved((s) => ({
          ...s,
          pages: [...s.pages.map((p) => (p.id === id ? { ...p, separate: true } : p)), blank],
        }))
      applyBoard(leaf(blank.id), blank.id, false)
      if (cancelPending) forget(id)
      focusInput(blank.id)
      return
    }
    if (zoom && remaining && !discard) {
      reconcile(tree, remaining)
      if (cancelPending) forget(id)
      resetLayouts()
    }
    setTree(remaining)
    setZoom(null)
    if (active === id) setActive(ids(remaining)[0] || '')
  }
  // Remove layout-only metadata after successful deletion. The execution
  // binding and any pending drafts remain available without a project.
  function forgetProject(id: string) {
    setSaved((old) => {
      const projectAgents = { ...old.projectAgents }
      const nativeLinks = { ...old.nativeLinks }
      delete projectAgents[id]
      delete nativeLinks[id]
      const bindings = { ...old.bindings }
      for (const [key, binding] of Object.entries(bindings))
        if (binding.project === id)
          bindings[key] = { project: '', workspace: { ...binding.workspace, project: undefined } }
      return {
        ...old,
        projectAgents,
        nativeLinks,
        bindings,
        folded: old.folded.filter((k) => k !== id),
        personalProjects: old.personalProjects.filter((p) => p.id !== id),
      }
    })
  }
  const save = async (
    change: Change,
    target?: string,
    propagate = false,
    report: (message: string) => void = setToast,
  ) => {
    if (
      change.type === 'chat' &&
      change.chat.archived &&
      (liveChats.current.get(change.chat.id)?.running() ||
        ['working', 'waiting', 'opening'].includes(activity.values[change.chat.id]))
    ) {
      report('请先等待当前任务完成或停止，再归档对话')
      return false
    }
    if (change.type === 'project' && change.project.device) {
      const project = change.project
      const source = servers.list.find(
        (s) => s.c.station?.device === project.device && s.c.profile.nativeSync,
      )
      const before = profile.projects.find((p) => p.id === project.id)
      if (project.nativeId && !source) {
        report('请先连接原生项目所在设备')
        return false
      }
      if (source && (!before || before.name !== project.name)) {
        setBusy(true)
        try {
          const nativeId = await servers.writeNative(
            source.id,
            project.nativeId
              ? {
                  action: 'update',
                  id: project.nativeId,
                  name: project.name,
                  expected: before?.name,
                  before: before?.path,
                }
              : { action: 'create', id: project.id.slice(6), name: project.name, path: project.path },
          )
          if (!before || project.id === 'local-' + nativeId) return true
        } catch (e) {
          report(String(e))
          return false
        } finally {
          setBusy(false)
        }
      }
      if (references) {
        try {
          await stations.change({ type: 'reference', id: project.id, data: project })
          return true
        } catch (e) {
          report(String(e))
          return false
        }
      }
      setSaved((old) => ({
        ...old,
        personalProjects: [...old.personalProjects.filter((p) => p.id !== project.id), project],
      }))
      return true
    }
    if (
      change.type === 'removeProject' &&
      profile.projects.some((p) => p.device && 'id' in change && p.id === change.id)
    ) {
      const id = change.id
      const project = profile.projects.find((p) => p.id === id)!
      if (project.nativeId) {
        const source = servers.list.find(
          (s) => s.c.station?.device === project.device && s.c.profile.nativeSync,
        )
        if (!source) {
          report('请先连接原生项目所在设备')
          return false
        }
        setBusy(true)
        try {
          await servers.writeNative(source.id, {
            action: change.native ? 'remove' : 'hide',
            id: project.nativeId,
            expected: project.name,
            before: project.path,
          })
        } catch (e) {
          report(String(e))
          return false
        } finally {
          setBusy(false)
        }
      }
      if (references) {
        try {
          await stations.change({ type: 'reference', id, data: null })
        } catch (e) {
          report(String(e))
          return false
        }
      }
      forgetProject(id)
      return true
    }
    if (change.type === 'chat' && change.chat.transfer) {
      const item = change.chat
      const origin = servers.profile.chats.find((h) => h.id === item.id)
      if (origin) {
        change = {
          type: 'chat',
          chat: {
            ...origin,
            name: item.name,
            pinned: item.pinned,
            archived: item.archived,
            customName: item.customName,
            transfer: item.pendingSwitch ? origin.transfer : item.transfer,
          },
        }
      }
    }
    if ('chat' in change && change.chat.workspace) {
      const original = servers.profile.chats.find((h) => 'chat' in change && h.id === change.chat.id)
      change = {
        ...change,
        chat: { ...change.chat, projectId: original?.projectId ?? null, workspace: undefined },
      }
    }
    const slot = ['alias', 'workspace', 'instructions', 'forget', 'refresh'].includes(change.type)
      ? (target ?? scope)
      : changeSlot(change)
    // The backend serializes profile mutations and reports a version.
    // Independent first posts can wait there without blocking another pane.
    if (!propagate && busyIds.includes(slot)) {
      report('正在保存其他更改，请稍后重试')
      return false
    }
    if (!propagate) setBusy(true, slot)
    try {
      const owner = servers.get(slot)
      if (!owner) throw Error('服务器未连接')
      if (owner.c.direct) {
        if (!('chat' in change) || (!owner.c.station && change.chat.projectId))
          throw Error('直连终端不支持项目')
        if (owner.c.profile.nativeSync && change.type === 'chat' && !change.chat.transfer) {
          const old = owner.c.profile.chats.find((h) => h.id === change.chat.id)
          if (old && (old.name !== change.chat.name || !!old.archived !== !!change.chat.archived)) {
            await servers.writeNative(slot, {
              action:
                old.name !== change.chat.name
                  ? 'rename'
                  : change.chat.archived
                    ? 'archive'
                    : 'unarchive',
              chat: raw(change.chat.id),
              name: change.chat.name,
            })
            return true
          }
        }
        if (owner.c.station) await stationChange(owner.c.station, change.chat)
        servers.tabs(slot, change.chat)
        return true
      }
      const updated = await update(change, slot)
      receive(updated, slot, owner?.catalog)
      if (change.type === 'removeProject') forgetProject(change.id)
      return true
    } catch (e) {
      if (propagate) throw Error(String(e).replace(/^Error: /, '') + '，已保留草稿')
      report(String(e))
      return false
    } finally {
      if (!propagate) setBusy(false, slot)
    }
  }
  const refresh = useCallback(
    async (silent = false, slot?: string) => {
      if (!silent) setSyncing(true)
      try {
        await sync(slot, !silent)
        if (!silent) setToast('项目和会话已同步')
      } catch (e) {
        if (!silent) setToast(String(e))
      } finally {
        if (!silent) setSyncing(false)
      }
    },
    [sync],
  )
  const syncTimer = useRef(new Map<string, number>())
  const onSubmitted = useCallback(
    (id: string, renamed = false) => {
      const slot = slotOf(id)
      clearTimeout(syncTimer.current.get(slot))
      syncTimer.current.set(
        slot,
        window.setTimeout(
          () => {
            syncTimer.current.delete(slot)
            void refresh(true, slot)
          },
          renamed ? 300 : 5500,
        ),
      )
    },
    [refresh],
  )
  const onReady = useCallback(
    (id: string, value: string) => {
      if (value === 'ready') fresh.current.delete(id)
      if (value !== 'opening' && value !== 'ready') {
        firstPosts.current.delete(id)
      }
      if (value !== 'opening' && value !== 'ready') forget(id)
      if (value === 'closed') void refresh(true, slotOf(id))
    },
    [refresh, forget],
  )
  useEffect(() => {
    const live = new Set(profile.chats.filter((c) => !c.archived).map((c) => c.id))
    for (const p of saved.pages) live.add(p.id)
    const present = ids(tree)
    for (const id of [...present, ...originals])
      if (!servers.get(slotOf(id)) && servers.saved.some((s) => s.id === slotOf(id))) live.add(id)
    if (original && originals.some((id) => !live.has(id))) {
      const origin = restore(original.tree, live)
      setOriginal(
        origin
          ? { tree: origin, active: live.has(original.active) ? original.active : ids(origin)[0] }
          : undefined,
      )
    }
    const valid = present.filter((id) => live.has(id))
    if (valid.length !== present.length) {
      resetLayouts()
      patch({ locked: saved.locked.filter((id) => live.has(id)) })
      const fallback = !valid.length && original ? restore(original.tree, live) : null
      if (fallback) setOriginal(undefined)
      setTree(fallback ?? restore(tree, live))
      setZoom(null)
      if (!live.has(active)) setActive(valid[0] || ids(fallback)[0] || '')
    }
  }, [profile, active, tree, saved.pages, servers.saved, original, originals])
  useEffect(() => {
    if (hidden) return
    const f = () => {
      if (document.visibilityState === 'visible') void refresh(true)
    }
    const timer = window.setInterval(f, 75000)
    document.addEventListener('visibilitychange', f)
    return () => {
      for (const timer of syncTimer.current.values()) clearTimeout(timer)
      syncTimer.current.clear()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', f)
    }
  }, [refresh, hidden])
  function makePage(
    projectId: string | null,
    split: boolean,
    target = active,
    explicit?: string,
    id = 'new-' + crypto.randomUUID(),
  ): ComposePage {
    const source = split ? profile.chats.find((h) => h.id === target) : undefined
    const other = split ? page(target) : undefined
    const project = profile.projects.find((p) => p.id === projectId)
    const choices = programs(project)
    const selected =
      explicit ??
      other?.choice ??
      (source && choiceFor(source, servers.get(slotOf(source.id))?.c)) ??
      shared.resolve(
        choices,
        projectId ? saved.projectAgents[projectId] : saved.defaultAgent,
        projectId || undefined,
      )
    const host = project && !project.device ? slotOf(project.id) : destination
    const option = selected
      ? choices.find((a) => a.key === selected)
      : (choices.find((a) => a.type === 'server' && a.server.id === host) ?? choices[0])
    return {
      id,
      projectId,
      projectName: project?.name,
      separate: split,
      from: source?.id,
      ...choosePage(option),
      ...(source &&
      option?.key === choiceFor(source, servers.get(slotOf(source.id))?.c) &&
      source.projectId === projectId
        ? liveChats.current.get(source.id)?.selected()
        : other && other.choice === option?.key && other.projectId === projectId
          ? { settings: other.settings, fields: other.fields }
          : {}),
      choice: selected ?? option?.key ?? '',
    }
  }
  const create = (
    projectId: string | null = null,
    edge: Edge = 'center',
    target = active,
    explicit?: string,
  ) => {
    const split = edge !== 'center'
    const old = !split && saved.pages.find((p) => p.projectId === projectId && !p.separate)
    const item = old || makePage(projectId, split, target, explicit)
    const { id } = item
    if (old) {
      if (explicit && explicit !== old.choice && !promoting.current.has(id)) {
        const project = profile.projects.find((p) => p.id === projectId)
        updatePage(id, choosePage(programs(project).find((a) => a.key === explicit)))
      }
    } else setSaved((s) => ({ ...s, pages: [...s.pages, item] }))
    stations.inspect(null)
    servers.inspect(null)
    setBoardState('chat')
    setView(null)
    setPopup(null)
    openPane(id, edge, target)
    focusInput(id)
  }
  const applyPreset = (preset: Preset) => {
    const panes = selectPanes(visibleTree, active, locked, preset.count)
    if (!panes || busy || view) return
    const missing: ComposePage[] = []
    const project =
      page(active)?.projectId ?? profile.chats.find((c) => c.id === active)?.projectId ?? null
    while (panes.length < preset.count) {
      const next = makePage(project, !!panes.length, active)
      missing.push(next)
      panes.push(next.id)
    }
    if (missing.length) setSaved((s) => ({ ...s, pages: [...s.pages, ...missing] }))
    remember()
    const next = panes.includes(active) ? active : panes[0]
    setBoardState('chat')
    applyBoard(presetTree(preset.key, panes), next)
    focusInput(next)
  }
  const promote = async (form: ComposePage, rooms: Rooms) => {
    if (promoting.current.has(form.id)) return
    const started = Date.now()
    const launch = rooms.main.launch
    promoting.current.add(form.id)
    setLaunches((s) => [...s, form.id])
    try {
      const p = profile.projects.find((p) => p.id === form.projectId)
      if (form.projectId && !p) throw Error('工作区不可用，请先连接项目所在的设备')
      const a = programs(p).find((a) => a.key === form.choice)
      if (!a) throw Error('Agent 未连接，请重新选择或连接设备')
      if (p?.path && !p.remoteServer && !workspaceOnline(location(p))) throw Error('工作区设备离线')
      rooms.persist()
      await rooms.saved
      if (launch && rooms.main.launch !== launch) return
      const uuid = form.id.slice(4)
      let id: string, connection: Connection
      let workspace: Workspace | undefined
      if (a.type === 'device') {
        workspace = p?.path && !p.remoteServer ? location(p) : undefined
        const d = a.device
        const opened = await servers.startStation(
          d,
          a.program,
          d.id === stations.snapshot?.local.id ? stations.snapshot.directory : d.name,
          uuid,
          p?.remoteServer ? { projectId: p.id, cwd: p.path } : undefined,
        )
        id = opened.id
        connection = opened.connection
      } else {
        const { id: slot, c } = a.server
        connection = c
        id = local(slot, uuid)
        const source = profile.chats.find(
          (h) =>
            h.id === form.from &&
            !h.archived &&
            h.projectId === form.projectId &&
            choiceFor(h, c) === a.key,
        )
        workspace =
          source?.workspace ?? (p?.path && (p.device || slot !== slotOf(p.id)) ? location(p) : undefined)
        const count = c.profile.chats.filter((h) => h.projectId === form.projectId && !h.archived).length
        const now = Date.now()
        const chat: Chat = {
          id,
          agent: a.kind,
          instance: a.instance,
          ...(protocol(a.kind) !== 'terminal' && !c.direct && { structured: true }),
          created: now,
          updated: now,
          linkedWorkspace: !!workspace,
          projectId: workspace ? null : form.projectId,
          cwd: workspace
            ? c.profile.defaultWorkspace
            : (source?.cwd ?? p?.path ?? c.profile.defaultWorkspace),
          name: c.direct ? '终端 ' + (count + 1) : count ? '新对话 ' + (count + 1) : '新对话',
        }
        if (
          !profile.chats.some((h) => h.id === id) &&
          !(await save(
            source ? { type: 'split', source: source.id, chat } : { type: 'newChat', chat },
            undefined,
            true,
          ))
        )
          throw Error('未能创建对话，已保留草稿')
      }
      await rooms.storage.moveTo(draftKey(connection, id))
      if (launch && rooms.main.launch !== launch) rooms.deferLaunch(launch)
      if (p) bind(id, p, workspace, a.key)
      firstPosts.current.set(id, {
        pane: form.id,
        settings: form.settings,
        fields: form.fields,
        started,
      })
      fresh.current.add(id)
      // Promotion renames a panel in all snapshots, it is not a layout edit.
      function bindPanel<T extends Position>(p: T): T {
        if (!ids(p.tree).includes(form.id)) return p
        return {
          ...p,
          tree: dock(p.tree, id, form.id, 'center'),
          active: p.active === form.id ? id : p.active,
        }
      }
      setOriginal((p) => p && bindPanel(p))
      for (const steps of [journal.past, journal.future]) {
        for (const p of steps) {
          Object.assign(p, bindPanel(p))
          p.blanks = p.blanks.filter((b) => b.id !== form.id)
        }
      }
      setSaved((s) => ({
        ...s,
        pages: s.pages.filter((v) => v.id !== form.id),
        locked: s.locked.map((k) => (k === form.id ? id : k)),
        folded: s.folded.filter((k) => (p ? k !== p.id && k !== 'projects' : k !== 'recent')),
      }))
      setTree((t) => t && dock(t, id, form.id, 'center'))
      setActive((k) => (k === form.id ? id : k))
      setZoom((k) => (k === form.id ? id : k))
      // A slow connection must never replace a different pane the user has opened since sending.
      retain(id)
    } finally {
      promoting.current.delete(form.id)
      setLaunches((s) => s.filter((k) => k !== form.id))
    }
  }
  const finishLaunch = useCallback((id: string) => {
    firstPosts.current.delete(id)
    setLaunches((s) => (s.includes(id) ? s.filter((k) => k !== id) : s))
  }, [])
  const pendingNames = useRef(new Set<string>())
  const nativeFork = async (
    sourceId: string,
    turn: string | null,
    item?: Entry,
    history?: import('./chat/turnLog').Block[],
  ) => {
    const source = profile.chats.find((h) => h.id === sourceId)
    if (!source || source.archived || !source.structured) return setToast('来源对话不可用')
    const slot = slotOf(sourceId),
      owner = servers.get(slot)
    if (!owner || (source.workspace && !workspaceOnline(source.workspace)))
      return setToast('工作区设备离线')
    const p = profile.projects.find((p) => p.id === source.projectId)
    const id = local(slot, crypto.randomUUID()),
      time = Date.now()
    const chat: Chat = {
      id,
      instance: source.instance,
      agent: source.agent,
      structured: true,
      created: time,
      updated: time,
      linkedWorkspace: !!source.workspace,
      projectId: source.workspace ? null : source.projectId,
      cwd: source.cwd,
      branch: { source: raw(sourceId), turn },
      name: branchTitle(source, profile.chats, pendingNames.current),
    }
    pendingNames.current.add(chat.name)
    try {
      if (!(await save({ type: 'split', source: sourceId, chat }))) return
    } finally {
      pendingNames.current.delete(chat.name)
    }
    if (history)
      await cloneHistory(source.id, id, history, agentTitle(source.agent)).catch(() =>
        setToast('分支已创建，历史将在原生对话加载后补充'),
      )
    if (item)
      await branchDraft(draftKey(owner.c, id), sourceId, item).catch(() =>
        setToast('分支已创建，原消息未能写入草稿'),
      )
    if (p) bind(id, p, source.workspace)
    fresh.current.add(id)
    latestOpen.current(id, 'center', sourceId)
    setBoardState('chat')
    setView(null)
    setPopup(null)
  }
  const fork = (id: string, turn: string | null, item?: Entry) => {
    const chat = profile.chats.find((h) => h.id === id)
    if (chat) setPopup({ kind: 'transfer', branch: true, chat, turn, item })
  }
  function clearSwitch(id: string) {
    stageSwitch((current) => {
      if (!current[id]) return current
      const next = { ...current }
      delete next[id]
      return next
    })
  }
  async function finishSwitch(chat: Chat, failure?: string) {
    const proposal = switches[chat.id]
    const origin = servers.profile.chats.find((h) => h.id === chat.id)
    const prior = origin && transferOf(origin)
    if (
      !origin ||
      !proposal ||
      !prior ||
      prior.revision + 1 !== proposal.revision ||
      proposal !== chat.transfer
    ) {
      throw Error('对话已在其他设备切换，请重新打开')
    }
    if (failure) {
      const desired = proposal.sessions.find((s) => s.id === proposal.active)
      clearSwitch(chat.id)
      setPopup({
        kind: 'transfer',
        branch: false,
        newOnly: true,
        chat: origin,
        preferred: desired?.key,
        reason: failure,
      })
      return
    }
    if (!(await save({ type: 'chat', chat: { ...origin, transfer: proposal } }, undefined, true)))
      throw Error('无法保存接续位置')
    clearSwitch(chat.id)
  }
  function transferTargets(chat: Chat, branch: boolean) {
    const active = servers.get(slotOf(runtimeId(chat)))?.c
    const origin = servers.get(slotOf(chat.id))?.c
    let w: Workspace | undefined
    try {
      if (origin)
        w = resolveWorkspace(transferOf(chat)?.workspace, servers.list) || sourceWorkspace(chat, origin)
    } catch {}
    const current = active ? bindingKey(chat, active) : undefined
    const distinct = new Set<string>()
    return programs()
      .filter((a) => {
        const key = programKey(a)
        if (
          protocol(a.kind) === 'terminal' ||
          (a.type === 'server' && a.server.c.direct) ||
          (!branch && current === key) ||
          distinct.has(key)
        )
          return false
        distinct.add(key)
        return true
      })
      .map((a) => ({
        a,
        reason:
          !w || !workspaceOnline(w)
            ? '原工作区所在设备离线'
            : canAccess(a, w, stations.snapshot?.local.id),
      }))
  }
  async function transfer(
    request: Extract<Popup, { kind: 'transfer' }>,
    target: ProgramOption,
    asNew: boolean,
  ) {
    const source = profile.chats.find((h) => h.id === request.chat.id)
    if (!source?.structured || source.archived) throw Error('对话不可用')
    const branch = request.branch
    const choice = transferTargets(source, branch).find((t) => t.a.key === target.key)
    if (!choice || choice.reason) throw Error(choice?.reason || 'Agent 已离线，请重新选择')
    const a = choice.a
    const owner = servers.get(slotOf(source.id))
    if (!owner) throw Error('请先连接原对话所在设备')
    const live = liveChats.current.get(source.id)
    if (!asNew && !branch && (live?.running() || live?.occupied()))
      throw Error('请先结束当前任务，或转换为新对话')
    const prior = transferOf(servers.profile.chats.find((h) => h.id === source.id) ?? source)
    const root = raw(source.id)
    const key = programKey(a)
    if (
      !branch &&
      !asNew &&
      source.pendingSwitch &&
      prior?.sessions.some((s) => s.id === prior.active && s.key === key)
    ) {
      clearSwitch(source.id)
      setPopup(null)
      return
    }
    const native = !prior && source.agent === 'codex' && bindingKey(source, owner.c) === key
    if (branch && native && request.turn !== undefined) {
      await nativeFork(source.id, request.turn, request.item)
      return
    }
    if (live) await live.snapshot()
    else await syncHistory(source.id)
    const page = await historyPage(source.id)
    if (!page.complete) throw Error('历史尚未加载完整，请先打开原对话')
    const log = await historyLog(source.id)
    const current = through(log.blocks, request.turn)
    if (
      !current.length &&
      request.turn !== null &&
      !(branch && request.item && request.turn === 'before:' + request.item.turnId)
    )
      throw Error('此对话还没有可接续的消息')
    if (branch && native && current.at(-1)?.completed) {
      await nativeFork(source.id, current.at(-1)!.completed!, request.item)
      return
    }
    const cursor = current
      .at(-1)
      ?.items.find((e) => e.kind === 'turnEnd' && e.status === 'completed')?.forkCursor
    if (
      branch &&
      !prior &&
      cursor &&
      ['claude', 'antigravity'].includes(source.agent) &&
      bindingKey(source, owner.c) === key
    ) {
      await nativeFork(source.id, 'acp:' + cursor, request.item, current)
      return
    }
    const w = resolveWorkspace(prior?.workspace, servers.list) || sourceWorkspace(source, owner.c)
    const copy = asNew || branch
    const bound = prior?.sessions.find((s) => s.key === key)
    if (
      !copy &&
      bound &&
      !servers.profile.chats.some(
        (h) => raw(h.id) === bound.id && !h.archived && h.agent === bound.agent,
      )
    )
      throw Error(missing)
    const targetId = (!copy && bound?.id) || crypto.randomUUID()
    const session: NativeBinding = { id: targetId, key, agent: a.kind }
    const original: NativeBinding = {
      id: root,
      agent: source.agent,
      key: bindingKey(source, owner.c),
      started: true,
    }
    const existing = prior?.sessions ?? [original]
    const updated = await Promise.all(
      existing.map((s) => (s.id === (prior?.active ?? root) ? checkpoint(s, log.blocks, root) : s)),
    )
    if (!copy && !bound) updated.push(session)
    const t: Transfer = {
      root: copy ? targetId : root,
      active: targetId,
      revision: copy ? 1 : (prior?.revision ?? 0) + 1,
      sessions: copy ? [session] : updated,
      workspace: w,
      source: copy ? root : prior?.source,
    }
    const project = profile.projects.find((p) => p.id === source.projectId)
    const name = copy ? branchTitle(source, profile.chats, pendingNames.current) : source.name
    let created: string | undefined
    let createdOn: Connection | undefined
    let resume: (() => void) | undefined
    if (copy) pendingNames.current.add(name)
    try {
      if (!copy && live) resume = await live.release(false)
      if (!copy) await syncHistory(source.id, true)
      if (copy) await cloneHistory(source.id, targetId, current, agentTitle(source.agent))
      if (copy || !bound) {
        const transfer = copy ? t : { root }
        if (a.type === 'device') {
          const d = a.device
          const opened = await servers.startStation(
            d,
            a.program,
            d.id === stations.snapshot?.local.id ? stations.snapshot.directory : d.name,
            targetId,
            { name, transfer },
          )
          created = opened.id
          createdOn = opened.connection
        } else {
          const { id: slot, c } = a.server
          const id = local(slot, targetId)
          const now = Date.now()
          const chat: Chat = {
            id,
            transfer,
            instance: a.instance,
            structured: true,
            linkedWorkspace: true,
            projectId: null,
            agent: a.kind,
            cwd: c.profile.defaultWorkspace,
            created: now,
            updated: now,
            name,
            customName: true,
          }
          if (!(await save({ type: 'newChat', chat }, undefined, true))) throw Error('无法建立目标对话')
          created = id
        }
      }
      if (copy && created) {
        const id = created
        if (request.item) {
          const connection = a.type === 'server' ? a.server.c : createdOn
          if (connection) await branchDraft(draftKey(connection, id), source.id, request.item)
        }
        bind(id, project, w)
        await syncHistory(id, true)
        created = undefined
        latestOpen.current(id, 'center', source.id)
        setBoardState('chat')
        setView(null)
      } else {
        const item = servers.profile.chats.find((h) => h.id === source.id)
        if (!item) throw Error('来源对话已移除')
        if (bound?.started) stageSwitch((old) => ({ ...old, [source.id]: t }))
        else {
          if (!(await save({ type: 'chat', chat: { ...item, transfer: t } }, undefined, true)))
            throw Error('无法保存接续位置')
          clearSwitch(source.id)
        }
        resume = undefined
        created = undefined
        if (!ids(tree).includes(source.id)) latestOpen.current(source.id, 'center', active)
        setBoardState('chat')
        setView(null)
      }
      setPopup(null)
    } catch (e) {
      resume?.()
      if (created) {
        // Only roll back the empty index created by this operation. No native
        // agent has been launched and no vendor chat is ever deleted here.
        try {
          if (a.type === 'device') {
            await stationChange(
              { device: a.device.id, program: a.program.key },
              { ...source, id: created },
              true,
              false,
            )
            servers.tabs(slotOf(created), { ...source, id: created }, true)
          } else receive(await deleteChat(created, false), slotOf(created), a.server.catalog)
        } catch {
          throw Error('未能完成转换或移除新索引，请检查设备连接')
        }
      }
      if (copy) await saveHistory(targetId, { op: 'delete' }).catch(() => {})
      throw e
    } finally {
      if (copy) pendingNames.current.delete(name)
    }
  }
  const canMove = (chat: Chat, project: Project | null) =>
    (!project || !chat.workspace || workspaceOnline(chat.workspace)) &&
    canGroup(chat, project, servers.get(slotOf(chat.id))?.c)
  const move = async (id: string, project: string | null) => {
    const chat = profile.chats.find((h) => h.id === id)
    const p = profile.projects.find((item) => item.id === project)
    const source = servers.get(slotOf(id))
    if (!source || !chat || (project && !p) || !canMove(chat, p ?? null)) return
    try {
      const workspace =
        p && (chat.workspace || source.c.station)
          ? location(p)
          : chat.workspace && { ...chat.workspace, project: undefined }
      if (source.c.station && source.c.profile.nativeSync) {
        setBusy(true)
        try {
          await servers.writeNative(source.id, {
            action: 'move',
            chat: raw(id),
            id: p?.nativeId ?? null,
          })
        } finally {
          setBusy(false)
        }
      } else if (!source.c.station && !chat.workspace && !(await save({ type: 'move', id, project }))) {
        return
      }
      bind(id, p, workspace)
      patch({
        folded: saved.folded.filter((k) =>
          project ? k !== project && k !== 'projects' : k !== 'recent',
        ),
      })
      setToast(p ? '已移到「' + p.name + '」' : '已移到普通对话，工作目录不变')
    } catch (e) {
      setToast(String(e))
    }
  }
  // A click changes the visible list immediately. Serialize snapshots so a late
  // acknowledgement cannot undo a second deletion or broaden an old request.
  const queue = useRef(saved.removals)
  const checkpointQueue = useRef(Promise.resolve())
  const [wakeRemovals, wake] = useState(0)
  const draining = useRef(false)
  const scopeOf = (id: string) => servers.saved.find((s) => s.id === slotOf(id))?.scope
  function saveRemovals(next: Removal[]) {
    queue.current = next
    setSaved((s) => ({ ...s, removals: next }))
    return persistRemovals(next)
  }
  function persistRemovals(next: Removal[]) {
    const write = checkpointQueue.current
      .catch(() => {})
      .then(() => preferences.commit(key + '.removals', JSON.stringify(next)))
    checkpointQueue.current = write
    void write.catch(() => {})
    return write
  }
  const drainingChats = useRef(new Map<string, Promise<unknown>>())
  function removeSide(chat: Chat, side: string) {
    const execution = runtimeId(chat)
    const row = servers.profile.chats.find((h) => h.id === execution) ?? chat
    const slot = servers.get(slotOf(execution))
    const marker: Removal = {
      root: raw(chat.id),
      id: raw(execution),
      side,
      agent: row.agent,
      scope: scopeOf(execution),
      created: row.created,
      thread: row.thread ?? undefined,
      program: bindingKey(
        row,
        slot?.c ?? { station: servers.saved.find((s) => s.id === slotOf(execution))?.binding },
      ),
    }
    if (!validCompanion(marker) || queue.current.some((m) => m.root === marker.root && m.side === side))
      return
    void saveRemovals([...queue.current, marker, { ...marker, scope: scopeOf(chat.id), local: true }])
    nextToast((n) => n + 1)
    setToast('对话已删除')
  }
  function removeChat(chat: Chat) {
    const root = raw(chat.id)
    const original = servers.profile.chats.find((h) => h.id === chat.id) ?? chat
    const t = transferOf(original)
    const owner = servers.get(slotOf(chat.id))
    const scope = scopeOf(chat.id)
    const draft = owner ? draftKey(owner.c, chat.id) : scope && servers.offlineKey(chat.id, scope)
    const bindings = t?.sessions ?? [{ id: root, key: '', agent: original.agent }]
    const markers: Removal[] = bindings.map((b) => {
      const row =
        b.id === root
          ? original
          : servers.profile.chats.find((h) => raw(h.id) === b.id && h.transfer?.root === root)
      const slot = row && servers.get(slotOf(row.id))
      const station = row && servers.saved.find((s) => s.id === slotOf(row.id))?.binding
      const program =
        b.key ||
        (row && (slot || station || row.instance) ? bindingKey(row, slot?.c ?? { station }) : undefined)
      return {
        id: b.id,
        root,
        agent: b.agent,
        program,
        scope: row && scopeOf(row.id),
        created: row?.created,
        thread: row?.thread ?? undefined,
        revision: b.id === root ? t?.revision : undefined,
        native: !!t || !!chat.structured || chat.agent === 'codex',
      }
    })
    // Local history and drafts are independent of the devices' availability.
    markers.push({
      id: root,
      root,
      scope,
      created: original.created,
      agent: original.agent,
      local: true,
      draft,
      ids: bindings.map((b) => b.id),
      revision: t?.revision,
    })
    const closing = liveChats.current.get(chat.id)?.remove()
    if (closing)
      drainingChats.current.set(
        root,
        closing.catch(() => {}),
      )
    void saveRemovals([...queue.current.filter((m) => !(m.side && m.root === root)), ...markers])
    nextToast((n) => n + 1)
    setToast('对话已删除')
    setPopup(null)
    clearSwitch(chat.id)
    for (const b of bindings) cancelHistory(b.id === root ? chat.id : b.id)
    setSaved((s) => ({
      ...s,
      nativeInput: s.nativeInput.filter((x) => x !== chat.id),
      disconnected: s.disconnected.filter((x) => x !== chat.id),
    }))
    taskAlerts.forget(chat.id)
    forgetChatView(chat.id)
    bind(chat.id)
    fresh.current.delete(chat.id)
    mark(chat.id, false)
    if (ids(tree).includes(chat.id) || originals.includes(chat.id)) hide(chat.id, true)
    else forget(chat.id)
  }
  const erasedRooms = useRef(new WeakSet<Removal>())
  const retries = useRef(
    new WeakMap<Removal, { time: number; delay: number; connection?: object; version?: string }>(),
  )
  useEffect(() => {
    if (!saved.removals.length || draining.current) return
    const batch = queue.current
    const done = new Set<Removal>()
    let timer = 0,
      cancelled = false,
      nextAttempt = Infinity
    async function attempt(
      m: Removal,
      connection: object | undefined,
      action: () => Promise<void | false>,
      version?: string,
    ) {
      const last = retries.current.get(m)
      const previous =
        last && last.connection === connection && last.version === version ? last : undefined
      if (previous && previous.time > Date.now()) {
        nextAttempt = Math.min(nextAttempt, previous.time)
        return
      }
      try {
        if ((await action()) !== false) done.add(m)
      } catch (error) {
        // A missing protocol method cannot appear on the same installation.
        // Recheck after reconnect/upgrade, or as soon as a purge receipt
        // becomes available. Keep the original durable marker in every case.
        const cause = String(error)
        const delay = cause.includes('PT_DELETE_UNSUPPORTED')
          ? Infinity
          : Math.min(
              Math.max(
                cause.includes('PT_DELETE_AUTH_REQUIRED') ? 60000 : 0,
                (previous?.delay ?? 500) * 2,
              ),
              300000,
            )
        const time = Date.now() + delay
        retries.current.set(m, { time, delay, connection, version })
        nextAttempt = Math.min(nextAttempt, time)
      }
    }
    // Another client can delete an entire conversation while we have only
    // a pending companion deletion. An empty list is never a receipt.
    const sourceFor = (m: Removal) =>
      servers.list.find((s) =>
        m.scope
          ? servers.saved.find((entry) => entry.id === s.id)?.scope === m.scope
          : s.c.station
            ? bindingKey({ agent: m.agent }, s.c) === m.program
            : !!m.program && s.c.profile.chats.some((h) => bindingKey(h, s.c) === m.program),
      )
    async function remote(m: Removal) {
      const native = m.native === true || !!m.side
      const row = servers.profile.chats.find(
        (h) => raw(h.id) === m.id && (!m.scope || scopeOf(h.id) === m.scope),
      )
      if (!row) {
        const slot = sourceFor(m)
        if (slot)
          await attempt(m, slot.catalog, async () => {
            if (!(await removalConfirmed(slot, m.id, native))) throw Error()
          })
        return
      }
      if (m.side) {
        const child = m.side
        const slot = servers.get(slotOf(row.id))
        if (
          !slot ||
          row.agent !== m.agent ||
          row.created !== m.created ||
          (m.program && bindingKey(row, slot.c) !== m.program) ||
          (m.thread && row.thread !== m.thread)
        )
          return
        await attempt(m, slot.catalog, async () => {
          const station = slot.c.station
          if (station) {
            const reply = await invoke<{ removed: string }>('station_index', {
              device: station.device,
              input: { op: 'removeCompanion', program: station.program, id: m.id, child },
            })
            if (reply?.removed !== child) throw Error('侧聊删除未确认')
          } else await onServer(slot.id)('delete_companion', { chatId: m.id, child })
        })
        return
      }
      const slot = servers.get(slotOf(row.id))
      if (!slot || (native && row.instance && slot.c.unavailable?.includes(row.instance))) return
      if (
        row.agent !== m.agent ||
        (m.program && bindingKey(row, slot.c) !== m.program) ||
        (m.created != null && row.created !== m.created) ||
        (m.thread && row.thread !== m.thread) ||
        (m.root !== m.id && row.transfer?.root !== m.root) ||
        m.revision !== transferOf(row)?.revision ||
        (native && !m.scope && !m.program)
      )
        return
      await attempt(
        m,
        slot.catalog,
        async () => {
          if (native && row.transfer) {
            if (slot.c.station) await stationChange(slot.c.station, row, true, true, true)
            else await checkRemoval(row, true)
          }
          if (slot.c.station) {
            await stationChange(slot.c.station, row, true, native)
            servers.tabs(slot.id, row, true)
          } else if (row.direct) servers.tabs(slot.id, row, true)
          else receive(await deleteChat(row.id, native, row.transfer), slot.id, slot.catalog)
        },
        native
          ? [
              slot.c.codexVersion,
              slot.c.signedOut,
              ...(slot.c.detectedAgents ?? []).filter((a) => a.kind === row.agent).map((a) => a.version),
            ].join('|')
          : undefined,
      )
    }
    const run = async () => {
      draining.current = true
      try {
        try {
          await checkpointQueue.current
        } catch {
          try {
            await persistRemovals(queue.current)
          } catch {
            nextAttempt = Date.now() + 5000
            return
          }
        }
        for (const root of new Set(batch.map((m) => m.root))) {
          const items = batch.filter((m) => m.root === root)
          await drainingChats.current.get(root)
          drainingChats.current.delete(root)
          const local = Promise.all(
            items
              .filter((m) => m.local)
              .map((cleanup) => {
                const chat = cleanup.side
                  ? servers.profile.chats.find(
                      (h) => raw(h.id) === root && (!cleanup.scope || scopeOf(h.id) === cleanup.scope),
                    )
                  : undefined
                const slot = chat
                  ? servers.get(slotOf(chat.id))
                  : cleanup.side && cleanup.scope
                    ? sourceFor(cleanup)
                    : undefined
                return attempt(cleanup, slot?.catalog, async () => {
                  if (cleanup.side) {
                    if (!erasedRooms.current.has(cleanup)) {
                      await saveHistory(root, { op: 'removeRoom', room: cleanup.side })
                      erasedRooms.current.add(cleanup)
                    }
                    if (!slot) return false as const
                    if (!chat) {
                      if (!(await removalConfirmed(slot, root, false))) throw Error()
                      return
                    }
                    await syncHistory(chat.id, true, cleanup.side)
                    return
                  }
                  await Promise.all(
                    [...new Set(cleanup.ids ?? items.map((m) => m.id))].map(removeHistory),
                  )
                  if (cleanup.draft) await discardDraft(cleanup.draft)
                })
              }),
          )
          // Keep the source until its linked sessions have been visited.
          const work = items
            .filter((m) => !m.local)
            .sort((a, b) => Number(a.id === root) - Number(b.id === root))
          for (const m of work) {
            if (cancelled) break
            await remote(m)
          }
          await local
          if (cancelled) break
        }
      } finally {
        draining.current = false
        if (done.size) void saveRemovals(queue.current.filter((m) => !done.has(m)))
        else if (cancelled) wake((n) => n + 1)
        else if (isFinite(nextAttempt))
          timer = window.setTimeout(() => wake((n) => n + 1), Math.max(0, nextAttempt - Date.now()))
      }
    }
    void run()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [servers.profile, servers.saved, saved.removals, wakeRemovals])
  const resumeChat = (id: string) =>
    setSaved((s) =>
      s.disconnected.includes(id) ? { ...s, disconnected: s.disconnected.filter((x) => x !== id) } : s,
    )
  const end = async (chat: Chat) => {
    setBusy(true, slotOf(chat.id))
    try {
      if (chat.structured) {
        await liveChats.current.get(chat.id)?.release(true)
        setSaved((s) => ({ ...s, disconnected: [...new Set([...s.disconnected, chat.id])] }))
        activity.set(chat.id, 'closed')
        taskAlerts.forget(chat.id)
        setPopup(null)
        return
      }
      await stop(chat.id)
      hide(chat.id, true)
      setToast('已结束该终端，保存的聊天仍可恢复')
      setPopup(null)
    } finally {
      setBusy(false, slotOf(chat.id))
    }
  }
  const logout = async () => {
    await servers.disconnect(scope, false, true)
    setPopup(null)
    setView('remote')
  }
  const fold = (id: string) =>
    patch({
      folded: saved.folded.includes(id) ? saved.folded.filter((k) => k !== id) : [...saved.folded, id],
    })
  useEffect(() => {
    try {
      preferences.setItem(
        key,
        JSON.stringify({
          ...saved,
          removals: undefined,
          tree,
          active,
          zoom,
          original,
          view,
          home,
        }),
      )
    } catch {
      setToast('未能保存本机布局')
    }
  }, [saved, tree, active, zoom, original, view, home, key])
  const glass = look.scene === 5 && machine.device.platform !== 'linux'
  useLayoutEffect(() => {
    let live = true
    void setMaterial(glass).catch(() => {
      if (live && glass) {
        setSaved((v) => ({ ...v, look: { ...v.look, scene: 3 } }))
        setToast('系统毛玻璃不可用，已恢复纯色背景')
      }
    })
    return () => {
      live = false
    }
  }, [glass])
  useLayoutEffect(() => {
    document.documentElement.dataset.platform = machine.device.platform
    applyLook(look)
    setWindowOpacity(look.windowOpacity)
  }, [look, machine.device.platform])
  useEffect(() => {
    if (machine.device.platform === 'macos') syncControlColors()
  }, [look.theme])
  useEffect(() => rememberAppearance(saved.look, wallpaper.key), [saved.look, key])
  useEffect(() => {
    const shortcuts = (e: KeyboardEvent) => {
      if (document.querySelector('.ssh-dialog,.image-viewer,.folder-picker') || e.defaultPrevented)
        return
      if (
        e.key === 'Escape' &&
        document.querySelector('.check-tip[role="tooltip"],.temporary-tip[role="tooltip"],.pt-meter-tip')
      )
        return
      if (servers.editor && view === 'remote') {
        if (
          e.key === 'Escape' &&
          !e.isComposing &&
          !document.querySelector('[role=dialog],.menu[data-state=open]')
        )
          void servers.cancel().catch((e) => setToast(String(e)))
        return
      }
      if (e.isComposing || popup || (e.target instanceof HTMLInputElement && e.target.dataset.sliding))
        return
      if (e.defaultPrevented || document.querySelector('.approval')) return
      if (e.key === 'Escape') {
        if (
          (e.target instanceof Element &&
            e.target.closest(
              '.local-account,.device-editor,.activity-search,.server-alias,.path-editor,.instructions,.pair-panel',
            )) ||
          document.querySelector('.menu[data-state=open]')
        )
          return
        if (view === 'remote' && stations.detail !== null) {
          stations.inspect(null)
          e.preventDefault()
        } else if (view === 'remote' && servers.detail !== null) {
          servers.inspect(null)
          e.preventDefault()
        } else if (view) {
          showView(null)
          e.preventDefault()
        } else if (
          restoring &&
          !home &&
          !document.body.matches('.moving,.resizing') &&
          !document.querySelector(
            '.menu[data-state=open],.model-anchor[data-state=open],.pane.active :is(.history-scroll,.composer-choices,.compose-error,[data-escape])',
          ) &&
          (!(e.target instanceof HTMLTextAreaElement) ||
            e.target.matches(
              '.compose-input:not([readonly]),.thread-editor textarea:not([data-prediction])',
            ))
        ) {
          e.preventDefault()
          e.stopPropagation()
          toggleZoom(active)
        }
        return
      }
      const k = keys.match(e)
      if (!k) return
      if (k === 'attention') {
        if (!e.repeat) nextAttention()
      } else if (
        (k === 'focus-main' || k === 'focus-side') &&
        !home &&
        !view &&
        liveChats.current.has(active)
      ) {
        if (!e.repeat) focusChat(k === 'focus-side')
      } else if (k === 'k') setPopup({ kind: 'search' })
      else if (k === 'n') void create()
      else if (k === 'b') {
        if (!e.repeat) toggleSide()
      } else if (k === ',') showView('appearance')
      else if (k === 'enter' && active && !view && !home) {
        if (
          !e.repeat &&
          !document.querySelector(
            '.menu[data-state=open],.model-anchor[data-state=open],.pane.active .composer-choices',
          )
        )
          toggleZoom(active)
      } else if (k === 'w' && active && !view && !home) hide(active)
      else if (/^[1-9]$/.test(k)) select(ids(visibleTree)[Number(k) - 1])
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    document.addEventListener('keydown', shortcuts, true)
    return () => document.removeEventListener('keydown', shortcuts, true)
  })
  return {
    home,
    goHome,
    boardOpened,
    windowHidden: hidden,
    resumeChat,

    servers,
    stations,
    programs,
    shared,
    agentLogins,
    reportLogin,
    page,
    updatePage,
    forgetPage,
    promote,
    firstPosts,
    liveChats,
    consultations,
    retention,
    finishLaunch,
    launches,
    pluginPage,
    setPluginPage,
    destination,
    enterServer,
    activity,
    retained,
    wallpaper,
    busyIds,
    c,
    profile,
    scope,
    addServer,
    settingsScroll,
    systemDeviceName: machine.device.name,
    localDevice: { ...machine.device, name: stations.snapshot?.local.name || machine.device.name },
    active,
    tree,
    zoom,
    visibleTree,
    restoring,
    locked,
    toggleLock,
    toggleInput,
    workspaceName,
    workspaceOnline,
    showDevice,
    adding,
    setAdding,
    addProgram(kind: 'device' | 'server', id: string) {
      showDevice({ kind, id })
      setAdding(kind + ':' + id)
    },
    undoLayout: layoutStep(journal.past, journal.future),
    redoLayout: layoutStep(journal.future, journal.past),
    relayout,
    applyPreset,
    setActive: focus,
    taskAlerts,
    canMove,
    move,
    removeChat,
    removeSide,
    unread: saved.unread,
    mark,
    focusChat,
    nextAttention,
    copyChat,
    cachedLog,
    searchState,
    view,
    showView,
    select,
    drop,
    place,
    hide,
    toggleZoom,
    transition,
    popup,
    setPopup,
    save,
    refresh,
    create,
    fork,
    transfer,
    finishSwitch,
    transferTargets,
    end,
    logout,
    busy,
    syncing,
    onReady,
    onSubmitted,
    fresh,
    toast,
    toastSequence,
    setToast,
    saved,
    patch,
    fold,
    toggleSide,
    look,
    prefs,
    key,
    keys,
  }
}
export type Model = ReturnType<typeof useWorkspace>
