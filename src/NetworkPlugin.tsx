import { Failure } from './InstallFeedback'
import { Arrow, FoldPanel } from './Disclosure'
import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Explain } from './RuntimeChecks'
import { onServer } from './routes'
import { LoaderCircle, Waypoints, ChevronRight } from 'lucide-react'
import type { Model } from './useWorkspace'
import { InstallPlugin, RemovePlugin } from './PluginActions'
import { SettingChoice, SettingLine } from './SettingLine'

function Glyph() {
  return (
    <span className="app-icon network" aria-hidden>
      <Waypoints />
    </span>
  )
}

export function NetworkPlugin({ m, detail = false }: { m: Model; detail?: boolean }) {
  const info = m.stations.snapshot?.network
  const [busy, work] = useState(false)
  const [error, fail] = useState('')
  const [editing, edit] = useState(false)
  const [removing, markRemoval] = useState(false)
  const [relay, type] = useState(info?.relay || '')
  useEffect(() => {
    if (!editing) type(info?.relay || '')
  }, [info?.relay, editing])
  const restricted = m.stations.snapshot?.privateNetwork
  const [expanded, expand] = useState(false)
  const [diagnosis, result] = useState('')
  const peers = m.stations.list.filter((d) => d.online && d.id !== m.stations.snapshot?.local.id)
  const hosts = m.servers.list.filter((s) => !s.c.station)
  async function check() {
    work(true)
    fail('')
    markRemoval(false)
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
  const show = () => m.setPluginPage('network')
  async function apply(action: 'install' | 'configure' | 'uninstall', mode = 'custom') {
    if (busy) return false
    work(true)
    fail('')
    try {
      markRemoval(action === 'uninstall')
      await invoke('network_plugin', {
        action,
        url: action === 'configure' && mode === 'custom' ? relay.trim() : undefined,
        public: mode === 'public',
      })
      await m.stations.refresh()
      edit(false)
      if (action === 'uninstall') m.setPluginPage(null)
      return true
    } catch (e) {
      fail(String(e))
      return false
    } finally {
      work(false)
    }
  }
  const actions = !info?.installed && (
    <InstallPlugin
      name="网络增强"
      busy={busy}
      progress={busy}
      ready={!!info}
      install={() => void apply('install')}
    />
  )
  const feedback = (
    <>
      {(error || (detail && info?.error)) && (
        <div className="plugin-error">
          <Failure component="网络增强" error={error || info?.error || ''} />
        </div>
      )}
    </>
  )
  if (!detail)
    return (
      <article className="plugin-entry">
        <div className="plugin" data-plugin="network" data-installed={!!info?.installed}>
          <button type="button" className="plugin-name" onClick={show} aria-label="网络增强详情">
            <Glyph />
            <span className="plugin-copy">
              <b>网络增强</b>
              <small>提高复杂网络下的直连成功率</small>
            </span>
            {info?.installed && (info.error || restricted) && (
              <span className="install-state">{info.error ? '需检查' : '已限制'}</span>
            )}
            {info?.installed && <ChevronRight className="plugin-go" aria-hidden />}
          </button>
          {actions}
        </div>
        {feedback}
      </article>
    )
  return (
    <div className="plugin-detail">
      <div className="plugin-summary">
        <Glyph />
        <div>
          <h1>网络增强</h1>
          <p>提高复杂网络下的直连成功率</p>
        </div>
        <div className="spacer" />
        {actions}
      </div>
      {!removing && feedback}
      <section
        className={info?.installed ? undefined : 'plugin-preview'}
        aria-disabled={!info?.installed}
      >
        <h3>连接方式</h3>
        <SettingLine
          name={
            <span className="check-name">
              增强直连
              <Explain disabled={!info?.installed} label="增强直连">
                <b>通过互联网直连</b>
                <span>双方安装后可通过公共服务发现地址，直连时业务数据不经过中继。</span>
              </Explain>
            </span>
          }
        >
          {restricted
            ? '已限制'
            : info?.installed
              ? info.running
                ? '运行中'
                : '按需启动'
              : '需双方安装'}
        </SettingLine>
        <SettingLine
          name={
            <span className="check-name">
              中继服务
              <Explain disabled={!info?.installed} label="中继服务">
                <b>备用线路</b>
                <span>直连和自有线路不可用时，双方均需允许中继。关闭中继仍可通过公共服务配对。</span>
              </Explain>
            </span>
          }
        >
          <SettingChoice
            label="中继服务"
            disabled={restricted || !info?.installed || busy}
            value={
              restricted ? 'off' : editing || info?.relay ? 'custom' : info?.public ? 'public' : 'off'
            }
            options={{ off: '关闭', public: '免费公共中继', custom: '自定义中继' }}
            onChange={(mode) => {
              fail('')
              if (mode === 'custom') edit(true)
              else if (editing || info?.relay || !!info?.public !== (mode === 'public'))
                void apply('configure', mode)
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
              void apply('configure')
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
        {restricted ? (
          <p className="setting-foot">设备管理已限制外部网络服务。</p>
        ) : (
          info?.public && (
            <p className="setting-foot">公共中继由 n0 提供，可看到网络地址、连接时间和流量大小。</p>
          )
        )}
      </section>
      <section>
        <h3>网络诊断</h3>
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
              <span>{peers.length + hosts.length} 台</span>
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
            {peers.map((d) => (
              <SettingLine key={d.id} name={d.name}>
                {d.viaServer
                  ? '经 ' +
                    (hosts.find((h) => h.c.device.route === d.viaServer)?.c.target.host || '服务器') +
                    ' 中转'
                  : d.path}
                {d.latency != null ? ' · ' + d.latency + ' ms' : ''}
              </SettingLine>
            ))}
            {!peers.length && !hosts.length && <small>暂无连接</small>}
          </div>
        </FoldPanel>
        <SettingLine name="网络环境检测" tip={diagnosis || undefined}>
          <button disabled={busy} className="text-action" onClick={() => void check()}>
            开始检测
          </button>
        </SettingLine>
      </section>
      {info?.installed && (
        <RemovePlugin busy={busy} name="网络增强" remove={() => apply('uninstall')}>
          卸载后将断开使用网络增强的连接。局域网和 SSH 不受影响。
        </RemovePlugin>
      )}
      {removing && feedback}
    </div>
  )
}
