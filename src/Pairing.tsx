import { InlineError } from './Feedback'
import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Check, ChevronRight, Copy, LoaderCircle, Plus, X } from 'lucide-react'
import type { Model } from './useWorkspace'
import type { Machine } from './useStations'

export function Pairing({ m }: { m: Model }) {
  const { stations } = m
  const session = useRef<string | undefined>(undefined)
  const current = stations.snapshot?.pairing
  const pairing = current?.session === session.current ? current : undefined
  const network = stations.snapshot?.network
  const [code, type] = useState('')
  const [copied, copy] = useState('')
  const [error, fail] = useState('')
  const [busy, work] = useState(false)
  const [clock, tick] = useState(Date.now)
  const [renewFailed, setRenewFailed] = useState(false)
  const remain = pairing ? Math.max(0, Math.ceil((pairing.expires - clock) / 1000)) : 0
  const looking = pairing && remain > 0 && !pairing.checking
  const automatic = network && !stations.snapshot?.privateNetwork
  const relayOff = automatic && !network.public && !network.relay
  const missedDirect = looking && relayOff && pairing.dialFailed
  const notice = error || (!missedDirect && pairing?.notice)
  useEffect(
    () => () => {
      if (session.current)
        void invoke('station_pair', { action: 'cancel', session: session.current }).catch(() => {})
      session.current = undefined
    },
    [],
  )
  useEffect(() => {
    if (!pairing) return
    const id = window.setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [pairing?.session])
  useEffect(() => {
    if (renewFailed || !pairing || pairing.mode !== 'offer' || pairing.checking || remain > 0 || busy)
      return
    const timer = setTimeout(() => void request('renew'), 250)
    return () => clearTimeout(timer)
  }, [remain, pairing?.session, pairing?.mode, pairing?.checking, busy, renewFailed])
  async function request(action: string) {
    if (busy) return
    if (action === 'offer') session.current = crypto.randomUUID()
    const id = session.current
    const value = code.replace(/[\s-]/g, '').toUpperCase()
    if (action === 'join' && value === pairing?.code.replaceAll('-', '')) {
      fail('请输入另一台设备的配对码')
      return
    }
    fail('')
    work(true)
    try {
      await invoke('station_pair', {
        action,
        session: id,
        code: action === 'join' ? value : undefined,
      })
      if (id !== session.current) {
        if (action !== 'cancel')
          void invoke('station_pair', { action: 'cancel', session: id }).catch(() => {})
        return
      }
      if (action !== 'renew') type('')
      setRenewFailed(false)
      copy('')
      tick(Date.now())
      await stations.refresh()
    } catch (e) {
      if (action === 'renew') setRenewFailed(true)
      fail(String(e))
    } finally {
      work(false)
    }
  }
  const cancel = () => void request('cancel')
  function openNetwork() {
    const button = document.querySelector<HTMLButtonElement>(
      automatic ? '.network-settings .setting-choice' : '.network-settings [role=switch]',
    )
    button?.scrollIntoView({ block: 'center', behavior: m.look.motion ? 'smooth' : 'instant' })
    button?.focus({ preventScroll: true })
  }
  return (
    <>
      <div className="server-heading">
        <h3>个人设备</h3>
        {pairing ? (
          <button className="remote-action" disabled={busy} onClick={cancel}>
            <X />
            取消关联
          </button>
        ) : (
          <button className="remote-action" disabled={busy} onClick={() => void request('offer')}>
            <Plus />
            关联设备
          </button>
        )}
      </div>
      {!pairing && error && <InlineError message={error} />}
      {pairing && (
        <div
          className="pair-panel"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
              e.stopPropagation()
              cancel()
            }
          }}
        >
          {pairing.checking || (pairing.mode === 'join' && remain > 0) ? (
            <div role="status" className="pair-progress">
              <div className="pair-content">
                <LoaderCircle className="spin" />
                <div className="pair-text">
                  {pairing.name
                    ? '正在关联 ' + pairing.name
                    : pairing.checking
                      ? '正在验证设备'
                      : missedDirect
                        ? '正在尝试其他连接方式'
                        : pairing.connecting
                          ? '正在建立连接'
                          : '正在查找设备'}
                </div>
                {remain > 0 && (
                  <time>
                    {Math.floor(remain / 60)}:{String(remain % 60).padStart(2, '0')}
                  </time>
                )}
              </div>
              <div className="pair-track" aria-hidden>
                <i
                  style={{
                    width: pairing.name
                      ? '90%'
                      : pairing.checking
                        ? '65%'
                        : pairing.connecting
                          ? '45%'
                          : '25%',
                  }}
                />
              </div>
            </div>
          ) : pairing.mode === 'join' ? (
            <div className="pair-content">
              <span>请使用对方当前的配对码</span>
              <button className="secondary" disabled={busy} onClick={() => void request('offer')}>
                返回
              </button>
            </div>
          ) : (
            <>
              <div className="pair-content">
                <div className="pair-text">
                  <small>本机配对码</small>
                  <button
                    type="button"
                    className="copy-pair"
                    aria-label="复制配对码"
                    disabled={!remain}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(pairing.code)
                        copy(pairing.code)
                        window.setTimeout(() => copy(''), 2000)
                      } catch {
                        fail('无法写入剪贴板，请手动输入配对码')
                      }
                    }}
                  >
                    {remain ? pairing.code : '正在刷新…'}
                    {copied === pairing.code ? <Check /> : <Copy />}
                  </button>
                </div>
                <time>
                  {Math.floor(remain / 60)}:{String(remain % 60).padStart(2, '0')}
                </time>
              </div>
              <p className="pair-privacy">仅与自己的设备配对，请勿向他人分享配对码。</p>
              <form
                className="pair-content pair-join"
                onSubmit={(e) => {
                  e.preventDefault()
                  void request('join')
                }}
              >
                <input
                  aria-label="配对码"
                  autoFocus
                  placeholder="输入另一台设备的配对码"
                  spellCheck={false}
                  autoComplete="off"
                  value={code}
                  maxLength={40}
                  onChange={(e) => {
                    fail('')
                    type(e.target.value.toUpperCase())
                  }}
                />
                <button className="primary" disabled={!code.trim() || busy}>
                  连接
                </button>
              </form>
            </>
          )}
          {notice && <InlineError message={notice} />}
          {missedDirect && (
            <p className="pair-direct">
              <span>当前网络可能限制直连。</span>
              <button onClick={openNetwork}>
                尝试中继服务 <ChevronRight size={14} />
              </button>
            </p>
          )}
          {!automatic && looking && (
            <p className="pair-direct">
              <span>设备不在同一局域网？</span>
              <button onClick={openNetwork}>
                开启跨网直连 <ChevronRight size={14} />
              </button>
            </p>
          )}
          {renewFailed && (
            <button className="text-action" onClick={() => void request('renew')}>
              刷新配对码
            </button>
          )}
        </div>
      )}
    </>
  )
}
export function RemoveMachine({ m, d }: { m: Model; d: Machine }) {
  const [confirm, set] = useState(false)
  return confirm ? (
    <div className="plugin-confirm" role="group">
      <span>解除关联将断开与这台设备的连接。</span>
      <button className="secondary" onClick={() => set(false)}>
        取消
      </button>
      <button
        className="primary destructive"
        onClick={async () => {
          try {
            await invoke('station_pair', { action: 'forget', device: d.id })
            m.stations.inspect(null)
            await m.stations.refresh()
          } catch (e) {
            m.setToast(String(e))
          }
        }}
      >
        确认解除
      </button>
    </div>
  ) : (
    <button className="revoke" onClick={() => set(true)}>
      解除关联
    </button>
  )
}
