import { InlineError } from './Feedback'
import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Check, ChevronRight, Copy, Link2, LoaderCircle, Plus, X } from 'lucide-react'
import type { Model } from './useWorkspace'
import type { Machine } from './useStations'
import { Explain } from './RuntimeChecks'

export function Pairing({ m }: { m: Model }) {
  const { stations } = m
  const pairing = stations.snapshot?.pairing
  const network = stations.snapshot?.network
  const [open, show] = useState(false)
  const [code, type] = useState('')
  const [copied, copy] = useState(false)
  const [error, fail] = useState('')
  const [busy, work] = useState(false)
  const [clock, tick] = useState(Date.now)
  const [started, setStart] = useState(0)
  useEffect(() => {
    if (!pairing) return
    show(false)
    const id = window.setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [pairing?.code])
  async function request(action: string) {
    if (busy) return
    fail('')
    work(true)
    try {
      await invoke('station_pair', { action, code: action === 'join' ? code : undefined })
      if (action === 'direct') setStart(Date.now())
      show(false)
      type('')
      copy(false)
      tick(Date.now())
      await stations.refresh()
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
    }
  }
  const remain = pairing ? Math.max(0, Math.ceil((pairing.expires - clock) / 1000)) : 0
  const pending = !!pairing || open
  const looking = pairing && remain > 0 && !pairing.name && !pairing.waiting
  const automatic = network?.installed && !stations.snapshot?.privateNetwork
  const relayOff = automatic && !network.public && !network.relay
  const missedDirect = looking && relayOff && pairing.dialFailed
  const notice = error || (!missedDirect && pairing?.notice)
  function openNetwork() {
    m.showView('plugins')
    m.setPluginPage('network')
  }
  function cancel() {
    if (pairing) void request('cancel')
    else {
      show(false)
      type('')
      fail('')
    }
  }
  return (
    <>
      <div className="server-heading">
        <h3>个人设备</h3>
        {pending ? (
          <button className="remote-action" disabled={busy} onClick={cancel}>
            <X />
            取消关联
          </button>
        ) : (
          <button className="remote-action" onClick={() => show(true)}>
            <Plus />
            关联设备
          </button>
        )}
      </div>
      {pending && (
        <div
          className="pair-panel"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
              e.stopPropagation()
              cancel()
            }
          }}
        >
          {!pairing ? (
            <form
              className="pair-content"
              onSubmit={(e) => {
                e.preventDefault()
                void request('join')
              }}
            >
              <input
                aria-label="配对码"
                autoFocus
                placeholder="输入另一台电脑的配对码"
                spellCheck={false}
                autoComplete="off"
                value={code}
                maxLength={24}
                onChange={(e) => {
                  fail('')
                  type(e.target.value.toUpperCase())
                }}
              />
              <button className="primary" disabled={!code.trim() || busy}>
                {busy && <LoaderCircle className="spin" />}连接
              </button>
              <span>或</span>
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={() => void request('offer')}
              >
                生成配对码
              </button>
            </form>
          ) : remain === 0 ? (
            <div className="pair-content">
              <span>配对码已过期</span>
              <button className="secondary" disabled={busy} onClick={() => void request('offer')}>
                重新生成
              </button>
            </div>
          ) : pairing.name ? (
            <div className="pair-content">
              <Link2 />
              <div className="pair-text">
                <b>关联「{pairing.name}」？</b>
                <small>仅关联自己的设备。双方确认后共享个人指令、项目和已共享 Agent 的对话列表。</small>
              </div>
              <button className="primary" disabled={busy} onClick={() => void request('accept')}>
                确认关联
              </button>
            </div>
          ) : pairing.waiting ? (
            <div className="pair-content">
              <LoaderCircle className="spin" />
              等待对方确认
            </div>
          ) : (
            <div className="pair-content">
              {pairing.mode === 'offer' ? (
                <>
                  <div className="pair-text">
                    <small>在另一台电脑上输入</small>
                    <button
                      className="copy-pair"
                      aria-label="复制配对码"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(pairing.code)
                          copy(true)
                          window.setTimeout(() => copy(false), 2000)
                        } catch {
                          fail('请选中配对码复制')
                        }
                      }}
                    >
                      {pairing.code}
                      {copied ? <Check /> : <Copy />}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <LoaderCircle className="spin" />
                  <div className="pair-text">正在查找设备</div>
                </>
              )}
              <time>
                {Math.floor(remain / 60)}:{String(remain % 60).padStart(2, '0')}
              </time>
            </div>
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
          {!network?.installed && !stations.snapshot?.privateNetwork && looking && (
            <p className="pair-direct">
              {!pairing.direct ? (
                <>
                  <span>不在同一局域网？</span>
                  <button disabled={busy} onClick={() => void request('direct')}>
                    尝试跨网直连
                  </button>
                  <Explain label="跨网直连">
                    <b>未启用网络增强的设备需点击直连</b>
                    <span>在插件管理中启用「网络增强」，可自动尝试更多直连方式。</span>
                  </Explain>
                </>
              ) : (
                <>
                  <span>正在尝试跨网直连。另一台设备未启用网络增强时，也需点击直连。</span>
                  {clock - started > 10000 && (
                    <>
                      <span>仍连不上？可在两端启用</span>
                      <button onClick={openNetwork}>网络增强</button>
                    </>
                  )}
                </>
              )}
            </p>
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
