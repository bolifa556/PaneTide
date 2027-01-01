import { open } from '@tauri-apps/plugin-dialog'
import { homeDir, join } from '@tauri-apps/api/path'
import type { Bootstrap, Connection, LoginParams } from './types'
import { slotOf, raw, onServer } from './routes'
export const loginApi = (slot = '') => {
  const invoke = onServer(slot)
  return {
    bootstrap: (quiet = false, formOnly = false) => invoke<Bootstrap>('bootstrap', { quiet, formOnly }),
    login: (request: LoginParams) => invoke<Connection>('login', { request }),
    chooseKey: async () => {
      const defaultPath = await homeDir()
        .then((home) => join(home, '.ssh'))
        .catch(() => undefined)
      return open({ multiple: false, directory: false, title: '选择 SSH 私钥', defaultPath })
    },
    logout: () => invoke<void>('logout'),
  }
}
export const api = loginApi()
import type { Account, Chat, Project } from './types'
export type Change =
  | import('./sharedChoices').Preferences
  | { type: 'removeProject'; id: string; native?: boolean }
  | { type: 'project'; project: Project }
  | { type: 'chat'; chat: Chat }
  | { type: 'workspace'; path: string }
  | { type: 'move'; id: string; project: string | null }
  | { type: 'newChat'; chat: Chat }
  | { type: 'split'; chat: Chat; source: string }
  | { type: 'instructions'; text: string }
  | { type: 'renameDevice'; id: string; name: string }
  | { type: 'forget'; id: string }
  | { type: 'refresh' }

export function changeSlot(c: Change) {
  if ('chat' in c) return slotOf(c.chat.id)
  if (c.type === 'project') return slotOf(c.project.id)
  if (c.type === 'move' || c.type === 'removeProject') return slotOf(c.id)
  return ''
}
export function wire(c: Change) {
  const slot = changeSlot(c)
  const strip = (id: string) => {
    if (slotOf(id) !== slot) throw Error('只能在同一台服务器内移动对话')
    return raw(id)
  }
  if ('chat' in c)
    return {
      ...c,
      ...(c.type === 'split' ? { source: strip(c.source) } : {}),
      chat: { ...c.chat, id: strip(c.chat.id), projectId: c.chat.projectId && strip(c.chat.projectId) },
    }
  if (c.type === 'project') return { ...c, project: { ...c.project, id: strip(c.project.id) } }
  if (c.type === 'move') return { ...c, id: strip(c.id), project: c.project && strip(c.project) }
  if (c.type === 'removeProject') return { ...c, id: strip(c.id) }
  return c
}
export const update = (change: Change, slot = changeSlot(change)) =>
  onServer(slot)<Account>('update_profile', { change: wire(change) })
export const syncThreads = (revision: string, slot = '', manual = false, knownVersion?: number) =>
  onServer(slot)<{
    profile: Account | null
    connection?: Connection
    catalog?: import('./catalog').Catalog | null
  }>('sync_threads', {
    revision,
    manual,
    knownVersion,
  })
export const stop = (chatId: string) =>
  onServer(slotOf(chatId))<void>('stop_terminal', { chatId: raw(chatId) })
export const checkRemoval = (row: import('./types').Chat, native: boolean) =>
  onServer(slotOf(row.id))<void>('check_removal', {
    chatId: raw(row.id),
    native,
    transfer: row.transfer ?? null,
  })
export const deleteChat = (
  chatId: string,
  native: boolean,
  transfer?: import('./types').Chat['transfer'],
) =>
  onServer(slotOf(chatId))<Account>('delete_chat', {
    chatId: raw(chatId),
    native,
    ...(transfer ? { transfer } : {}),
  })
