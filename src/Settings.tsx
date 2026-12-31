import { serverRuntime, onHost } from './agents'
import { AgentCatalog } from './AgentCatalog'
import { DirectProgram } from './AgentEditor'
import type { Agent } from './types'
import { HostForm } from './HostForm'
import { Explain } from './RuntimeChecks'
import { Remote } from './Remote'
import { Servers } from './Servers'
import { Login } from './Login'
import { smoothList } from './wheel'
import { type CSSProperties, useCallback, useRef, useLayoutEffect, useState, useEffect } from 'react'

import { ArrowLeft, Pencil, ImagePlus, Check, Trash2, RotateCcw } from 'lucide-react'
import { type Model } from './useWorkspace'
import {
  themes,
  displayOrder,
  scenes,
  fonts,
  fontStack,
  defaults,
  wallpaperFilter,
  setWindowOpacity,
  type Look,
} from './preferences'
import { type Bridge } from './bridge'
import { Stations, MachineDetail } from './Stations'
import { PersonalSettings, KeyList } from './Personal'
import { Plugins } from './Plugins'
import { SettingChoice, SettingLine } from './SettingLine'
import './settings.css'

// The preview is painted directly at screen cadence. React and localStorage
// only see a final preference on release, not every sample of a long drag.
function BackgroundSlider({ m, field }: { m: Model; field: 'opacity' | 'blur' | 'windowOpacity' }) {
  const alpha = field === 'opacity'
  const windowAlpha = field === 'windowOpacity'
  const label = windowAlpha ? '窗口不透明度' : alpha ? '背景不透明度' : '背景模糊'
  const unit = field === 'blur' ? 'px' : '%'
  const prop = alpha ? '--alpha' : '--wall-blur'
  const original = m.saved.look[field]
  const input = useRef<HTMLInputElement>(null)
  const output = useRef<HTMLOutputElement>(null)
  const dragging = useRef(false)
  const track = useRef({ left: 0, width: 1 })
  const frame = useRef(0)
  const paint = () => {
    frame.current = 0
    if (!input.current || !output.current) return
    const value = input.current.value + unit
    output.current.value = value
    preview(Number(input.current.value))
  }
  const preview = (v: number) => {
    if (windowAlpha) return setWindowOpacity(v)
    document.documentElement.style.setProperty(prop, v + unit)
    if (!alpha) document.documentElement.style.setProperty('--wall-filter', wallpaperFilter(v))
  }
  // WebKit delegates native thumb drags to the OS, which can defer input
  // until release. Capture the track once and sample the latest position.
  const updateAt = (x: number) => {
    const el = input.current
    if (!el || !dragging.current) return
    const { left, width } = track.current
    const fraction = Math.max(0, Math.min(1, (x - left - 8) / Math.max(1, width - 16)))
    el.value = String(Math.round(+el.min + fraction * (+el.max - +el.min)))
    if (!frame.current) frame.current = requestAnimationFrame(paint)
  }
  const clear = () => {
    cancelAnimationFrame(frame.current)
    frame.current = 0
    if (input.current) delete input.current.dataset.sliding
    dragging.current = false
  }
  useLayoutEffect(() => {
    if (input.current) input.current.value = String(original)
    if (output.current) output.current.value = original + unit
    return () => {
      if (dragging.current) {
        clear()
        preview(original)
      }
    }
  }, [original, field, unit])
  function finish(cancel: boolean) {
    if (!input.current || !dragging.current) return
    clear()
    if (cancel) input.current.value = String(original)
    paint()
    const next = Number(input.current.value)
    if (next !== original) m.prefs({ [field]: next })
  }
  return (
    <div className="setting-line surface-range" data-field={field}>
      <div>{label}</div>
      <div className="val">
        <input
          type="range"
          ref={input}
          aria-label={label}
          min={windowAlpha ? 50 : alpha ? 25 : 0}
          max={field === 'blur' ? 32 : 100}
          step={1}
          defaultValue={original}
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return
            e.preventDefault()
            e.currentTarget.focus({ preventScroll: true })
            track.current = e.currentTarget.getBoundingClientRect()
            dragging.current = true
            e.currentTarget.dataset.sliding = 'true'
            e.currentTarget.setPointerCapture(e.pointerId)
            updateAt(e.clientX)
          }}
          onPointerMove={(e) => updateAt(e.clientX)}
          onChange={(e) => {
            if (!dragging.current) m.prefs({ [field]: Number(e.currentTarget.value) })
            else if (!frame.current) frame.current = requestAnimationFrame(paint)
          }}
          onPointerUp={(e) => {
            updateAt(e.clientX)
            finish(false)
          }}
          onLostPointerCapture={() => finish(false)}
          onPointerCancel={() => finish(true)}
          onBlur={() => finish(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && dragging.current) {
              e.stopPropagation()
              finish(true)
            }
          }}
        />
        <output ref={output} />
      </div>
    </div>
  )
}
function Appearance({ m }: { m: Model }) {
  const input = useRef<HTMLInputElement>(null)
  const l = m.saved.look
  const select = (n: number): Look => ({ ...l, theme: n, scene: l.scene >= 4 ? l.scene : n < 3 ? n : 3 })
  const wallpaper = l.scene < 3 || l.scene === 4
  const lastWall = useRef(l.scene === 4 || l.scene < 3 ? l.scene : Math.min(l.theme, 2))
  if (wallpaper) lastWall.current = l.scene
  const modes = ['纯色', '壁纸', '毛玻璃']
  const range = (
    key: 'line' | 'size',
    label: string,
    a: number,
    b: number,
    step: number,
    unit: string,
  ) => (
    <SettingLine name={label}>
      <input
        type="range"
        value={l[key]}
        aria-label={label}
        min={a}
        max={b}
        step={step}
        onChange={(e) => m.prefs({ [key]: Number(e.target.value) })}
      />
      <output>
        {l[key]}
        {unit}
      </output>
    </SettingLine>
  )
  const toggle = (key: 'compact' | 'motion', label: string) => (
    <SettingLine name={label}>
      <button
        role="switch"
        aria-label={label}
        aria-checked={l[key]}
        className="switch"
        onClick={() => m.prefs({ [key]: !l[key] })}
      >
        <i />
      </button>
    </SettingLine>
  )
  return (
    <>
      <div className="theme-preview">
        <div
          className="terminal-sample"
          style={{ fontSize: m.look.size, fontFamily: fontStack(m.look.font), lineHeight: m.look.line }}
        >
          <div className="sample-chrome">
            <i />
            <i />
            <i />
            <span>PaneTide</span>
          </div>
          <div className="sample-bubble">检查一下最近的改动</div>
          <div>
            <span className="good">✓</span> 12 项测试全部通过
          </div>
          <div className="sample-entry">
            <span>＋</span>继续对话<span>↑</span>
          </div>
        </div>
      </div>
      <h3>工作区主题</h3>
      <div className="themes">
        {displayOrder.map((i) => {
          const t = themes[i]
          return (
            <button
              key={t.key}
              aria-pressed={l.theme === i}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse' && i !== l.theme) m.setPreview(select(i))
              }}
              onPointerLeave={() => m.setPreview(null)}
              onClick={() => m.prefs(select(i))}
            >
              <span
                className="thumbnail"
                aria-hidden
                style={
                  {
                    '--preview-nav': t.s,
                    '--preview-screen': t.p,
                    '--preview-panel': t.surface,
                    '--preview-fg': t.f,
                    '--preview-line': t.line,
                    '--preview-tint': t.accent,
                    '--preview-bubble': 'message' in t ? t.message.bg : t.line,
                  } as CSSProperties
                }
              >
                <i />
                <b />
                <span className="mini-message" />
                <span className="mini-input" />
                {l.theme === i && (
                  <em>
                    <Check />
                  </em>
                )}
              </span>
              {t.name}
            </button>
          )
        })}
      </div>
      <h3>工作区背景</h3>
      <SettingLine name="背景样式">
        <div className="surface-tabs">
          {modes.map((name, i) => (
            <button
              key={name}
              type="button"
              aria-pressed={i === 0 ? l.scene === 3 : i === 1 ? wallpaper : l.scene === 5}
              onClick={() => m.prefs({ scene: i === 0 ? 3 : i === 1 ? lastWall.current : 5 })}
            >
              {name}
            </button>
          ))}
        </div>
      </SettingLine>
      {wallpaper && (
        <SettingLine name="壁纸">
          <div className="backgrounds">
            {scenes.slice(0, 3).map((s, i) => (
              <button
                key={i}
                aria-pressed={l.scene === i}
                title={s.name}
                aria-label={s.name}
                onClick={() => m.prefs({ scene: i })}
                style={{ background: s.css === 'none' ? 'var(--panel)' : s.css }}
              />
            ))}
            {m.wallpaper.url && (
              <button
                title="本机壁纸"
                aria-label="本机壁纸"
                aria-pressed={l.scene === 4}
                style={{ background: 'url(' + m.wallpaper.url + ') center/cover' }}
                onClick={() => m.prefs({ scene: 4 })}
              />
            )}
            <input
              type="file"
              hidden
              accept="image/png,image/jpeg,image/webp"
              ref={input}
              onChange={async (e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file && (await m.wallpaper.choose(file))) m.prefs({ scene: 4 })
              }}
            />
            <button
              aria-label="选择本地背景图片"
              title="选择本地背景图片"
              onClick={() => input.current?.click()}
            >
              <ImagePlus />
            </button>
            {m.wallpaper.url && (
              <button
                aria-label="清除本机壁纸"
                title="清除本机壁纸"
                onClick={async () => {
                  if ((await m.wallpaper.choose(null)) && l.scene === 4) m.prefs({ scene: 3 })
                }}
              >
                <Trash2 />
              </button>
            )}
          </div>
        </SettingLine>
      )}
      {l.scene !== 3 && (
        <div className="background-ranges pairs">
          <BackgroundSlider field="opacity" m={m} />
          {wallpaper ? (
            <BackgroundSlider field="blur" m={m} />
          ) : (
            <span className="glass-hint">
              {m.keys.mac
                ? '背景模糊由 macOS 控制'
                : m.servers.machine.device.platform === 'linux'
                  ? '使用主题色模拟磨砂背景'
                  : '背景模糊由 Windows 控制'}
            </span>
          )}
        </div>
      )}
      <h3>终端与界面</h3>
      <div className="pairs">
        <SettingLine name="字体">
          <SettingChoice
            label="字体"
            value={l.font}
            options={Object.fromEntries(fonts.map((font) => [font, font]))}
            onChange={(font) => m.prefs({ font })}
          />
        </SettingLine>
        {range('size', '字号', 11, 21, 1, ' px')}
        {range('line', '行距', 1, 1.65, 0.01, '')}
        {toggle('compact', '紧凑侧栏')}
        {toggle('motion', '界面动效')}
        <BackgroundSlider field="windowOpacity" m={m} />
      </div>
    </>
  )
}
function Machine({ m }: { m: Model }) {
  return (
    <>
      <Stations m={m} />
      <Servers m={m} />
      <h3>网络</h3>
      <div className="remote-card">
        <SettingLine
          name={
            <span className="check-name">
              网络使用范围
              <Explain label="网络使用范围">
                <b>限制外部服务</b>
                <span>
                  仅局域网和自有服务器模式会停用公共配对、穿透和第三方中继。已配置的 SSH 连接不受影响。
                </span>
              </Explain>
            </span>
          }
        >
          <SettingChoice
            label="网络使用范围"
            disabled={!m.stations.snapshot}
            value={m.stations.snapshot?.privateNetwork ? 'private' : 'auto'}
            options={{ auto: '自动', private: '仅局域网和自有服务器' }}
            onChange={(value) => {
              if ((value === 'private') !== m.stations.snapshot?.privateNetwork)
                void m.stations
                  .change({ type: 'network', private: value === 'private' })
                  .catch((e) => m.setToast(String(e)))
            }}
          />
        </SettingLine>
      </div>
    </>
  )
}
export function Settings({ m, b }: { m: Model; b: Bridge }) {
  const view = m.view!
  const [keys, showKeys] = useState(false)
  useEffect(() => {
    if (!keys) return
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        showKeys(false)
      }
    }
    window.addEventListener('keydown', close, true)
    return () => window.removeEventListener('keydown', close, true)
  }, [keys])
  const editor = m.servers.editor
  const station = view === 'remote' ? m.stations.list.find((d) => d.id === m.stations.detail) : undefined
  const detail =
    view === 'remote' && m.servers.detail !== null && m.servers.saved.some((x) => x.id === m.scope)
  const page = editor ? 'editor' : station ? 'station' : detail ? 'server' : keys ? 'keys' : view
  const [adding, target] = useState<string>()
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
      if (page === view) memory.set(page, el.scrollTop)
    }
  }, [page, view, m.settingsScroll, catalog, destination])
  const back = () => {
    if (catalog) target(undefined)
    else if (keys) showKeys(false)
    else if (station) m.stations.inspect(null)
    else if (detail) m.servers.inspect(null)
    else m.showView(null)
  }
  if (editor && view === 'remote')
    return (
      <section className="settings server-entry" aria-label="设备管理" ref={smoothList}>
        <div className="settings-drag" data-tauri-drag-region />
        <div className="pref">
          <div className="settings-title" data-tauri-drag-region>
            <button
              className="icon back"
              aria-label="取消添加服务器"
              onClick={() => void m.servers.cancel().catch((e) => m.setToast(String(e)))}
            >
              <ArrowLeft />
            </button>
            <h1>
              {editor.boot.verified ? '连接完整工作区' : editor.boot.last ? '编辑连接' : '添加服务器'}
            </h1>
          </div>
          {editor.boot.connection ? (
            <LiveEditor m={m} />
          ) : (
            <Login
              m={m}
              slot={editor.id}
              connections={m.servers.list.map((x) => x.c)}
              boot={editor.boot}
              prepare={() => {}}
              onLogin={m.enterServer}
            />
          )}
        </div>
      </section>
    )
  return (
    <section
      key={catalog ? 'catalog-' + destination : destination || 'settings'}
      ref={ref}
      className="settings"
      aria-label="工作区设置"
    >
      <div className="settings-drag" data-tauri-drag-region />
      {view === 'plugins' ? (
        <Plugins m={m} b={b} />
      ) : (
        <div className="pref">
          <div className="settings-title" data-tauri-drag-region>
            <button
              className="icon back"
              onClick={back}
              aria-label={
                catalog
                  ? '返回设备详情'
                  : keys
                    ? '返回个人设置'
                    : station
                      ? '返回设备管理'
                      : detail
                        ? '返回服务器列表'
                        : '返回工作区'
              }
            >
              <ArrowLeft />
            </button>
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
                '外观设置'
              ) : view === 'remote' ? (
                '设备管理'
              ) : keys ? (
                '键盘快捷键'
              ) : (
                '个人设置'
              )}
            </h1>

            {view === 'appearance' && (
              <button className="secondary" onClick={() => m.prefs(defaults)}>
                <RotateCcw />
                恢复默认
              </button>
            )}
          </div>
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
            <Appearance m={m} />
          ) : view === 'remote' ? (
            station ? (
              <MachineDetail m={m} d={station} add={add} />
            ) : detail ? (
              <Remote key={m.scope} m={m} b={b} add={add} />
            ) : (
              <Machine m={m} />
            )
          ) : keys ? (
            <KeyList m={m} />
          ) : (
            <PersonalSettings m={m} openKeys={() => showKeys(true)} />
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
