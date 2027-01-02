import { retainedRefs } from './mentions'
import type { Revision } from './Revision'
import type { ChatView } from './viewState'
import type { Catalog } from '../catalog'
import type { SavedDraft, PendingFile } from '../drafts'
import { DraftQueue } from '../drafts'
import type { Side } from './Companions'
import type { AgentRow } from './Agents'
import { idOf, type Settings, type ContextRef, type Skill, type Controls } from './controls'
import type { Usage } from './ContextMeter'
import type { Decision } from './Approval'
import type { ImagePacket } from './Images'
import { restoreQuestions, restoreDetails, reconcileAcp } from './recent'
import { TurnLog, type Entry } from './turnLog'
import { Edits, expand, adjust, type Paste, type Selection } from './editing'
import { Delivery, type Letter } from './delivery'
import { ToolOutputs } from './toolOutput'
import type { ModelCatalog } from '../catalog'

export type Capabilities = {
  occurrences?: boolean
  itemOutput?: boolean
  stepModel?: boolean
  compact?: boolean
  resumeInterrupted?: boolean
  recoverable?: boolean
  nativeDelete?: boolean
  cliDelete?: boolean
  nativeLoad?: boolean
  nativeResume?: boolean
  nativeFork?: boolean
  nativeTitle?: boolean
  nativeStatus?: boolean
  nativeQueue?: boolean
  nativeQuota?: boolean
  childUpdates?: boolean
  embeddedContext?: boolean
  audio?: boolean
  nativeRead?: boolean
  edit?: boolean
  steer?: boolean
  prediction?: boolean
  sideChat?: boolean
  files?: boolean
  images?: boolean
  goal?: boolean
  skills?: boolean
  fork?: boolean
}
export type Packet = Entry &
  ImagePacket &
  Partial<Controls> &
  Usage & {
    type: string
    unread?: boolean
    ownerDevice?: string
    applied?: boolean
    version?: number
    manage?: boolean
    external?: boolean
    authoritative?: boolean
    matches?: { id: string; snippet: string; turn?: string }[]
    queue?: { id: string; requestId?: string; text: string; editable?: boolean }[]
    guide?: string
    elapsedMs?: number
    token?: string
    received?: boolean
    beforeTurn?: string
    locked?: boolean
    part?: number
    requestId?: string
    questions?: Decision['questions']
    uncertain?: boolean
    target?: string
    tab?: string
    access?: string
    confirmed?: boolean
    invalidContext?: boolean
    skills?: Skill[]
    mode?: string
    modes?: Settings['modes']
    profiles?: string[]
    models?: Catalog['models']
    blocking?: boolean
    commands?: string[]
    descriptions?: Record<string, string>
    agents?: AgentRow[]
    worker?: AgentRow
    entry?: Entry & { type?: string }
    older?: boolean
    rows?: Side[]
    entries?: Entry[]
    action?: string
    created?: boolean
    objective?: string
    seconds?: number
    side?: boolean
    previous?: string
    name?: string
    config?: Settings
    busy?: boolean
    resumeOnly?: boolean
    imageInput?: boolean
    more?: boolean
    cwd?: string
    reason?: string
    message?: string
    rpcCode?: number
    state?: string
    op?: string
    capabilities?: Capabilities
  }
