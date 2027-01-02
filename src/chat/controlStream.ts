import { toolKind } from './toolActivity'
import { listen } from '@tauri-apps/api/event'
import { raw } from '../routes'
import { actions, observeOperations, type Operation } from '../bridge'
import type { Room, Rooms, Packet } from './room'
import type { Entry } from './turnLog'

type Activity = Operation & {
  outcome?: string
  input?: string
  app: string
  device: string
  target: string
  ticket?: string
  channel?: string
  state: 'running' | 'finished' | 'failed' | 'stopped' | 'handoff'
  remote?: boolean
}
export type ActivityGroup = {
  id: string
  turn?: string
  actions: Activity[]
  attached: string[]
  app: string
  device: string
  settled?: boolean
  thumb?: string
}
const cards = new WeakSet<ActivityGroup>()
export function isActivity(item: Entry) {
  return item.kind === 'activity' && !!item.control && cards.has(item.control)
}
export const activityTitle = (e: Activity) => e.title || actions[e.tool] || '使用应用'
export const activityKind = (e: Activity) => e.tool.split('_')[0]
const appName = (e: Activity) =>
  e.app === 'edge'
    ? 'Edge'
    : e.app === 'chrome'
      ? 'Chrome'
      : e.app?.split('.').at(-1) ||
        ({ browser: '浏览器', desktop: '电脑控制' } as Record<string, string>)[activityKind(e)] ||
        '应用'

