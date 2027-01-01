import { sharedHost } from './Servers'
import { InlineError } from './Feedback'
import { Arrow, FoldPanel } from './Disclosure'
import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Explain } from './RuntimeChecks'
import { onServer } from './routes'
import { LoaderCircle } from 'lucide-react'
import type { Model } from './useWorkspace'
import { SettingChoice, SettingLine } from './SettingLine'

export function NetworkSettings({ m }: { m: Model }) {
  const info = m.stations.snapshot?.network
  const [busy, work] = useState(false)
  const [error, fail] = useState('')
  const [editing, edit] = useState(false)
  const [relay, type] = useState(info?.relay || '')
  useEffect(() => {
    if (!editing) type(info?.relay || '')
  }, [info?.relay, editing])
  const restricted = m.stations.snapshot?.privateNetwork
  const [expanded, expand] = useState(false)
  const [diagnosis, result] = useState('')
  const peers = m.stations.list.filter((d) => d.online && d.id !== m.stations.snapshot?.local.id)
  const hosts = m.servers.list.filter((s) => !s.c.station)
  const shared = [...m.servers.records.keys()].flatMap((id) => {
    const peer = !m.servers.get(id) && sharedHost(m, id)
    return peer ? [{ id, name: peer.name }] : []
  })
  async function check() {
    work(true)
    fail('')
    result('')
    try {
      const [links, ssh] = await Promise.all([
        invoke<number>('network_check'),
        Promise.all(hosts.map((s) => onServer(s.id)<boolean | null>('ssh_alive').catch(() => false))),
      ])
      await m.stations.refresh()
      result(
        '设备响应 ' +
          links +
          ' / ' +
          peers.length +
          ' · SSH 在线 ' +
          ssh.filter((x) => x === true).length +
          ' / ' +
          hosts.length,
      )
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
    }
  }
  async function apply(mode: string) {
    if (busy) return
    work(true)
    fail('')
    try {
      if (mode === 'toggle') await m.stations.change({ type: 'network', private: !restricted })
      else {
        await invoke('network_relay', {
          url: mode === 'custom' ? relay.trim() : undefined,
          public: mode === 'public',
        })
        await m.stations.refresh()
      }
      edit(false)
    } catch (e) {
      fail(String(e))
    } finally {
      work(false)
    }
  }
  return (
    <section className="network-settings" aria-labelledby="network-title">
      <h3 id="network-title">网络</h3>
      <div className="remote-card">
        <SettingLine
          name={
            <span className="check-name">
              跨网直连
              <Explain label="跨网直连">
                <b>自动连接不同网络下的设备</b>
                <span>
                  优先使用局域网和已有 SSH 连接。开启后，两端还可通过公共服务发现地址并尝试直连。
                </span>
              </Explain>
            </span>
          }
        >
          <button
            className="switch"
            role="switch"
            aria-label="跨网直连"
            disabled={busy || !info}
            aria-checked={!!info && !restricted}
            onClick={() => void apply('toggle')}
          >
            <i />
          </button>
        </SettingLine>
        <SettingLine
          name={
            <span className="check-name">
              中继服务
              <Explain label="中继服务">
                <b>备用线路</b>
                <span>
                  直连失败时通过中继建立加密连接，两端都要开启。公共中继由 n0
                  提供，可看到网络地址、连接时间和流量大小。
                </span>
              </Explain>
            </span>
          }
        >
          <SettingChoice
            label="中继服务"
            disabled={restricted || !info || busy}
            value={editing || info?.relay ? 'custom' : info?.public ? 'public' : 'off'}
            options={{ off: '关闭', public: '免费公共中继', custom: '自定义中继' }}
            onChange={(mode) => {
              fail('')
              if (mode === 'custom') edit(true)
              else if (editing || info?.relay || !!info?.public !== (mode === 'public')) void apply(mode)
            }}
          />
        </SettingLine>
        {!restricted && info?.relay && !editing && (
          <SettingLine name="中继地址">
            <button
              type="button"
              className="text-action relay-edit"
              aria-label="编辑中继地址"
              disabled={busy}
              onClick={() => edit(true)}
            >
              {info.relay.replace(/^https:\/\//, '').replace(/\/$/, '')}
            </button>
          </SettingLine>
        )}
        {editing && !restricted && (
          <form
            className="scope-form"
            onSubmit={(e) => {
              e.preventDefault()
              void apply('custom')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.stopPropagation()
                edit(false)
                fail('')
              }
            }}
          >
            <input
              aria-label="中继地址"
              autoFocus
              autoCapitalize="none"
              spellCheck={false}
              autoComplete="off"
              value={relay}
              disabled={busy}
              placeholder="https://relay.example.org"
              onChange={(e) => {
                fail('')
                type(e.target.value)
              }}
            />
            <button
              className="secondary"
              type="button"
              disabled={busy}
              onClick={() => {
                edit(false)
                fail('')
              }}
            >
              取消
            </button>
            <button
              className="primary"
              disabled={busy || !relay.trim() || relay.trim() === (info?.relay || '')}
            >
              {busy ? <LoaderCircle className="spin" /> : '保存'}
            </button>
          </form>
        )}
        {(error || (!restricted && info?.error)) && <InlineError message={error || info?.error} />}
        <FoldPanel
          open={expanded}
          className="network-connections"
          header={
            <button
              type="button"
              className="fold-trigger network-expand"
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              <span>当前连接</span>
              <span>{peers.length + hosts.length + shared.length} 台</span>
              <Arrow open={expanded} />
            </button>
          }
        >
          <div className="network-paths">
            {hosts.map((s) => (
              <SettingLine key={s.id} name={m.servers.name(s.id)}>
                {s.c.viaDevice
                  ? '经 ' + (peers.find((p) => p.id === s.c.viaDevice)?.name ?? '个人设备') + ' 中转'
                  : 'SSH'}
              </SettingLine>
            ))}
            {shared.map((s) => (
              <SettingLine key={s.id} name={m.servers.name(s.id)}>
                经 {s.name} 中转
              </SettingLine>
            ))}
            {peers.map((d) => (
              <SettingLine key={d.id} name={d.name}>
                {d.viaServer
                  ? '经 ' +
                    (hosts.find((h) => h.c.device.route === d.viaServer)?.c.target.host || '服务器') +
                    ' 中转'
                  : d.path}
                {d.transport && !d.viaServer ? ' · ' + d.transport : ''}
                {d.latency != null ? ' · ' + d.latency + ' ms' : ''}
              </SettingLine>
            ))}
            {!peers.length && !hosts.length && <small>暂无连接</small>}
            <SettingLine name={diagnosis || '连接检测'}>
              <button disabled={busy} className="text-action" onClick={() => void check()}>
                {busy && <LoaderCircle className="spin" />}重新检测
              </button>
            </SettingLine>
          </div>
        </FoldPanel>
      </div>
    </section>
  )
}
