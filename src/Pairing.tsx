import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Check, Copy, Link2, LoaderCircle, Plus, X } from 'lucide-react'
import type { Model } from './useWorkspace'
import type { Machine } from './useStations'
import { Explain } from './RuntimeChecks'

export function Pairing({ m }: { m: Model }) {
  const { stations } = m
  const pairing = stations.snapshot?.pairing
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
          {(error || pairing?.notice) && (
            <div role="alert" className="danger">
              {error || pairing?.notice}
            </div>
          )}
          {!stations.snapshot?.privateNetwork &&
            pairing &&
            remain > 0 &&
            !pairing.name &&
            !pairing.waiting && (
              <p className="pair-direct">
                {!pairing.direct ? (
                  <>
                    不在同一局域网？
                    <button disabled={busy} onClick={() => void request('direct')}>
                      尝试跨网直连
                    </button>
                    <Explain label="跨网直连">
                      <b>在两台电脑上都点击</b>
                      <span>
                        通过 PeerJS 信令和 Cloudflare、Google STUN
                        尝试直连。双方会交换网络地址，配对码和终端内容不会交给信令服务。
                      </span>
                    </Explain>
                  </>
                ) : (
                  <>
                    请在另一台电脑也开启跨网直连。
                    {!stations.snapshot?.network?.installed && clock - started > 10000 && (
                      <>
                        仍然连不上？双方可安装
                        <button
                          onClick={() => {
                            m.showView('plugins')
                            m.setPluginPage('network')
                          }}
                        >
                          网络增强
                        </button>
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