export type Command = { op: string; [k: string]: unknown }
export const temporary = (key: string) => key.startsWith('draft:')
type LaunchOptions = {
  caps: Capabilities
  settings?: Settings
  controls?: Controls
  menu?: ModelCatalog
}
export class Room {
  opening = false
  clientKey = crypto.randomUUID()
  log: HTMLElement | null = null
  repaint?: () => void
  phase: 'closed' | 'opening' | 'ready' | 'working' = 'opening'
  title = ''
  text = ''
  draftGoal?: string
  pastes: Paste[] = []
  readonly edits = new Edits()
  get hasText() {
    return !!this.text.trim() || this.pastes.length > 0
  }
  files: PendingFile[] = []
  refs: ContextRef[] = []
  skills?: Skill[]
  quote = ''
  source = ''
  turn?: string
  started?: number
  lastDone?: string
  notice = ''
  stopOnResume?: string
  stopping = false
  editing?: Revision
  lease?: 'busy' | 'idle' | 'unsupported' | 'claiming' | 'closed'
  leaseDevice?: string
  locked = false
  resumeTurn?: string
  issue?: import('./sessionStatus').SessionIssue
  modelWait: 'loading' | 'unavailable' | 'restart' | '' = ''
  transport = 0
  stepRequest?: string
  nativeQueue: (NonNullable<Packet['queue']>[number] & { revision?: string })[] = []
  queueVersion?: number
  queueRequest?: string
  search?: { id: string; accept: (hits: NonNullable<Packet['matches']>) => void }
  nativeBusy = false
  manualCompact?: 'pending' | 'running'
  readRevision?: string
  resuming = false
  retrying = ''
  thinking?: { id: string; part?: number; text: string }
  private failure = ''
  private refreshing = false
  private replay?: TurnLog
  needsSetup = false
  usage?: Usage
  prediction = ''
  predictionTurn?: string
  get canPredict() {
    return (
      this.phase === 'ready' &&
      !this.locked &&
      !this.text &&
      !this.pastes.length &&
      !this.quote &&
      !this.refs.length &&
      !this.files.length &&
      !this.approvals.size &&
      !this.delivery.rows.length &&
      !this.delivery.pending &&
      !this.guidance &&
      !this.editing &&
      !this.retrying
    )
  }
  dismissPrediction() {
    this.prediction = ''
    this.predictionTurn = undefined
  }
  commands?: string[]
  descriptions?: Record<string, string>
  controls?: Controls
  settings?: Settings
  caps: Capabilities = {}
  follow = true
  placePrompt = false
  jump?: (top?: number) => void
  awayFromTail = false
  scroll = 0
  before = 0
  diskBefore?: number
  more = false
  fetching = false
  attempt = 0
  agents = new Map<string, AgentRow>()
  awaitingTools: string[] = []
  private collectApprovals() {
    this.awaitingTools = Array.from(this.approvals.values()).flatMap((a) => (a.toolId ? [a.toolId] : []))
  }
  planRequest?: string
  dismissedPlan?: string
  approvals = new Map<number | string, Decision>()
  delivery: Delivery
  standby?: LaunchOptions
  launch?: LaunchOptions & {
    letter: Letter
    folded?: { text: string; pastes: Paste[] }
    dispatched?: boolean
  }
  outgoing = new Map<
    string,
    Pick<Entry, 'text' | 'origin' | 'refs' | 'quote' | 'source' | 'attachments'> & {
      priorImages?: boolean
      imageKeys?: (string | null)[]
      keepNative?: boolean
    }
  >()
  preview?: Letter
  progress = ''
  startupError = false
  previousControls?: Controls
  // Only the view reads proposed values. Delivery, persistence and policy
  // checks keep using the last configuration confirmed by the provider.
  private changes = new Map<string, string>()
  private applying?: { key: string; value: string; write: (cmd: Command) => void }
  get displayedControls() {
    const c = this.controls ?? this.previousControls
    if (!c || !this.changes.size) return c
    return {
      ...c,
      saving: false,
      fields: c.fields.map((f) => {
        const value = this.changes.get(idOf(f))
        return value === undefined ? f : { ...f, value }
      }),
    }
  }
  get displayedSettings() {
    const s = this.settings
    if (!s || !this.changes.size) return s
    return {
      ...s,
      applying: false,
      access: this.changes.get('permission') ?? s.access,
      mode: this.changes.get('mode') ?? s.mode,
    }
  }
  selectConfig(key: string, value: string, write: (cmd: Command) => void) {
    this.changes.set(key, value)
    this.flushConfig(write)
  }
  flushConfig(write: (cmd: Command) => void) {
    if (this.applying || this.busy || this.locked || !this.loaded || (!this.settings && !this.controls))
      return
    for (const [key, value] of this.changes) {
      const s = this.settings
      const f = this.controls?.fields.find((field) => idOf(field) === key)
      const current = s ? (key === 'permission' ? s.access : s.mode) : f?.value
      if (current === value) {
        this.changes.delete(key)
        continue
      }
      const valid = s
        ? key === 'permission'
          ? s.profiles?.includes(value)
          : s.modes?.some((m) => m.value === value)
        : f?.choices.some((c) => c.value === value)
      if (!valid) {
        this.changes.delete(key)
        this.delivery.pause()
        this.notice = '当前配置已变化，请重新选择'
        continue
      }
      this.applying = { key, value, write }
      if (s) this.settings = { ...s, applying: true }
      else if (this.controls) this.controls = { ...this.controls, saving: true }
      write(
        s && key === 'permission'
          ? { op: 'permission', access: value }
          : { op: 'configure', field: key, value },
      )
      return
    }
  }
  private finishConfig() {
    const pending = this.applying
    if (!pending) return
    this.applying = undefined
    if (this.changes.get(pending.key) === pending.value) this.changes.delete(pending.key)
    this.flushConfig(pending.write)
  }
  private cancelConfig() {
    this.applying = undefined
    this.changes.clear()
  }
  guidance?: string
  get sending() {
    return this.preview &&
      (this.delivery.pending === this.preview || !this.delivery.rows.includes(this.preview))
      ? this.preview
      : undefined
  }
  private older?: TurnLog
  private outputCache?: ToolOutputs
  get outputs() {
    return (this.outputCache ??= new ToolOutputs())
  }
  transcript = new TurnLog()
  // Only an explicit send can survive an idle reconnect. A dispatched
  // request belongs exclusively to Delivery (and can become uncertain).
  wakeLetter?: Letter
  requested = false
  get quietIdle() {
    return (
      !this.busy &&
      !this.launch &&
      !this.waiting &&
      !this.delivery.pending &&
      !this.wakeLetter &&
      !this.nativeBusy &&
      !!(this.everLoaded || this.transcript.size)
    )
  }
  failWake() {
    if (!this.wakeLetter) return
    this.delivery.pause()
    this.wakeLetter = undefined
    this.requested = true
  }
  everLoaded = false
  continuing = false
  acp = false
  keepHistory = false
  previewOnly = false
  resumeOnly = false
  pageReady?: (success: boolean) => void
  failedTurn = false
  handoff = false
  control?: import('./controlStream').ActivityGroup
  showDisk(log: TurnLog, before?: number) {
    this.transcript = log
    this.keepHistory = this.acp
    this.previewOnly = true
    this.diskBefore = before
    this.refreshing = this.phase === 'opening'
  }
  showRecent(log: TurnLog) {
    if (
      (this.loaded && !this.resumeOnly) ||
      this.transcript.size ||
      this.older ||
      this.replay ||
      this.launch ||
      this.busy
    )
      return false
    this.transcript = log
    this.previousControls ??= log.previewFields
    this.previewOnly = true
    this.refreshing = this.phase === 'opening'
    return true
  }
  supplement(snapshot: TurnLog) {
    if (!snapshot.size || this.busy) return
    if (this.refreshing) this.replay = reconcileAcp(this.replay || new TurnLog(), snapshot)
    else this.transcript = reconcileAcp(this.transcript, snapshot, this.diskBefore != null)
  }
  private replaceHistory(page: TurnLog) {
    if (this.acp && this.keepHistory) {
      this.transcript = reconcileAcp(this.transcript, page, this.diskBefore != null)
      this.previewOnly = false
      return
    }
    const restored = restoreDetails(this.transcript, restoreQuestions(this.transcript, page))
    if (this.previewOnly) {
      this.transcript = restored
      this.previewOnly = false
    } else this.transcript.refresh(restored)
  }
  get activityTitle() {
    return this.thinking?.text
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#>*_\s\x60]+|[*_\s\x60]+$/g, '').trim())
      .find(Boolean)
  }
  get busy() {
    return this.phase === 'working'
  }
  get waiting() {
    return Array.from(this.approvals.values()).some((r) => r.blocking !== false)
  }
  get loaded() {
    return this.phase === 'working' || this.phase === 'ready'
  }
  constructor(
    public key: string,
    changed: () => void,
  ) {
    this.delivery = new Delivery(() => {
      if (this.preview && this.preview.state !== 'sending') this.preview = undefined
      changed()
    })
  }
  reset(phase: 'closed' | 'opening') {
    this.outputCache?.clear()
    this.outputCache = undefined
    this.stepRequest = this.queueRequest = this.queueVersion = undefined
    this.applying = undefined
    this.handoff = false
    this.pageReady?.(false)
    if (this.guidance) this.guidance = undefined
    this.stopOnResume = undefined
    this.stopping = false
    this.editing = undefined
    if (!this.launch || phase === 'closed') this.delivery.detach()
    this.preview = undefined
    if (this.turn && !this.waiting) this.resumeTurn = this.turn
    this.issue = undefined
    if (this.controls && (!this.previousControls || !this.modelWait))
      this.previousControls = { ...this.controls, saving: false }
    this.modelWait = ''
    this.lease = undefined
    this.leaseDevice = undefined
    this.transport = 0
    this.resumeOnly = false
    this.nativeBusy = this.resuming = false
    this.manualCompact = undefined
    this.readRevision = undefined
    this.retrying = this.failure = ''
    this.thinking = undefined
    this.needsSetup = false
    this.started = undefined
    this.phase = phase
    this.approvals.clear()
    this.awaitingTools = []
    this.planRequest = undefined
    this.turn = this.lastDone = this.older = undefined
    this.controls = undefined
    this.dismissPrediction()
    this.notice = ''
    // Keep the last selection visible while reconnecting.
    // Only a new "loaded" packet may re-enable sending and replace capabilities.
    if (this.settings?.applying) this.settings = { ...this.settings, applying: false }
    this.fetching = false
    this.replay = undefined
    this.refreshing = phase === 'opening' && (!!this.transcript.size || this.acp)
  }
  receive(p: Packet, log?: HTMLElement | null, view?: ChatView) {
    if (
      p.turnId &&
      this.turn &&
      p.turnId !== this.turn &&
      ['retrying', 'turnError', 'thinking', 'done'].includes(p.type)
    )
      return false
    if (
      this.busy &&
      (!p.turnId || !this.turn || p.turnId === this.turn || p.type === 'working') &&
      !this.older &&
      ['delta', 'output', 'item', 'approval', 'working', 'done', 'thinking'].includes(p.type)
    ) {
      this.retrying = ''
      if (p.type !== 'thinking' && (p.type !== 'item' || p.kind !== 'reasoning'))
        this.thinking = undefined
    }
    switch (p.type) {
      case 'reverted': {
        if (!p.requestId || p.requestId !== this.editing?.request || !p.turnId) break
        const removed = this.transcript.revert(p.turnId)
        if (removed) view?.discard(this.key, removed)
        this.editing = undefined
        this.preview = this.delivery.pending
        this.progress = '正在发送'
        this.follow = true
        this.lastDone = undefined
        this.dismissPrediction()
        break
      }
      case 'occurrences':
        if (this.search && this.search.id === p.requestId && p.matches) this.search.accept(p.matches)
        break
      case 'stepSettings':
        if (this.stepRequest === p.requestId && this.turn === p.turnId) {
          this.stepRequest = undefined
          if (!p.applied) this.notice = '本轮仍使用原模型设置，新选择将在下一轮生效'
        }
        break
      case 'queueReceipt':
        if (this.queueRequest === p.requestId) this.queueRequest = undefined
        break
      case 'nativeQueue': {
        if (p.version != null && this.queueVersion != null && p.version < this.queueVersion) break
        this.queueVersion = p.manage ? p.version : undefined
        const previous = new Map(this.nativeQueue.map((row) => [row.id, row]))
        this.nativeQueue = (p.queue ?? []).map((row) => {
          this.delivery.reconcile(row.requestId)
          const old = previous.get(row.id)
          return old?.revision != null && old.text === row.text && row.editable
            ? { ...row, revision: old.revision }
            : row
        })
        break
      }
      case 'nativeState':
        this.nativeBusy = p.state === 'active'
        break
      case 'retrying':
        if (this.busy) this.retrying = p.state === 'clear' ? '' : p.message || '正在重新连接…'
        break
      case 'turnError':
        if (this.busy) this.failure = p.message || '本轮执行失败'
        break
      case 'thinking': {
        if (!this.busy) break
        const prior = this.thinking
        const same = prior && prior.id === p.id && prior.part === p.part
        // Just the public summary's first line. Never store reasoning deltas.
        this.thinking = {
          id: p.id,
          part: p.part,
          text: ((same ? prior.text : '') + p.text).slice(0, 240),
        }
        break
      }
      case 'prediction':
        if (p.capabilities?.prediction === false) this.caps = { ...this.caps, prediction: false }
        if (p.turnId && p.turnId === this.lastDone && p.turnId === this.predictionTurn) {
          if (this.canPredict && p.text) this.prediction = p.text
          else this.dismissPrediction()
        }
        break
      case 'commands':
        this.commands = p.commands
        this.skills = p.skills
        this.descriptions = p.descriptions
        break
      case 'agents':
        this.agents = new Map(p.agents?.map((r) => [r.id, r]))
        break
      case 'usage':
        this.usage = { used: p.used, size: p.size }
        break
      case 'controls':
        if (Array.isArray(p.fields)) {
          if (!p.fields.length && !p.authoritative) break
          if (
            this.applying &&
            !p.saving &&
            !this.settings &&
            !p.fields.some((f) => idOf(f) === this.applying?.key && f.value === this.applying.value)
          ) {
            this.delivery.pause()
            this.cancelConfig()
            this.notice = 'Agent 未确认修改，请核对当前设置'
          }
          if (!p.saving || !this.applying) {
            this.controls = {
              fields: p.fields,
              perModel: p.perModel ?? this.controls?.perModel,
              saving: !!p.saving,
            }
            if (!p.saving) this.previousControls = undefined
          }
          if (!p.saving && !this.settings) this.finishConfig()
        }
        break
      case 'permission':
        if (this.planRequest && p.confirmed) {
          const turn = this.planRequest
          this.planRequest = undefined
          if (
            this.lastDone === turn &&
            p.mode === 'default' &&
            this.loaded &&
            !this.busy &&
            !this.waiting &&
            !this.delivery.rows.length
          )
            this.delivery.add('按照上述计划执行。', [])
        }
        if (this.settings)
          this.settings = {
            ...this.settings,
            access: p.access || this.settings.access,
            applying: !p.confirmed && this.settings.applying,
            profiles: p.profiles ?? this.settings.profiles,
            mode: p.mode ?? this.settings.mode,
            modes: p.modes ?? this.settings.modes,
            policy: undefined,
            selectedMode: undefined,
          }
        if (p.confirmed && this.settings) this.finishConfig()
        break
      case 'historyStart':
        this.older = new TurnLog()
        break
      case 'historyEnd':
        if (this.older) {
          if (this.refreshing) this.replaceHistory(this.older)
          else {
            if (this.transcript.size && log) this.before = log.scrollHeight - log.scrollTop
            this.transcript.prepend(this.older)
          }
          this.refreshing = false
          this.older = undefined
        }
        this.more = !!p.more
        this.pageReady?.(true)
        this.fetching = false
        break
      case 'modelsPending':
        if (!this.loaded) {
          this.modelWait = p.state === 'unavailable' || p.state === 'restart' ? p.state : 'loading'
          if (this.modelWait !== 'loading') this.failWake()
          if (this.replay) this.replaceHistory(this.replay)
          this.replay = undefined
          this.refreshing = false
        }
        break
      case 'loaded': {
        if (p.locked) this.failWake()
        this.everLoaded = true
        this.requested = false
        this.resumeOnly = !!p.resumeOnly
        this.modelWait = ''
        this.issue = undefined
        if (this.replay?.size && !p.resumeOnly) this.replaceHistory(this.replay)
        else if (this.previewOnly && this.transcript.size) this.resumeOnly = true
        this.replay = undefined
        if (this.acp && this.transcript.size && !this.previewOnly) this.keepHistory = true
        this.resumeTurn = undefined
        this.locked = !!p.locked
        this.lease = undefined
        this.refreshing = false
        if (this.controls || p.config) this.previousControls = undefined
        this.caps = p.capabilities || { images: p.imageInput }
        const selected = this.settings?.changed ? this.settings : undefined
        const config = p.config
        if (!config) this.settings = undefined
        else
          this.settings = {
            ...config,
            effort: config.effort || 'default',
            speed:
              config.tier === 'ultrafast'
                ? 'ultrafast'
                : ['priority', 'fast'].includes(config.tier || '')
                  ? 'fast'
                  : 'standard',
          }
        if (selected && this.settings) {
          const { model, effort, speed, tier } = selected
          Object.assign(this.settings, { model, effort, speed, tier, changed: true })
        }
        this.started = p.busy && p.elapsedMs != null ? Date.now() - p.elapsedMs : undefined
        this.phase = p.busy ? 'working' : 'ready'
        this.turn = p.turnId
        break
      }
      case 'interaction':
      case 'patch':
      case 'output':
      case 'delta':
      case 'item':
        if (
          p.kind === 'contextCompaction' &&
          this.manualCompact &&
          !this.refreshing &&
          !this.older &&
          (!this.turn || p.turnId === this.turn)
        )
          this.manualCompact = 'running'
        if (!this.refreshing && !this.older && p.type === 'item' && p.kind === 'userMessage') {
          const key =
            p.requestId ||
            this.preview?.id ||
            (this.outgoing.size === 1 ? this.outgoing.keys().next().value : undefined)
          const extras = key && this.outgoing.get(key)
          if (key && extras) {
            this.outgoing.delete(key)
            const { priorImages, imageKeys, keepNative, ...original } = extras
            const native = p.images ?? []
            const offset = keepNative ? Math.max(0, native.length - (imageKeys?.length ?? 0)) : 0
            const pictures = native.slice(0, offset)
            for (const [i, key] of (imageKeys ?? []).entries()) {
              const local = key && extras.attachments?.find((a) => a.key === key)
              const image = local ? { id: local.key, name: local.name } : native[offset + i]
              if (image) pictures.push(image)
            }
            p = { ...p, ...original, images: pictures.length || priorImages ? pictures : p.images }
          }
        }
        if (p.type === 'item' && p.kind === 'userMessage' && p.requestId)
          this.delivery.reconcile(p.requestId)
        if (!this.older && this.preview && p.kind === 'userMessage' && p.type === 'item') {
          const m = this.preview
          if (
            p.id === m.id ||
            p.requestId === m.id ||
            // Some adapters echo the user item before the delivery receipt.
            // Only collapse the visible preview. Acknowledgment still requires its ID.
            (!p.requestId && !this.refreshing && m.text.trim() && p.text?.trim() === m.text.trim())
          )
            this.preview = undefined
        }
        ;(this.older || (this.refreshing ? (this.replay ??= new TurnLog()) : this.transcript)).apply(p)
        break
      case 'approval':
        this.approvals.set(p.id, p)
        this.collectApprovals()
        break
      case 'resolved':
        this.approvals.delete(p.id)
        this.collectApprovals()
        break
      case 'working':
        this.resuming = false
        this.nativeBusy = false
        if (this.acp && this.caps.steer && p.requestId) this.delivery.submitted(p.requestId)
        if (this.acp) this.keepHistory = true
        this.previewOnly = false
        this.resumeOnly = false
        this.planRequest = undefined
        if (this.launch?.dispatched) {
          // Explicit sends during startup can steer only the first live turn.
          if (this.caps.steer && p.turnId)
            for (const row of this.delivery.rows)
              if (row.state === 'queued' && !row.origin) row.expectedTurnId = p.turnId
          this.launch = undefined
        } else if (p.turnId !== this.turn) this.stopping = false
        this.failedTurn = false
        this.handoff = false
        this.delivery.started()
        this.failure = ''
        this.dismissPrediction()
        if (!this.started || p.turnId !== this.turn || p.elapsedMs != null)
          this.started = Date.now() - (p.elapsedMs || 0)
        this.turn = p.turnId
        this.phase = 'working'
        break
      case 'done':
        if (p.turnId && this.turn && p.turnId !== this.turn) break
        this.nativeBusy = false
        this.manualCompact = undefined
        this.stepRequest = undefined
        this.outgoing.clear()
        if (this.launch?.dispatched) this.launch = undefined
        this.stopOnResume = undefined
        this.stopping = false
        this.preview = undefined
        this.phase = 'ready'
        this.turn = undefined
        this.started = undefined
        this.lastDone = p.turnId
        this.failedTurn = p.status === 'failed'
        this.delivery.finish(p.status === 'completed', p.turnId)
        if (p.status === 'failed') this.notice = this.failure || p.message || '本轮执行失败'
        break
      case 'accepted':
        if (
          p.requestId &&
          p.requestId === this.delivery.pending?.id &&
          this.settings &&
          (this.settings.policy || this.settings.selectedMode)
        )
          this.settings = { ...this.settings, policy: undefined, selectedMode: undefined }
        return this.delivery.accepted(
          p.requestId,
          !!p.turnId && this.lastDone !== p.turnId && !this.busy,
        )
      case 'notice':
        if (p.op === 'compact') {
          if (this.manualCompact === 'pending') this.manualCompact = undefined
          if (p.capabilities?.compact === false) this.caps = { ...this.caps, compact: false }
        }
        if (p.op === 'queue' && this.queueRequest === p.requestId) this.queueRequest = undefined
        if (p.op === 'edit' && p.requestId) {
          if (this.editing?.request === p.requestId && !p.uncertain) {
            this.editing = { ...this.editing, request: undefined, error: p.message || '消息未修改' }
            this.delivery.accepted(p.requestId)
          } else {
            this.editing = undefined
            this.preview = undefined
            this.delivery.fail(p.requestId, p.message || '请核对对话记录', true)
          }
          break
        }
        if (p.op === 'configure' || p.op === 'permission') {
          if (this.applying) this.delivery.pause()
          this.cancelConfig()
        }
        if (p.op === 'configure') this.planRequest = undefined
        if (p.op === 'stop') this.stopping = false
        if (p.op === 'continue') this.resuming = false
        if ((p.op === 'permission' || p.op === 'configure') && this.settings)
          this.settings = { ...this.settings, applying: false }
        if (p.op === 'configure' && this.controls) this.controls = { ...this.controls, saving: false }
        if (p.op === 'decide') this.attempt++
        if (p.op === 'send' && p.requestId) {
          if (this.preview?.id === p.requestId) this.preview = undefined
          this.delivery.fail(p.requestId, p.message || '发送失败', p.uncertain)
          break
        }
        if (p.op === 'older') {
          this.pageReady?.(false)
          this.older = undefined
        }
        this.fetching = false
        this.notice = p.message || '请求失败'
        break
    }
    return false
  }
}

