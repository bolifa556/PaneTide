import { SettingsTitle } from './SettingsTitle'
import { serverRuntime, onHost } from './agents'
import { AgentCatalog } from './AgentCatalog'
import { DirectProgram } from './AgentEditor'
import type { Agent } from './types'
import { HostForm } from './HostForm'
import { NetworkSettings } from './NetworkSettings'
import { Remote } from './Remote'
import { Servers, SyncedServer, sharedHost } from './Servers'
import { Login } from './Login'
import { smoothList } from './wheel'
import { useCallback, useRef, useLayoutEffect, useState, useEffect } from 'react'

import { Pencil, RotateCcw } from 'lucide-react'
import { type Model } from './useWorkspace'
import { Appearance, CodeTypography } from './LookSettings'
import { defaults } from './preferences'
import { type Bridge } from './bridge'
import { Stations, MachineDetail } from './Stations'
import { PersonalSettings, KeyList } from './Personal'
import { Plugins } from './Plugins'
import './settings.css'

function Machine({ m }: { m: Model }) {
  return (
    <>
      <Stations m={m} />
      <Servers m={m} />
      <NetworkSettings m={m} />
    </>
  )
}
export function Settings({ m, b }: { m: Model; b: Bridge }) {
  const view = m.view!
  const [subpage, showSubpage] = useState<'keys' | 'fonts'>()
  const keys = subpage === 'keys'
  const fonts = subpage === 'fonts'
  useEffect(() => {
    if (!subpage) return
    const close = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.isComposing &&
        !document.querySelector('.menu[data-state=open],[role=dialog]')
      ) {
        e.preventDefault()
        showSubpage(undefined)
      }
    }
    window.addEventListener('keydown', close, true)
    return () => window.removeEventListener('keydown', close, true)
  }, [subpage])
  const editor = m.servers.editor
  const station = view === 'remote' ? m.stations.list.find((d) => d.id === m.stations.detail) : undefined
  const detail =
    view === 'remote' &&
    m.servers.detail !== null &&
    (m.servers.records.has(m.scope) || m.servers.saved.some((x) => x.id === m.scope))
  const page = editor ? 'editor' : station ? 'station' : detail ? 'server' : (subpage ?? view)
  const { adding, setAdding: target } = m
  const destination = station ? 'device:' + station.id : detail ? 'server:' + m.scope : undefined
  const catalog = !!destination && destination === adding
  const scrollRef = useRef<HTMLElement | null>(null)
  const add = () => {
    if (!destination) return
    m.settingsScroll.current.set(destination, scrollRef.current?.scrollTop ?? 0)
    target(destination)
  }
  const finish = async (kind: Agent, path: string, native?: boolean) => {
    if (station) await m.stations.change({ type: 'program', kind, path })
    else await m.servers.setAgent(m.scope, kind, path, native)
    target(undefined)
  }
  useEffect(() => {
    if (!catalog) {
      target(undefined)
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.isComposing ||
        document.querySelector('.folder-picker,.menu[data-state=open],.ssh-dialog,[role=dialog]')
      )
        return
      e.preventDefault()
      const inside = scrollRef.current?.querySelector<HTMLButtonElement>(
        '.agent-install .catalog-header .remote-action',
      )
      if (inside) inside.click()
      else target(undefined)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [catalog])

  const ref = useCallback((el: HTMLElement | null) => {
    scrollRef.current = el
    return smoothList(el)
  }, [])
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || view === 'plugins') return
    const memory = m.settingsScroll.current
    el.scrollTop = catalog ? 0 : (memory.get(destination || page) ?? 0)
    return () => {
      if (!catalog && el.isConnected) memory.set(destination || page, el.scrollTop)
    }
  }, [page, view, m.settingsScroll, catalog, destination])
  const back = () => {
    if (catalog) target(undefined)
    else if (subpage) showSubpage(undefined)
    else if (station) m.stations.inspect(null)
    else if (detail) m.servers.inspect(null)
  }
  if (editor && view === 'remote')
    return (
      <section className="settings server-entry" aria-label="设备管理" ref={smoothList}>
        <div className="settings-drag" data-tauri-drag-region />
        <div className="pref">
          <SettingsTitle
            label="取消添加服务器"
            back={() => void m.servers.cancel().catch((e) => m.setToast(String(e)))}
          >
            <h1>
              {editor.boot.verified ? '连接完整工作区' : editor.boot.last ? '编辑连接' : '添加服务器'}
            </h1>
          </SettingsTitle>
          {editor.boot.connection ? (
            <LiveEditor m={m} />
          ) : (
            <Login
              m={m}
              slot={editor.id}
              connections={m.servers.list.map((x) => x.c)}
              boot={editor.boot}
              onLogin={m.enterServer}
            />
          )}
        </div>
      </section>
    )
  return (
    <section
      key={catalog ? 'catalog-' + destination : destination || page}
      ref={ref}
      className="settings"
      onScroll={(event) => {
        if (!catalog && view !== 'plugins')
          m.settingsScroll.current.set(destination || page, event.currentTarget.scrollTop)
      }}
      aria-label="工作区设置"
    >
      <div className="settings-drag" data-tauri-drag-region />
      {view === 'plugins' ? (
        <Plugins m={m} b={b} />
      ) : (
        <div className="pref">
          <SettingsTitle
            label={
              catalog
                ? '返回设备详情'
                : fonts
                  ? '返回外观设置'
                  : keys
                    ? '返回个人设置'
                    : station
                      ? '返回设备管理'
                      : detail
                        ? '返回服务器列表'
                        : undefined
            }
            back={catalog || subpage || station || detail ? back : undefined}
          >
            <h1 className={detail ? 'editable-title' : undefined}>
              {catalog ? (
                '添加 Agent'
              ) : station ? (
                station.id === m.localDevice.id ? (
                  m.localDevice.name
                ) : (
                  station.name
                )
              ) : detail ? (
                <ServerTitle m={m} />
              ) : view === 'appearance' ? (
                fonts ? (
                  '代码与终端字体'
                ) : (
                  '外观设置'
                )
              ) : view === 'remote' ? (
                '设备管理'
              ) : keys ? (
                '键盘快捷键'
              ) : (
                '个人设置'
              )}
            </h1>

            {view === 'appearance' && !fonts && (
              <button className="secondary" onClick={() => m.prefs(defaults)}>
                <RotateCcw />
                恢复默认
              </button>
            )}
          </SettingsTitle>
          {catalog ? (
            <section className="remote-group catalog-page">
              <div className="remote-card">
                {!station && m.c.direct ? (
                  <DirectProgram save={finish} onCancel={back} />
                ) : (
                  <AgentCatalog
                    m={m}
                    slot={station ? '@device' : m.scope}
                    destination={
                      station
                        ? { route: station.id }
                        : {
                            route: m.c.device.route,
                            runtime: serverRuntime(m.c),
                            native:
                              m.servers.saved.find((s) => s.id === m.scope)?.nativePicker ?? onHost(m.c),
                          }
                    }
                    home={
                      station
                        ? station.platform === 'macos'
                          ? '/Applications'
                          : '~'
                        : m.c.runtimeHome || '~'
                    }
                    save={finish}
                  />
                )}
              </div>
            </section>
          ) : view === 'appearance' ? (
            fonts ? (
              <CodeTypography m={m} />
            ) : (
              <Appearance m={m} openFonts={() => showSubpage('fonts')} />
            )
          ) : view === 'remote' ? (
            station ? (
              <MachineDetail m={m} d={station} add={add} />
            ) : detail ? (
              !m.servers.get(m.scope) && (m.scope.startsWith('server:') || sharedHost(m, m.scope)) ? (
                <SyncedServer m={m} />
              ) : (
                <Remote key={m.scope} m={m} b={b} add={add} />
              )
            ) : (
              <Machine m={m} />
            )
          ) : keys ? (
            <KeyList m={m} />
          ) : (
            <PersonalSettings m={m} openKeys={() => showSubpage('keys')} />
          )}
        </div>
      )}
    </section>
  )
}

