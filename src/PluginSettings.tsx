import { InlineError } from './Feedback'
import { localOS } from './devicePath'
import { Arrow, FoldPanel } from './Disclosure'
import { useCallback, useEffect, useState, useRef } from 'react'
import { listen } from '@tauri-apps/api/event'
import { onServer } from './routes'
import { ArrowUpRight, Check, ChevronDown, Folder, LoaderCircle, RefreshCw } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { SettingLine } from './SettingLine'
import type { Bridge, Options, Plugin } from './bridge'
import type { Model } from './useWorkspace'
type Settings = { b: Bridge; opts: Options }
type Choices = {
  label: string
  value: string
  disabled?: boolean
  entries: Record<string, string>
  placeholder?: string
  running?: Set<string>
  change: (k: string) => void
}
export function Choice({ label, value, entries, disabled, change, placeholder, running }: Choices) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger asChild>
        <button type="button" className="pref-choice" aria-label={label} disabled={disabled}>
          <span>{entries[value] ?? placeholder ?? value}</span>
          <ChevronDown />
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className={'menu plugin-menu' + (running ? ' app-options' : '')}
          align="end"
          sideOffset={4}
          collisionPadding={8}
        >
          <Menu.RadioGroup value={value} onValueChange={change}>
            {Object.entries(entries).map(([id, text]) => (
              <Menu.RadioItem key={id} value={id} textValue={text}>
                {text}
                {running?.has(id) && <small aria-hidden>正在运行</small>}
                <Menu.ItemIndicator className="end">
                  <Check />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}
type TerminalState = { shell: string; enabled: boolean }
function VerifyConnection({ m }: { m: Model }) {
  const [selected, select] = useState<string>()
  const live = m.servers.list.filter((s) => !s.c.station && !s.c.direct)
  const active =
    live.find((s) => s.id === selected) ?? live.find((s) => s.id === m.servers.last) ?? live[0]
  const [pending, work] = useState(false)
  const [result, report] = useState<{ route: string; error?: string }>()
  if (!active) return null
  const route = active.c.device.route
  const current = result?.route === route ? result : undefined
  async function verify() {
    work(true)
    report(undefined)
    try {
      const r = await onServer(active.id)<{ verified: boolean }>('terminal_control', {
        action: 'test',
        route,
      })
      if (!r.verified) throw Error('未收到回连验证结果')
      report({ route })
    } catch (e) {
      report({ route, error: String(e).replace(/^Error: /, '') })
    } finally {
      work(false)
    }
  }
  return (
    <SettingLine
      name="连接测试"
      tip={current?.error || (live.length === 1 ? m.servers.name(active.id) : undefined)}
    >
      {live.length > 1 && (
        <Choice
          label="测试服务器"
          value={active.id || '@primary'}
          entries={Object.fromEntries(live.map((s) => [s.id || '@primary', m.servers.name(s.id)]))}
          disabled={pending}
          change={(id) => select(id === '@primary' ? '' : id)}
        />
      )}
      <button className="remote-action" disabled={pending} onClick={() => void verify()}>
        {pending ? '正在验证…' : current && !current.error ? '回连已验证' : '测试回连'}
      </button>
    </SettingLine>
  )
}
export function TerminalSettings({ b, opts, m }: Settings & { m: Model }) {
  const { info, pending, execute, fault } = useProvider<TerminalState>(
    b,
    'terminal',
    String(opts.terminalEnabled),
  )
  return (
    <section>
      <h3>本机终端</h3>
      <SettingLine name="运行环境" tip={fault || info?.shell}>
        {fault ? (
          <button className="secondary" disabled={!!pending} onClick={() => void execute('check')}>
            重新检测
          </button>
        ) : !info ? (
          <LoaderCircle className="spin" />
        ) : !opts.terminalEnabled ? (
          <button
            className="secondary"
            disabled={!!b.working}
            onClick={() => void b.configure('terminal', { terminalEnabled: true })}
          >
            恢复使用
          </button>
        ) : (
          <span className="good" data-terminal-ready>
            <Check /> 已就绪
          </span>
        )}
      </SettingLine>
      {opts.terminalEnabled && <VerifyConnection m={m} />}
    </section>
  )
}
type BrowserState = {
  browsers: string[]
  connected: string[]
  preferred?: string
  icons?: Record<string, string>
  folder: string
}
type App = { id: string; name: string; running: boolean }
type DesktopState = {
  wayland?: boolean
  accessibility: boolean
  screen: boolean
  canCapture: boolean
  paused: boolean
  applications: App[]
}
function useProvider<T extends object>(
  b: Bridge,
  name: 'browser' | 'desktop' | 'terminal',
  dependency = '',
  mode: 'detail' | 'list' | 'watch' | 'off' = 'detail',
) {
  const [info, set] = useState<T>()
  const [fault, error] = useState('')
  const [pending, setPending] = useState('')
  const seq = useRef(0)
  const active = useRef(false)
  const dirty = useRef(false)
  const execute = useCallback(
    async (action = 'status', silent = false, browser?: string) => {
      // A native notification must never cancel the result of a user action.
      if (silent && active.current) {
        dirty.current = true
        return
      }
      const id = ++seq.current
      active.current = true
      if (!silent) setPending(action)
      try {
        do {
          dirty.current = false
          const next = await onServer(b.slot)<T>(name + '_control', { action, route: b.route, browser })
          if (id !== seq.current) return
          error('')
          const partial = action === 'refresh' || (name === 'desktop' && action !== 'status')
          set((old) => (partial ? { ...old, ...next } : next))
          action = 'refresh'
        } while (dirty.current && !document.hidden)
      } catch (e) {
        if (id === seq.current) error(String(e))
      } finally {
        if (id === seq.current) {
          active.current = false
          setPending('')
        }
      }
    },
    [b.slot, b.route, name],
  )
  useEffect(() => {
    if (mode === 'off') return
    const refresh = () => {
      if (mode === 'watch' || !document.hidden) void execute('refresh', true)
    }
    const focus = () => {
      if (!document.hidden)
        void execute(name === 'browser' && mode === 'detail' ? 'status' : 'refresh', true)
    }
    const subscription = name === 'browser' ? listen('panetide-browser-connection', refresh) : null
    void execute(mode === 'detail' ? 'status' : 'refresh', true)
    if (name !== 'terminal') window.addEventListener('focus', focus)
    return () => {
      seq.current++
      active.current = false
      dirty.current = false
      window.removeEventListener('focus', focus)
      void subscription?.then((off) => off())
    }
  }, [execute, name, mode, dependency])
  return { info, fault, pending, execute }
}

// Summary checks only read the connection flags. No app enumeration, screen
// capture, browser launch or process polling while the list is open.
export function usePluginStatus(b: Bridge, visible: boolean) {
  const { terminal, browser, desktop } = b.caps.installed
  const web = useProvider<BrowserState>(
    b,
    'browser',
    browser?.browsers.join(),
    visible && browser?.browsers.length ? 'list' : 'off',
  )
  const mac = useProvider<DesktopState>(b, 'desktop', '', visible && desktop ? 'list' : 'off')
  const connected = browser?.browsers.filter((n) => web.info?.connected?.includes(n)).length
  return {
    terminal: terminal && !terminal.terminalEnabled ? '已暂停' : '',
    browser:
      b.caps.browserFault || web.fault
        ? '需检查'
        : !browser?.browsers.length
          ? '已暂停'
          : web.info && !connected
            ? '浏览器未连接'
            : '',
    desktop: mac.fault
      ? '需检查'
      : !mac.info
        ? ''
        : !mac.info.accessibility
          ? '需要授权'
          : mac.info.paused
            ? '已暂停'
            : '',
  }
}

const browserNames: Record<string, string> = { edge: 'Microsoft Edge', chrome: 'Google Chrome' }
// Installation is driven by actual provider events and focus changes. No
// polling, no mutation on a preview and no remote grant before verification.
export function PluginSetup({
  b,
  id,
  opts,
  background = false,
}: Settings & { id: Plugin; background?: boolean }) {
  const browser = id === 'browser'
  const name = browser ? 'browser' : 'desktop'
  const { info, pending, fault, execute } = useProvider<BrowserState & DesktopState>(
    b,
    name,
    opts.browsers.join(),
    background && browser ? 'watch' : 'detail',
  )
  const target = opts.browser || opts.browsers[0]
  const connected = !!(browser
    ? target && info?.connected?.includes(target)
    : info?.accessibility && !info.paused)
  const error = b.installError?.plugin === id
  const attempted = useRef(false)
  const done = () => void b.manage(id, { type: 'verify' })
  useEffect(() => {
    if (!info || pending || fault || b.working) return
    if (!background && b.guide.current === id) {
      b.guide.current = null
      if (browser && target && !connected) void execute('manage', false, target)
      if (!browser && !info.accessibility) void execute('accessibility')
    }
    if (connected && !error && !attempted.current) {
      attempted.current = true
      done()
    } else if (!connected) attempted.current = false
  }, [info, connected, b.working, error, pending, fault, target])
  if (background) return null
  const choose = async (v: string) => {
    if (await b.configure('browser', { browsers: [v], browser: v })) void execute('manage', false, v)
  }
  return (
    <section className="plugin-setup" aria-label={browser ? '正在安装浏览器控制' : '正在安装电脑控制'}>
      {fault ? (
        <>
          <InlineError message={fault} />
          <button onClick={() => void execute()}>重试</button>
        </>
      ) : !info ? (
        <span role="status">检查设备环境…</span>
      ) : connected ? (
        <>
          <span role="status">{error ? '等待验证' : '正在验证…'}</span>
          {error && <button onClick={done}>重试</button>}
        </>
      ) : browser ? (
        !target || !info.browsers.includes(target) ? (
          <>
            <span>选择要连接的浏览器</span>
            {info.browsers.map((key) => (
              <button key={key} disabled={!!b.working} onClick={() => void choose(key)}>
                {browserNames[key]}
              </button>
            ))}
            {!info.browsers.length && <button onClick={() => void execute()}>重新检测</button>}
          </>
        ) : (
          <>
            <span>
              <strong>{browserNames[target]}</strong>在扩展管理中打开开发者模式，加载 PaneTide
              文件夹，再点击扩展连接。
            </span>
            <div>
              <button disabled={!!pending} onClick={() => void execute('manage', false, target)}>
                扩展管理
                <ArrowUpRight />
              </button>
              <button disabled={!!pending} onClick={() => void execute('folder')} data-hint={info.folder}>
                显示文件夹
                <Folder />
              </button>
            </div>
          </>
        )
      ) : !info.accessibility ? (
        <>
          <span>在系统设置中允许 PaneTide 使用辅助功能。</span>
          <button disabled={!!pending} onClick={() => void execute('accessibility')}>
            系统设置
            <ArrowUpRight />
          </button>
        </>
      ) : info.paused ? (
        <>
          <span>电脑控制已暂停</span>
          <button onClick={() => void execute('resume')}>恢复</button>
        </>
      ) : null}
    </section>
  )
}

export function Preview({ m, b }: { m: Model; b: Bridge }) {
  const [port, setPort] = useState('5173')
  const [expanded, expand] = useState(false)
  const [opening, busy] = useState(false)
  return (
    <FoldPanel
      open={expanded}
      className="preview-details"
      header={
        <button
          type="button"
          className="fold-trigger"
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          预览服务器网站
          <Arrow open={expanded} />
        </button>
      }
    >
      <form
        className="preview-form"
        onSubmit={async (e) => {
          e.preventDefault()
          busy(true)
          try {
            m.setToast(await onServer(b.slot)<string>('open_preview', { port: Number(port) }))
          } catch (e) {
            m.setToast(String(e))
          } finally {
            busy(false)
          }
        }}
      >
        <label>
          http://127.0.0.1:
          <input
            aria-label="服务器开发端口"
            type="number"
            min={1024}
            max={65535}
            required
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
        </label>
        <button className="secondary" disabled={opening}>
          在本机预览
        </button>
      </form>
      <p className="quiet">独立预览窗口关闭或 30 分钟后停止转发。</p>
    </FoldPanel>
  )
}
export function BrowserSettings({ b, opts }: Settings) {
  const { info, pending, fault, execute } = useProvider<BrowserState>(b, 'browser', opts.browsers.join())
  const edit = (patch: Partial<Options>) => b.configure('browser', patch)
  const names = browserNames
  const [guide, showGuide] = useState(() => opts.browser || opts.browsers[0] || '')
  const active = info?.browsers?.filter((n) => opts.browsers.includes(n)) || []
  const toggle = async (n: string, on: boolean) => {
    const browsers = on ? [...new Set([...opts.browsers, n])] : opts.browsers.filter((k) => k !== n)
    if (await edit({ browsers, browser: browsers.includes(opts.browser) ? opts.browser : '' })) {
      showGuide(on ? n : '')
      if (on && !info?.connected.includes(n)) await execute('manage', false, n)
    }
  }
  return (
    <>
      <section>
        <h3>
          浏览器
          <button
            className="icon"
            aria-label="重新检测浏览器"
            disabled={!!pending}
            onClick={() => void execute()}
          >
            <RefreshCw className={pending ? 'spin' : ''} />
          </button>
        </h3>
        {!!info?.browsers?.length && !active.length && (
          <p className="setting-foot">只共享你指定的标签页。</p>
        )}
        {!info?.browsers ? (
          !fault && <p className="quiet">正在查找浏览器…</p>
        ) : !info.browsers.length ? (
          <p className="quiet">未找到 Microsoft Edge 或 Google Chrome</p>
        ) : (
          info.browsers.map((n) => {
            const on = active.includes(n),
              connected = on && info.connected.includes(n)
            const icon = info.icons?.[n + 'Icon']
            return (
              <FoldPanel
                key={n}
                className="browser-panel"
                open={n === guide && on && !connected}
                header={
                  <div className="browser-option">
                    {icon && <img width="32" height="32" alt="" src={'data:image/png;base64,' + icon} />}
                    <SettingLine
                      name={names[n]}
                      tip={on ? (connected ? '已连接' : '等待扩展连接') : undefined}
                    >
                      {connected ? (
                        <button
                          className="text-action"
                          onClick={() => void execute('release', false, n)}
                        >
                          停止共享
                        </button>
                      ) : (
                        on && (
                          <button
                            className="fold-trigger text-action"
                            aria-expanded={n === guide}
                            onClick={() => showGuide(n === guide ? '' : n)}
                          >
                            连接扩展 <Arrow open={n === guide} />
                          </button>
                        )
                      )}
                      <button
                        role="switch"
                        className="switch"
                        aria-label={'启用' + names[n]}
                        aria-checked={on}
                        disabled={!!b.working}
                        onClick={() => void toggle(n, !on)}
                      >
                        <i />
                      </button>
                    </SettingLine>
                  </div>
                }
              >
                <ol className="extension-guide">
                  <li>
                    <span>打开 {names[n]}，在扩展管理中开启开发者模式。</span>
                    <button
                      type="button"
                      disabled={!!pending}
                      className="text-action"
                      data-hint={n === 'edge' ? 'edge://extensions' : 'chrome://extensions'}
                      onClick={() => void execute('manage', false, n)}
                    >
                      扩展管理
                      <ArrowUpRight />
                    </button>
                  </li>
                  <li>
                    <span>点击「加载解压缩的扩展」，选择 PaneTide 文件夹。</span>
                    <button
                      type="button"
                      className="text-action"
                      data-hint={info?.folder}
                      onClick={() => void execute('folder')}
                    >
                      显示文件夹
                      <Folder />
                    </button>
                  </li>
                  <li>在需要的网页点击扩展，选择「连接 PaneTide」。</li>
                </ol>
              </FoldPanel>
            )
          })
        )}
        {active.length > 1 && (
          <SettingLine name="默认浏览器">
            <Choice
              label="默认浏览器"
              value={opts.browser || 'auto'}
              entries={{ auto: '跟随系统', ...Object.fromEntries(active.map((n) => [n, names[n]])) }}
              change={(n) => edit({ browser: n === 'auto' ? '' : n })}
              disabled={!!b.working}
            />
          </SettingLine>
        )}
        {(fault || b.caps.browserFault) && (
          <InlineError className="plugin-error" message={fault || b.caps.browserFault} />
        )}
      </section>
    </>
  )
}
export function ComputerSettings({ b }: Settings) {
  const { info, pending, fault, execute } = useProvider<DesktopState>(b, 'desktop')
  const auth = (label: string, granted: boolean | undefined, action: string) => (
    <SettingLine name={label}>
      {granted === undefined ? (
        <LoaderCircle className="spin" />
      ) : granted ? (
        <span className="good">
          <Check />{' '}
          {action === 'screen' && info?.wayland
            ? '使用时确认'
            : localOS() === 'macos'
              ? '已授权'
              : '可用'}
        </span>
      ) : (
        <button
          type="button"
          className="secondary"
          disabled={!!pending}
          onClick={() => void execute(action)}
        >
          系统设置
          <ArrowUpRight />
        </button>
      )}
    </SettingLine>
  )
  return (
    <>
      <section>
        <h3>
          系统权限
          <button
            className="icon"
            disabled={!!pending}
            aria-label="刷新系统权限"
            onClick={() => void execute()}
          >
            <RefreshCw className={pending ? 'spin' : ''} />
          </button>
        </h3>
        {auth('辅助功能', info?.accessibility, 'accessibility')}
        {info?.canCapture && auth('屏幕录制', info.screen, 'screen')}
        {fault && <InlineError className="plugin-error" message={fault} />}
      </section>
      <section>
        <h3>操作方式</h3>
        {info?.paused && (
          <SettingLine name="前台控制已暂停">
            <button className="secondary" onClick={() => void execute('resume')}>
              恢复
            </button>
          </SettingLine>
        )}
        <button className="revoke" onClick={() => void execute('release')}>
          释放所有窗口
        </button>
      </section>
    </>
  )
}