type Sink = { chat: string; route?: string; station: boolean; receive: (a: Activity) => void }
const clients = new Map<string, Sink>()
const terminals = new Map<string, Activity>()
function receive(event: Activity) {
  const match = event.channel ? clients.get(event.channel) : undefined
  if (event.channel) {
    if (match && match.chat === event.chatId) match.receive(event)
    return
  }
  const options = [...clients.values()].filter(
    (c) => c.chat === event.chatId && (!event.route || event.route === c.route || c.station),
  )
  if (options.length === 1) options[0].receive(event)
}
let events: Promise<() => void>[] = []
function observe() {
  if (events.length) return
  events = [
    listen<Activity>('panetide-tool', ({ payload }) => receive(payload)),
    listen<Activity>('panetide-control', ({ payload }) => receive(payload)),
    Promise.resolve(
      observeOperations({
        started: (payload) => {
          if (!['terminal_connect', 'server_ssh', 'file_transfer', 'file_read'].includes(payload.tool))
            return
          const item: Activity = { ...payload, app: '', state: 'running', device: '', target: '' }
          terminals.set(item.id, item)
          receive(item)
        },
        ended: ({ id, status }) => {
          const item = terminals.get(id)
          if (!item) return
          terminals.delete(id)
          receive({
            ...item,
            state: status === 'stopped' ? 'stopped' : status === 'success' ? 'finished' : 'failed',
          })
        },
      }),
    ),
  ]
}
function commandFor(r: Room, event: Activity) {
  const list = r.transcript.blocks.at(-1)?.items
  if (!list) return
  const [provider, op] = event.tool.split('_')
  const match = new RegExp('\\b' + provider + '\\s+' + op + '\\b')
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i]
    if (e.kind === 'userMessage') break
    if (
      e.status === 'inProgress' &&
      ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(e.kind) &&
      match.test(e.text)
    )
      return e
  }
}
function render(r: Room, group: ActivityGroup) {
  const item = group.actions.at(-1)!
  const record: Entry = {
    kind: 'activity',
    id: group.id,
    turnId: group.turn,
    status: group.settled ? 'completed' : 'inProgress',
    text: activityTitle(item),
    output: group.actions
      .map((e) => (e.input ? activityTitle(e) + '\n' + e.input : activityTitle(e)))
      .join('\n'),
    control: group,
  }
  r.transcript.apply(record)
}
export function settleControl(r: Room) {
  const group = r.control
  if (!group) return
  r.handoff = false
  group.settled = true
  for (const a of group.actions) delete a.ticket
  render(r, group)
  r.control = undefined
}
// Finish a card when the agent has moved to other work, even if the
// overall turn continues for several more minutes. A delayed tool receipt
// or historical replay must never reactivate or collapse the current card.
export function advanceControl(r: Room, p: Packet) {
  const current = r.control
  if (!current || (p.turnId && r.turn && p.turnId !== r.turn)) return
  if (p.type === 'done') return settleControl(r)
  if (!(p.type === 'item' || p.type === 'delta') || !r.busy || p.turnId !== current.turn) return
  if (current.attached.includes(p.id) || current.actions.some((a) => a.state === 'running')) return
  if ((p.kind === 'agentMessage' && p.phase !== 'commentary' && p.text) || p.kind === 'turnEnd') {
    settleControl(r)
  } else if (
    p.status === 'inProgress' &&
    ['commandExecution', 'fileChange', 'dynamicToolCall', 'mcpToolCall', 'webSearch'].includes(p.kind) &&
    !/\bpt\s+.*\b(?:browser|desktop)\s+/.test(p.text || '')
  ) {
    settleControl(r)
  }
}
// Subscription belongs to the live SSH/agent channel. Focus is never a
// routing hint: ambiguous concurrent calls just retain normal tool rows.
export function watchControls(
  channel: string,
  id: string,
  route: string | undefined,
  station: boolean,
  rooms: Rooms,
) {
  const lookups = new Map<string, { room: Room; entry: Entry; done?: boolean }>()
  function reconcile(r: Room, p: Packet) {
    if (!lookups.size) return
    if (p.type === 'done' || p.type === 'working') {
      for (const [id, call] of lookups)
        if (
          call.room === r &&
          (p.type === 'done' ? call.entry.turnId === p.turnId : call.entry.turnId !== p.turnId)
        )
          lookups.delete(id)
      return
    }
    if (p.type !== 'item' || !p.turnId || p.turnId !== r.turn) return
    const kind = toolKind(p)
    if (!kind) return
    const matches = [...lookups.entries()].filter(
      ([id, v]) =>
        v.room === r &&
        v.entry.id === 'lookup:' + id &&
        v.entry.turnId === p.turnId &&
        toolKind(v.entry) === kind,
    )
    if (matches.length !== 1) return
    const [id, call] = matches[0]
    if (!r.transcript.replacePlaceholder(call.entry.id, p.id, p.turnId)) return
    call.entry = p
    if (call.done) lookups.delete(id)
  }
  const inflight = new Map<string, { room: Room; group: ActivityGroup }>()
  clients.set(channel, {
    chat: raw(id),
    route,
    station,
    receive: (e) => {
      const active = Array.from(rooms.all.values()).filter((r) => r.busy)
      const terminal = e.tool === 'terminal_connect' || e.tool === 'server_ssh'
      if (
        terminal ||
        ['chat', 'chat_send', 'chat_wait', 'file_read', 'file_transfer'].includes(e.tool)
      ) {
        if (e.state === 'running') {
          // Most adapters already expose the invocation as a tool item.
          // Add a replacement only for providers with no shell event at all.
          if (active.length !== 1 || lookups.has(e.id)) return
          const room = active[0]
          const pending =
            room.transcript.blocks
              .at(-1)
              ?.items.filter(
                (t) =>
                  t.status === 'inProgress' &&
                  ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(t.kind),
              ) || []
          // The agent's own item owns the command and output. A bridge receipt
          // can arrive independently and must never wrap it in a second card.
          const kind = toolKind({ kind: 'dynamicToolCall', text: '', id: e.id, action: e.tool })
          const existing = pending.filter((t) => toolKind(t) === kind)
          if (existing.length) {
            if (existing.length === 1) lookups.set(e.id, { room, entry: existing[0] })
            return
          }
          if (
            pending.length === 1 &&
            !toolKind(pending[0]) &&
            /^(?:shell|bash|执行命令|运行命令)$/i.test(pending[0].text)
          ) {
            const entry = {
              ...pending[0],
              action: e.tool,
              ...(terminal && e.title && !e.interactive ? { text: e.args?.command || e.title } : {}),
            }
            lookups.set(e.id, { room, entry })
            room.transcript.apply(entry)
          } else {
            const entry = {
              id: 'lookup:' + e.id,
              turnId: room.turn,
              kind: terminal ? 'commandExecution' : 'dynamicToolCall',
              action: e.tool,
              text: terminal
                ? e.args?.command || e.title || ''
                : e.tool.startsWith('file_')
                  ? e.title || ''
                  : e.tool === 'chat_wait'
                    ? '等待对话回复'
                    : e.tool === 'chat_send'
                      ? '发送消息'
                      : '查阅对话',
              status: 'inProgress',
            }
            lookups.set(e.id, { room, entry })
            room.transcript.apply(entry)
          }
        } else {
          const call = lookups.get(e.id)
          if (!call || !rooms.all.has(call.room.key) || call.room.turn !== call.entry.turnId) return
          const current = call.room.transcript.item(call.entry.id)
          if (!current || current.turnId !== call.entry.turnId) return
          const synthetic = call.entry.id === 'lookup:' + e.id
          if (!synthetic) lookups.delete(e.id)
          else call.done = true
          if (!synthetic && !e.outcome) return
          call.room.transcript.apply({
            ...current,
            action: e.tool,
            chatOutcome: e.outcome,
            status: synthetic
              ? e.state === 'finished'
                ? 'completed'
                : e.state === 'stopped'
                  ? 'interrupted'
                  : 'failed'
              : current.status,
          })
        }
        rooms.redraw()
        return
      }
      if (!/^(browser|desktop)_[a-z_]+$/.test(e.tool)) return
      const prior = inflight.get(e.id)
      if (e.state !== 'running') inflight.delete(e.id)
      if (prior && prior.room.control !== prior.group) {
        // A completion of an old app must not move focus back, request a
        // frame, or replace the active card with an already finished one.
        const { room, group } = prior
        if (!room.busy || room.turn !== group.turn || !rooms.all.has(room.key)) return
        const pos = group.actions.findIndex((a) => a.id === e.id)
        if (pos >= 0 && e.state !== 'running') {
          delete e.ticket
          e.input = group.actions[pos].input
          group.actions[pos] = e
          render(room, group)
          rooms.redraw()
        }
        return
      }
      const related = prior ? [prior.room] : active.filter((r) => commandFor(r, e))
      const r = related.length === 1 ? related[0] : active.length === 1 ? active[0] : undefined
      if (!r || !r.busy || !rooms.all.has(r.key)) return
      const tool = commandFor(r, e)
      let group = r.control
      if (
        group &&
        (group.turn !== r.turn ||
          group.device !== e.device ||
          (!prior && group.app !== appName(e)) ||
          activityKind(group.actions[0]) !== activityKind(e))
      ) {
        settleControl(r)
        group = undefined
      }
      if (!group) {
        group = {
          id: 'action-' + e.id,
          turn: r.turn,
          actions: [],
          attached: [],
          device: e.device,
          app: appName(e),
        }
        cards.add(group)
        r.control = group
      }
      if (e.state === 'running') inflight.set(e.id, { room: r, group })
      if (prior && e.app) group.app = appName(e)
      const last = group.actions.at(-1)
      if (e.state !== 'running' && last && last.id !== e.id && last.state !== 'running')
        delete last.ticket
      if (tool && !group.attached.includes(tool.id)) group.attached.push(tool.id)
      const at = group.actions.findIndex((a) => a.id === e.id)
      // Link a native command once. Otherwise the action itself supplies
      // the arguments for both the expanded preview and journal replay.
      if (at >= 0) e.input = group.actions[at].input
      else if (e.args && !(tool?.kind === 'commandExecution' || tool?.toolInput))
        e.input = JSON.stringify(e.args, null, 2)
      if (at < 0) group.actions.push(e)
      else group.actions[at] = e
      r.handoff = group.actions.at(-1)?.state === 'handoff'
      if (at >= 0 && at !== group.actions.length - 1) delete e.ticket
      render(r, group)
      rooms.redraw()
    },
  })
  observe()
  return {
    reconcile,
    close() {
      clients.delete(channel)
      if (!clients.size) {
        events.forEach((p) => void p.then((f) => f()))
        events = []
        terminals.clear()
      }
    },
  }
}
