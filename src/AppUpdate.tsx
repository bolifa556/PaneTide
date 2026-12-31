import { InlineError } from './Feedback'
import { useEffect, useSyncExternalStore } from 'react'
import { Dialog } from 'radix-ui'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { ArrowRight, ArrowUpRight, Check, Download, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { version } from '../package.json'
import icon from '../src-tauri/icons/icon.png'
import { flushDrafts } from './drafts'
import type { Model } from './useWorkspace'
import './appUpdate.css'

type Offer = { version: string; size: number; body: string; published: string; link: string }
type Phase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'offer'
  | 'downloading'
  | 'verifying'
  | 'cancelling'
  | 'ready'
  | 'installing'
  | 'failed'
type Status = {
  phase: Phase
  offer?: Offer
  error?: string
  open?: boolean
  received?: number
  confirm?: boolean
  displayReady?: boolean
}
let state: Status = { phase: 'idle' }
const subscribers = new Set<() => void>()
const subscribe = (fn: () => void) => {
  subscribers.add(fn)
  return () => {
    subscribers.delete(fn)
  }
}
const snapshot = () => state
const notify = (next: Status) => {
  state = next
  for (const cb of subscribers) cb()
}
const change = (patch: Partial<Status>) => notify({ ...state, ...patch })
const wait = (phase: Phase) =>
  ['checking', 'downloading', 'verifying', 'cancelling', 'installing'].includes(phase)
const format = (bytes: number) =>
  bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.ceil(bytes / 1024) + ' KB'
const message = (e: unknown) => String(e).replace(/^Error: /, '')
const currentJobs = () => Number((window as Window & { panetideJobs?: number }).panetideJobs || 0)
async function check() {
  if (state.offer || wait(state.phase)) {
    if (state.offer) change({ open: true })
    return
  }
  notify({ phase: 'checking' })
  try {
    const offer = await invoke<Offer | null>('update_check')
    const displayReady =
      !offer &&
      document.documentElement.dataset.platform === 'windows' &&
      (await invoke<boolean>('check_component'))
    notify(offer ? { phase: 'offer', open: true, offer } : { phase: 'current', displayReady })
  } catch (e) {
    notify({ phase: 'failed', error: message(e) })
  }
}
async function restart(confirmed = false) {
  if (state.phase !== 'ready') return
  if (!confirmed && currentJobs()) {
    change({ open: true, confirm: true })
    return
  }
  change({ phase: 'installing', open: true, error: undefined, confirm: false })
  try {
    await flushDrafts()
    if (!confirmed && currentJobs()) {
      change({ phase: 'ready', confirm: true })
      return
    }
  } catch {
    change({ phase: 'ready', error: '草稿尚未保存，请重试。' })
    return
  }
  try {
    await invoke('update_restart', { confirmed })
  } catch (e) {
    if (message(e).includes('任务尚未完成')) change({ phase: 'ready', confirm: true })
    else change({ phase: 'failed', error: message(e) })
  }
}
async function download() {
  if (!state.offer || wait(state.phase)) return
  const offer = state.offer
  change({ phase: 'downloading', received: 0, error: undefined, confirm: false })
  let unlisten: (() => void) | undefined
  try {
    unlisten = await listen<{ received: number; total: number; verifying: boolean }>(
      'panetide-update-progress',
      ({ payload: p }) => {
        if (state.phase !== 'downloading' || p.total !== offer.size) return
        change({
          received: Math.max(state.received || 0, Math.min(p.total, p.received)),
          phase: p.verifying ? 'verifying' : 'downloading',
        })
      },
    )
    if (snapshot().phase !== 'downloading') {
      change({ phase: 'offer' })
      return
    }
    await invoke('update_download')
    if (snapshot().phase === 'cancelling') {
      await invoke('update_cancel')
      change({ phase: 'offer', received: 0 })
      return
    }
    change({ phase: 'ready', received: offer.size })
    if (state.open && !document.hidden) await restart()
  } catch (e) {
    if (message(e).includes('已取消下载')) change({ phase: 'offer', received: 0 })
    else change({ phase: 'failed', error: message(e) })
  } finally {
    unlisten?.()
  }
}
function cancel() {
  if (!['downloading', 'verifying'].includes(state.phase)) return
  change({ phase: 'cancelling' })
  void invoke('update_cancel').catch((e) => change({ error: message(e) }))
}
const labels: Record<Phase, string> = {
  idle: '检查更新',
  checking: '正在检查',
  current: '已是最新版',
  offer: '查看更新',
  downloading: '正在下载',
  verifying: '正在验证',
  cancelling: '正在取消',
  ready: '重启并更新',
  installing: '正在重启',
  failed: '重试',
}
const percent = (s: Status) => Math.floor((100 * (s.received || 0)) / (s.offer?.size || 1)) + '%'
export function useUpdateLock() {
  return useSyncExternalStore(subscribe, () => wait(state.phase) || state.phase === 'ready')
}
export function UpdateLine({ disabled }: { disabled: boolean }) {
  const s = useSyncExternalStore(subscribe, snapshot)
  const { phase } = s
  const note =
    phase === 'current' && s.displayReady
      ? '显示组件已更新，下次启动生效'
      : phase === 'failed'
        ? s.error
        : phase === 'offer'
          ? '可更新至 ' + s.offer!.version
          : phase === 'downloading'
            ? format(s.received || 0) + ' / ' + format(s.offer!.size)
            : ''
  return (
    <div className="setting-line app-version">
      <div>
        <img src={icon} alt="" />
        <div>
          <b>PaneTide</b>
          <small>版本 {version}</small>
        </div>
      </div>
      <div className="val">
        <button
          type="button"
          className="secondary"
          disabled={disabled || phase === 'checking' || phase === 'installing'}
          data-current={phase === 'current' || undefined}
          onClick={check}
          aria-label={phase === 'current' ? '已是最新版，再次检查更新' : undefined}
          title={phase === 'current' ? '再次检查更新' : undefined}
        >
          {wait(phase) ? (
            <LoaderCircle size={14} className="spin" />
          ) : phase === 'current' ? (
            <Check size={15} />
          ) : phase === 'failed' ? (
            <RefreshCw size={14} />
          ) : null}
          <span role="status">{labels[phase]}</span>
          {phase === 'downloading' ? ' ' + percent(s) : ''}
        </button>
      </div>
      {phase === 'failed' && !s.open ? (
        <InlineError className="app-version-note" message={note} />
      ) : (
        note &&
        phase !== 'failed' && (
          <small role="status" className="app-version-note">
            {note}
          </small>
        )
      )}
    </div>
  )
}
function notes(markdown: string) {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(?:#|<|[-*]{3,}$|!\[)/.test(l))
    .map((l) =>
      l
        .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_\x60]/g, '')
        .slice(0, 200),
    )
    .slice(0, 5)
}
export function AppUpdate({ model }: { model: Model }) {
  const s = useSyncExternalStore(subscribe, snapshot)
  const { offer, phase } = s
  useEffect(() => {
    const begin = () => {
      void check()
    }
    window.addEventListener('panetide:check-update', begin)
    return () => window.removeEventListener('panetide:check-update', begin)
  }, [])
  if (!offer || !s.open) return null
  const busy = wait(phase),
    installing = phase === 'installing',
    ready = phase === 'ready'
  const close = () => {
    if (installing) return
    if (phase === 'offer' || phase === 'failed') notify({ phase: 'idle' })
    else change({ open: false, confirm: false })
  }
  const jobs = currentJobs()
  const title = ready
    ? '更新已准备就绪'
    : busy
      ? labels[phase] + (installing ? ' PaneTide' : '更新')
      : phase === 'failed'
        ? '更新未完成'
        : '发现新版本'
  const rows = notes(offer.body)
  const date = new Date(offer.published)
  const published = isNaN(date.valueOf())
    ? ''
    : date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim app-update-shade" />
        <Dialog.Content
          className="dialog app-update"
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            ;(e.target as HTMLElement).focus({ preventScroll: true })
          }}
        >
          {!installing && (
            <button
              className="icon app-update-close"
              title={busy ? '转到后台' : '关闭'}
              aria-label={busy ? '转到后台' : '关闭更新'}
              onClick={close}
            >
              <X size={15} />
            </button>
          )}
          <img src={icon} alt="" />
          <Dialog.Title>{title}</Dialog.Title>
          <div className="app-transition">
            <span>{version}</span>
            <ArrowRight size={14} />
            <b>{offer.version}</b>
          </div>
          {busy ? (
            <div className="app-progress" role="status">
              <progress max={offer.size} value={s.received || 0} aria-label="更新下载进度" />
              <span>
                {phase === 'downloading'
                  ? format(s.received || 0) + ' / ' + format(offer.size)
                  : installing
                    ? '正在保存并重启…'
                    : phase === 'verifying'
                      ? '正在校验安装包和签名…'
                      : '正在取消下载…'}
              </span>
              <b>{percent(s)}</b>
            </div>
          ) : ready ? (
            <p className="app-jobs">
              {s.confirm || jobs
                ? (jobs ? '还有 ' + jobs + ' 个对话正在工作或等待确认。' : '仍有任务正在运行。') +
                  '立即重启将中断任务。'
                : '重启后保留草稿和设置。'}
            </p>
          ) : (
            <div className="app-release">
              <div>
                <b>本次更新</b>
                <small>{[published, format(offer.size)].filter(Boolean).join(' · ')}</small>
              </div>
              {rows.length > 0 && (
                <ul>
                  {rows.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              )}
              <button
                onClick={() =>
                  void invoke('open_web_link', { url: offer.link }).catch(() =>
                    model.setToast('无法打开更新说明'),
                  )
                }
              >
                查看完整更新说明
                <ArrowUpRight size={13} />
              </button>
            </div>
          )}
          {s.error && <InlineError className="app-update-error" message={s.error} />}
          {!installing && (
            <div className="connection-actions">
              {busy ? (
                <>
                  <button className="secondary" disabled={phase === 'cancelling'} onClick={cancel}>
                    取消下载
                  </button>
                  <button className="primary" onClick={close}>
                    后台下载
                  </button>
                </>
              ) : (
                <>
                  <button className="secondary" onClick={close}>
                    {ready ? '稍后重启' : '稍后再说'}
                  </button>
                  <button
                    className="primary"
                    onClick={() => void (ready ? restart(!!(s.confirm || jobs)) : download())}
                  >
                    {ready ? (
                      <>
                        <RefreshCw size={14} />
                        立即重启
                      </>
                    ) : phase === 'failed' ? (
                      <>
                        <RefreshCw size={14} />
                        重新下载
                      </>
                    ) : (
                      <>
                        <Download size={14} />
                        下载并更新
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