// The same book is used by the main conversation and each native companion.
// Only drafts and unsent envelopes go to the existing desktop store.
const draftFailed = '草稿或待发送消息未保存'
export class Rooms {
  all = new Map<string, Room>()
  main: Room
  restored = false
  readonly storage: DraftQueue
  saved: Promise<void> = Promise.resolve()
  constructor(
    private draft: SavedDraft,
    public redraw: () => void,
  ) {
    this.main = this.get('')
    this.storage = new DraftQueue(draft.key, () => {
      if (this.main.notice === draftFailed) {
        this.main.notice = ''
        this.redraw()
      }
    })
  }
  get(key: string) {
    let room = this.all.get(key)
    if (!room) {
      room = new Room(key, () => this.persist())
      this.all.set(key, room)
    }
    return room
  }
  persist(typing = false) {
    this.redraw()
    if (!this.restored) return
    const task = this.storage.save(this.all, typing)
    if (this.saved === task) return
    this.saved = task
    task.catch(() => {
      this.main.notice = draftFailed
      this.redraw()
    })
  }
  async load() {
    const rows = await this.storage.load()
    if (this.restored) return
    for (const { key, text, draftGoal, pastes, quote, source, refs, files, rows: items } of rows) {
      const r = this.get(key)
      r.text = text
      if (!key && typeof draftGoal === 'string') r.draftGoal = draftGoal
      r.pastes = pastes || []
      r.refs = refs || []
      r.quote = quote
      r.source = source
      r.files = files
      r.delivery.restore(items)
    }
    if (this.draft.dirty) this.main.text = this.draft.text
    this.restored = true
    this.redraw()
  }
  private changed(room: Room, typing = false) {
    if (room === this.main) {
      this.draft.text = room.text
      this.draft.dirty = true
    }
    this.persist(typing)
  }
  quote(room: Room, text = '', source = '') {
    room.edits.checkpoint(room)
    room.quote = text
    room.source = source
    this.persist()
  }
  edit(room: Room, text: string, kind = '', selection?: Selection) {
    const edits = room.edits
    edits.checkpoint(room, kind, selection?.[0])
    room.pastes = adjust(room, text, selection?.[0])
    room.text = text
    room.refs = retainedRefs(room.refs, text)
    if (room.startupError) {
      room.startupError = false
      room.notice = ''
    }
    if (selection) edits.selection = selection
    else edits.selection = edits.restore = [text.length, text.length]
    this.changed(room, !!text)
  }
  replace(
    room: Room,
    value: { text: string; pastes: Paste[]; refs?: ContextRef[] },
    selection: Selection,
  ) {
    room.edits.checkpoint(room)
    room.text = value.text
    room.refs = value.refs ?? retainedRefs(room.refs, value.text)
    room.pastes = value.pastes
    room.edits.selection = room.edits.restore = selection
    this.changed(room)
  }
  undo(room: Room, redo: boolean) {
    const snapshot = room.edits.move(room, redo)
    if (!snapshot) return
    const { selection, ...content } = snapshot
    Object.assign(room, content)
    room.edits.selection = room.edits.restore = selection
    this.changed(room)
  }
  recoverUpload(room: Room, id: string, reason: string) {
    // Files failed before the message was dispatched. Return a lone unsent
    // message to its empty editor. Never replace a newer draft or a queue.
    if (room.text || room.pastes.length || room.files.length || room.refs.length || room.quote)
      return false
    const row = room.delivery.recallUpload(id, !!room.draftGoal)
    if (!row) return false
    room.preview = undefined
    room.notice = reason
    room.requested = true
    room.startupError = true
    room.files = row.files
    room.refs = row.refs || []
    room.quote = row.quote || ''
    room.source = row.source || ''
    room.text = row.text
    room.edits.clear()
    this.changed(room)
    return true
  }
  reference(room: Room, refs: ContextRef[]) {
    room.edits.checkpoint(room)
    room.refs = refs
    this.persist()
  }
  setDraftGoal(objective?: string) {
    this.main.draftGoal = objective?.trim() || undefined
    this.persist()
  }
  // Reserve the first letter synchronously. Later typing belongs to a separate
  // draft even if registration, model verification or upload takes seconds.
  beginLaunch(options: LaunchOptions, retry?: Letter) {
    const room = this.main
    if (room.launch) return
    if (retry && retry.state !== 'queued') room.delivery.resume(retry.id)
    const folded = !retry && room.pastes.length ? { text: room.text, pastes: room.pastes } : undefined
    const letter = retry || this.enqueue(room, undefined, true)
    if (!letter || letter.state !== 'queued') return
    room.delivery.rows = [letter, ...room.delivery.rows.filter((row) => row !== letter)]
    room.standby = undefined
    room.launch = { ...options, letter, folded }
    room.startupError = false
    room.notice = ''
    room.follow = true
    this.persist()
    return room.launch
  }
  // Registration may already have committed when Stop arrives. Keep its
  // single ID and settings, without retaining the cancelled letter or files.
  deferLaunch({ settings, controls, caps, menu }: LaunchOptions) {
    this.main.standby = { settings, controls, caps, menu }
  }
  cancelLaunch(reason = '', defer = false) {
    const room = this.main
    const launch = room.launch
    if (!launch || launch.dispatched) return
    if (defer) this.deferLaunch(launch)
    room.launch = undefined
    if (!room.loaded) {
      room.previousControls ??= launch.controls
      room.settings ??= launch.settings
      room.caps = launch.caps
    }
    const row = launch.letter
    if (room.delivery.pending === row) room.delivery.pending = undefined
    room.preview = undefined
    room.stopping = false
    room.notice = reason
    room.startupError = !!reason
    if (reason) room.requested = true
    room.delivery.pause()
    if (row.origin) {
      room.delivery.remove(row.id)
      return
    }
    if (!room.text && !room.pastes.length && !room.files.length && !room.refs.length && !room.quote) {
      room.delivery.rows = room.delivery.rows.filter((m) => m !== row)
      room.text = launch.folded?.text ?? row.text
      room.pastes = launch.folded?.pastes ?? []
      room.files = row.files
      room.refs = row.refs || []
      room.quote = row.quote || ''
      room.source = row.source || ''
      room.edits.separate()
    } else {
      row.state = 'paused'
      row.problem = reason || '已停止启动'
    }
    this.changed(room)
  }
  enqueue(room: Room, turn?: string, first = false) {
    const { files, quote, source, refs } = room
    const letter = room.delivery.add(
      expand(room),
      files,
      turn,
      quote,
      source,
      refs.length ? refs : undefined,
    )
    if (!letter) return
    if (first) {
      room.edits.checkpoint(room)
      room.edits.selection = [0, 0]
    } else room.edits.clear()
    room.refs = []
    room.quote = room.source = ''
    room.files = []
    room.text = ''
    room.pastes = []
    this.changed(room)
    return letter
  }
  attach(room: Room, files: PendingFile[]) {
    room.edits.checkpoint(room)
    room.files = files
    this.persist()
  }
  bind(room: Room, key: string) {
    this.all.delete(room.key)
    room.key = key
    this.all.set(key, room)
    this.persist()
  }
  forget(room: Room) {
    if (room === this.main) return
    this.all.delete(room.key)
    this.persist()
  }
}
