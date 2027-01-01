import { useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import type { Chat } from '../types'
import { raw } from '../routes'
import type { Letter } from './delivery'
import { queryLibrary, saveHistory } from './library'
import { retainedRefs } from './mentions'
import type { Packet, Room } from './room'

type Note = { id: string; target: string; source: string; text: string }
export type Consultation = Note & { title: string; destination: string }

// Only explicitly selected references travel with the draft. No prose parsing.
export function selectedChats(m: Pick<Letter, 'text' | 'refs' | 'origin'>) {
  if (m.origin) return []
  return retainedRefs(m.refs ?? [], m.text)
    .filter((r) => r.kind === 'chat')
    .map((r) => r.name)
}

function report(note: Note, status: string, query = '') {
  return saveHistory(note.target, { op: 'reportMessage', requestId: note.id, status, query }).catch(
    () => undefined,
  )
}

// The event carries an opaque receipt, never the message itself. Only one
// workspace may claim it. Off-board chats use the existing retention path.
export function useConsultations(
  chats: Chat[],
  retain: (id: string) => void,
  online: (h: Chat) => boolean,
) {
  const current = useRef({ chats, retain, online })
  current.current = { chats, retain, online }
  const [inbox, set] = useState<Consultation[]>([])
  const timers = useRef(new Map<string, number>()).current
  const consume = (id: string) => {
    clearTimeout(timers.get(id))
    timers.delete(id)
    set((rows) => rows.filter((row) => row.id !== id))
  }
  useEffect(() => {
    let active = true
    const subscription = listen<string>('panetide-dialogue', ({ payload }) => {
      if (!active) return
      void queryLibrary<Note | null>({ op: 'claimMessage', requestId: payload })
        .then((note) => {
          if (!note) return
          const { chats, retain, online } = current.current
          const sources = chats.filter((h) => raw(h.runtimeId ?? h.id) === note.source && !h.archived)
          const targets = chats.filter((h) => raw(h.id) === note.target && h.structured && !h.archived)
          const target = targets[0]
          if (
            !active ||
            sources.length !== 1 ||
            targets.length !== 1 ||
            target.id === sources[0].id ||
            !online(target)
          ) {
            void report(note, 'unavailable')
            return
          }
          retain(target.id)
          set((rows) => [
            ...rows,
            { ...note, source: raw(sources[0].id), title: sources[0].name, destination: target.id },
          ])
          timers.set(
            note.id,
            window.setTimeout(() => {
              consume(note.id)
              void report(note, 'unavailable')
            }, 90000),
          )
        })
        .catch(() => {})
    })
    return () => {
      active = false
      void subscription.then((stop) => stop())
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])
  return { inbox, consume }
}

export class Exchanges {
  private pending = new Map<string, { note: Consultation; turn?: string; status: string }>()
  private references = new Map<string, { chat: string; peer: string; room: Room; turn?: string }>()
  constructor(private room: Room) {}
  add(note: Consultation) {
    const r = this.room
    if (this.pending.has(note.id)) return
    if (
      r.stopping ||
      r.locked ||
      r.editing ||
      r.modelWait ||
      r.transport ||
      r.draftGoal ||
      r.resuming ||
      r.launch ||
      r.delivery.rows.some((m) => m.state !== 'queued' && m.state !== 'sending')
    ) {
      void report(note, 'unavailable')
      return
    }
    const steer = r.busy && r.caps.steer && !r.waiting ? r.turn : undefined
    const letter = r.delivery.add(note.text, [], steer, undefined, undefined, undefined, {
      id: note.id,
      title: note.title,
      source: note.source,
    })
    if (!letter) {
      void report(note, 'failed')
      return
    }
    this.pending.set(letter.id, { note, status: 'queued' })
    return letter
  }
  reference(requestId: string, chat: string, peer: string, room: Room) {
    this.references.set(requestId, { chat, peer, room })
  }
  settle(id: string, status: string) {
    const ref = this.references.get(id)
    if (ref) {
      if (status !== 'accepted') this.references.delete(id)
      void saveHistory(ref.chat, { op: 'finishReference', requestId: id, status, peer: ref.peer }).catch(
        () => {},
      )
    }
  }
  cancel(room: Room, turn?: string) {
    for (const [requestId, ref] of this.references) {
      if (ref.room === room && (!ref.turn || ref.turn === turn))
        void saveHistory(ref.chat, { op: 'cancelWait', requestId, peer: ref.peer }).catch(() => {})
    }
  }
  observe(room: Room, p: Packet) {
    if (!this.references.size && !this.pending.size) return
    if (p.requestId) {
      const ref = this.references.get(p.requestId)
      if (ref && ref.room === room) {
        if (p.turnId) ref.turn = p.turnId
        if (p.type === 'accepted' || p.type === 'notice') this.settle(p.requestId, p.type)
      }
    }
    if (p.type === 'done')
      for (const [id, ref] of this.references) {
        if (ref.room === room && (!ref.turn || ref.turn === p.turnId)) this.settle(id, 'release')
      }
    if (room !== this.room || !this.pending.size) return
    const r = this.room
    for (const [id, item] of this.pending) {
      if (p.requestId === id && p.type === 'notice') {
        this.pending.delete(id)
        void report(item.note, p.uncertain ? 'uncertain' : 'failed')
        continue
      }
      if (
        p.requestId === id &&
        p.turnId &&
        !item.turn &&
        ['working', 'item', 'accepted'].includes(p.type)
      ) {
        item.turn = p.turnId
        item.status = 'working'
        void report(item.note, 'working')
      }
      if (!item.turn || (p.turnId && item.turn !== p.turnId)) continue
      if (p.type === 'approval' || p.type === 'resolved') {
        if (!p.turnId && item.turn !== r.turn) continue
        const status =
          p.type === 'approval'
            ? p.questions?.length
              ? 'question'
              : 'approval'
            : r.waiting
              ? item.status
              : 'working'
        if (status !== item.status) {
          item.status = status
          void report(item.note, status)
        }
        continue
      }
      if (p.type !== 'done' || p.turnId !== item.turn) continue
      const entries = r.transcript.blocks.find((b) => b.id === item.turn)?.items ?? []
      const questions = entries.filter((e) => e.kind === 'userMessage')
      // A steer may share a turn with private user input. Report progress only.
      const isolated = questions.length === 1 && questions[0].origin?.id === id
      const reply = isolated
        ? entries
            .filter(
              (e) =>
                e.kind === 'agentMessage' &&
                e.phase !== 'commentary' &&
                !e.delegated &&
                !e.prompts?.length &&
                e.text?.trim(),
            )
            .map((e) => e.text)
            .join('\n\n')
        : ''
      this.pending.delete(id)
      void report(
        item.note,
        p.status !== 'completed'
          ? p.status === 'interrupted'
            ? 'interrupted'
            : 'failed'
          : !questions.some((q) => q.origin?.id === id)
            ? 'uncertain'
            : !isolated
              ? 'mixed'
              : reply
                ? 'completed'
                : 'no_reply',
        reply,
      )
    }
  }
  reconcile() {
    if (!this.pending.size) return
    for (const [id, item] of this.pending) {
      if (item.turn) continue
      const row = this.room.delivery.rows.find((m) => m.id === id)
      if (row && ['sending', 'queued'].includes(row.state)) continue
      this.pending.delete(id)
      if (row && row.state !== 'uncertain') this.room.delivery.remove(id)
      void report(item.note, row?.state === 'uncertain' ? 'uncertain' : 'interrupted')
    }
  }
  close() {
    for (const id of this.references.keys()) this.settle(id, 'closed')
    for (const [id, { note }] of this.pending) {
      const row = this.room.delivery.rows.find((m) => m.id === id)
      if (row?.state === 'queued') this.room.delivery.remove(id)
      void report(note, row?.state === 'queued' ? 'interrupted' : 'uncertain')
    }
    this.pending.clear()
  }
}