function LiveEditor({ m }: { m: Model }) {
  const s = m.servers
  const { id, boot } = s.editor!
  const [busy, set] = useState(false)
  const [error, fail] = useState('')
  return (
    <div className="login-box">
      <HostForm
        boot={boot}
        slot={id}
        connections={[]}
        busy={busy}
        error={error}
        clear={() => fail('')}
        editing
        start={async (next, password) => {
          const original = boot.connection!.target
          if (
            password !== undefined ||
            next.host !== original.host ||
            next.port !== original.port ||
            next.user !== original.user
          ) {
            fail('请先断开当前连接，再修改地址或使用密码登录。')
            return
          }
          set(true)
          try {
            await s.setKey(id, next.identity)
            await s.cancel()
            m.setToast('已保存，下次连接时生效')
          } catch (e) {
            fail(String(e))
          } finally {
            set(false)
          }
        }}
      />
      <button
        className="remote-action"
        onClick={async () => {
          try {
            await s.disconnect(id)
            await s.editConnection(id)
          } catch (e) {
            fail(String(e))
          }
        }}
        disabled={busy}
      >
        断开并编辑地址或登录方式
      </button>
    </div>
  )
}

function ServerTitle({ m }: { m: Model }) {
  const { servers, scope } = m
  const [renaming, rename] = useState(false)
  return (
    <>
      {renaming ? (
        <input
          className="server-alias"
          aria-label="服务器名称"
          autoFocus
          defaultValue={servers.name(scope)}
          maxLength={48}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape') {
              e.stopPropagation()
              e.currentTarget.value = servers.name(scope)
              e.currentTarget.blur()
            }
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
          onBlur={(e) => {
            servers.rename(scope, e.target.value.trim())
            rename(false)
          }}
        />
      ) : (
        <>
          <span>{servers.name(scope)}</span>
          <button className="icon" aria-label="重命名服务器" onClick={() => rename(true)}>
            <Pencil />
          </button>
        </>
      )}
    </>
  )
}
