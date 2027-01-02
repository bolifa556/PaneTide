import { ChevronRight, LoaderCircle } from 'lucide-react'
import { FolderPicker } from './FolderPicker'
import { directorySession } from './directorySession'
import { displayPath, parentPath } from './devicePath'
import type { Model } from './useWorkspace'
import { InlineError } from './Feedback'
import { Explain } from './RuntimeChecks'
import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'
import { SettingLine } from './SettingLine'
import { onServer } from './routes'
import { readServer, type ServerProxy } from './serverInfo'

type Usage = {
  historyPath?: string
  history?: number
  historyError?: string
  bytes: number
  cache: number
  plugins?: number
  runtime?: number
  shared?: boolean
  path?: string
}
type Props = {
  model?: Model
  device?: string
  self?: boolean
  slot?: string
  proxy?: ServerProxy
  identity?: string
  online: boolean
  disconnected?: () => Promise<unknown>
}
const recent = new Map<string, { data: Usage; at: number }>()
function size(n: number) {
  if (n < 1024) return n + ' B'
  const unit = Math.min(3, Math.floor(Math.log(n) / Math.log(1024)))
  return +(n / 1024 ** unit).toFixed(1) + ' ' + ['B', 'KB', 'MB', 'GB'][unit]
}
function Location({
  label,
  path,
  disabled,
  change,
}: {
  label: string
  path?: string
  disabled?: boolean
  change?: () => void
}) {
  if (!path) return <>{label}</>
  const text = displayPath(path)
  const split = text.lastIndexOf(text.includes('\\') && !text.startsWith('/') ? '\\' : '/') + 1
  const value = (
    <span className="storage-path" data-hint={text}>
      <span>{text.slice(0, split)}</span>
      <span>{text.slice(split)}</span>
    </span>
  )
  return (
    <span className="storage-location">
      <span>{label}</span>
      {change ? (
        <button className="history-path" disabled={disabled} data-hint={text} onClick={change}>
          {value}
          <ChevronRight size={14} />
        </button>
      ) : (
        value
      )}
    </span>
  )
}
export function Storage(props: Props) {
  const key = JSON.stringify([
    props.device,
    props.slot,
    props.identity,
    props.proxy?.device,
    props.proxy?.program,
  ])
  return <UsageCard key={key} {...props} cacheKey={key} />
}
function UsageCard({
  model,
  device,
  self,
  slot,
  proxy,
  identity,
  online,
  cacheKey,
  disconnected,
}: Props & { cacheKey: string }) {
  const [picker, pick] = useState<ReturnType<typeof directorySession>>()
  const [moving, move] = useState(false)
  useEffect(() => () => picker?.close(), [picker])
  const remote = slot !== undefined
  const peer = !!proxy || (!remote && !self)
  const [data, set] = useState(recent.get(cacheKey)?.data)
  const [busy, work] = useState(false)
  const [error, fail] = useState('')
  const [confirm, ask] = useState(false)
  const ref = useRef<HTMLElement>(null)
  const pending = useRef(false)
  async function run(action: 'stat' | 'clean' | 'remove') {
    if (!online || pending.current || (proxy && action !== 'stat')) return
    pending.current = true
    work(true)
    fail('')
    try {
      const result = proxy
        ? await readServer<Usage>(proxy, 'serverUsage')
        : remote
          ? await onServer(slot)<Usage>('usage_remote', { identity, action })
          : await invoke<Usage>('usage_local', { device, clean: action === 'clean' })
      if (!result || !Number.isFinite(result.bytes)) throw Error('设备未返回用量')
      set(result)
      recent.set(cacheKey, { data: result, at: Date.now() })
      if (recent.size > 64) recent.delete(recent.keys().next().value!)
      if (action === 'remove') await disconnected?.()
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
      ask(false)
      pending.current = false
    }
  }
  useEffect(() => {
    if (!online || Date.now() - (recent.get(cacheKey)?.at ?? 0) < 60000) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        observer.disconnect()
        void run('stat')
      }
    })
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [online, cacheKey])
  const personal = data
    ? Math.max(0, data.bytes - data.cache - (data.plugins ?? 0) - (data.history ?? 0))
    : 0
  return (
    <section className="remote-group storage" ref={ref}>
      <h3>数据与存储</h3>
      <div className="remote-card">
        <SettingLine
          name={<Location label={!online && data ? '上次统计' : 'PaneTide 数据'} path={data?.path} />}
        >
          {data ? (
            size(data.bytes)
          ) : !online ? (
            '未连接'
          ) : error ? (
            <button className="remote-action" onClick={() => void run('stat')}>
              重试
            </button>
          ) : (
            '正在统计…'
          )}
        </SettingLine>
        {data && self && data.bytes > 0 && (
          <div className="storage-meter">
            <div aria-hidden="true">
              <i style={{ flex: personal }} />
              <i className="history-size" style={{ flex: data.history ?? 0 }} />
              <i className="plugin-size" style={{ flex: data.plugins ?? 0 }} />
              <i className="cache-size" style={{ flex: data.cache }} />
            </div>
            {personal > 0 && <small>个人数据 {size(personal)}</small>}
            {!!data.history && <small className="history-size">聊天记录 {size(data.history)}</small>}
            {!!data.plugins && <small className="plugin-size">插件 {size(data.plugins)}</small>}
            {data.cache > 0 && <small className="cache-size">缓存 {size(data.cache)}</small>}
          </div>
        )}
        {self && data?.historyError && <InlineError message={data.historyError} />}
        {self && model && device && data?.historyPath && (
          <SettingLine
            name={
              <Location
                label="聊天记录"
                path={data.historyPath}
                disabled={busy || moving}
                change={() => pick(directorySession(device, '@device', device))}
              />
            }
          >
            {moving ? (
              <>
                <LoaderCircle size={14} className="spin" />
                正在迁移…
              </>
            ) : (
              size(data.history ?? 0)
            )}
          </SettingLine>
        )}
        {model && picker && data?.historyPath && (
          <FolderPicker
            m={model}
            device={device}
            initial={parentPath(data.historyPath)}
            session={picker}
            purpose="history"
            close={() => {
              if (!moving) pick(undefined)
            }}
            choose={async (name) => {
              move(true)
              try {
                await invoke('library_query', { query: { op: 'move', name } })
                pick(undefined)
                recent.delete(cacheKey)
                await run('stat')
              } finally {
                move(false)
              }
            }}
          />
        )}
        {data && !peer && !data.shared && (
          <SettingLine
            name={
              <span className="check-name">
                清理缓存
                <Explain label="清理缓存">
                  <b>{remote ? '模型、版本与额度缓存' : '近期消息预览、Agent 检测与额度缓存'}</b>
                  <span>保留聊天、草稿、附件和项目。</span>
                </Explain>
              </span>
            }
          >
            <span>{size(data.cache)}</span>
            <button
              className="remote-action"
              disabled={!online || busy || moving || !data.cache || confirm}
              onClick={() => void run('clean')}
            >
              清理
            </button>
          </SettingLine>
        )}
        {remote && !peer && data && !data.shared && !!data.runtime && (
          <SettingLine
            name={
              confirm ? (
                '确认移除启动组件？'
              ) : (
                <span className="check-name">
                  移除启动组件
                  <Explain label="移除启动组件">
                    <b>仅当前 SSH 用户</b>
                    <span>
                      删除家目录下由 PaneTide
                      安装的启动脚本并断开连接。保留项目和聊天，下次连接时自动安装。
                    </span>
                  </Explain>
                </span>
              )
            }
            tip={confirm ? '仅移除当前家目录下的启动脚本并断开。保留项目、账号和聊天。' : undefined}
          >
            {confirm && (
              <button
                disabled={busy}
                className="remote-action"
                onClick={() => {
                  ask(false)
                }}
              >
                取消
              </button>
            )}
            <button
              className="remote-action danger"
              disabled={!online || busy}
              onClick={() => (confirm ? void run('remove') : ask(true))}
            >
              {confirm ? '确认移除' : '移除'}
            </button>
          </SettingLine>
        )}
      </div>
      {peer && !proxy && <p className="quiet">请在该设备上管理本机数据。</p>}
      {data?.shared && <p className="quiet">仅统计当前账号。共享组件由多个账号使用，已保留。</p>}
      {error && <InlineError message={error} />}
    </section>
  )
}
