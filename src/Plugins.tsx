import { InlineError } from './Feedback'
import { Failure } from './InstallFeedback'
import { SettingLine } from './SettingLine'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Globe2, MousePointer2, SquareTerminal } from 'lucide-react'
import { InstallPlugin, RemovePlugin } from './PluginActions'
import type { Model } from './useWorkspace'
import type { Bridge, Plugin } from './bridge'
import { Operations } from './Operations'
import {
  PluginSetup,
  usePluginStatus,
  BrowserSettings,
  ComputerSettings,
  TerminalSettings,
} from './PluginSettings'
import { NetworkPlugin } from './NetworkPlugin'
import './plugins.css'

const plugins = [
  {
    id: 'terminal',
    name: '终端控制',
    Icon: SquareTerminal,
    desc: '允许已连接的服务器和关联设备在本机执行命令',
  },
  { id: 'browser', name: '浏览器控制', Icon: Globe2, desc: '在 Edge 或 Chrome 中操作你共享的网页' },
  { id: 'desktop', name: '电脑控制', Icon: MousePointer2, desc: '读取窗口内容，操作你指定的应用' },
] as const
type Item = (typeof plugins)[number]
function Glyph({ item }: { item: Item }) {
  return (
    <span className={'app-icon ' + item.id} aria-hidden>
      <item.Icon />
    </span>
  )
}
function Install({ b, item }: { b: Bridge; item: Item }) {
  const { id, name } = item
  if (b.caps.preparing?.[id])
    return (
      <button
        className="plugin-stop-install"
        aria-label={'取消安装' + name}
        disabled={!!b.working}
        onClick={() => void b.manage(id, { type: 'uninstall' })}
      >
        {b.working === id ? '正在验证…' : '取消安装'}
      </button>
    )
  if (b.caps.installed[id] && !b.caps.outdated.includes(id)) return null
  return (
    <InstallPlugin
      name={name}
      damaged={b.caps.outdated.includes(id)}
      busy={!!b.working}
      progress={b.working === id}
      ready={!!b.caps.version}
      install={() => void b.manage(id, { type: 'install' })}
    />
  )
}
function GrantedSettings({
  m,
  b,
  item,
  full,
  open,
}: {
  m: Model
  b: Bridge
  item: Item
  full: boolean
  open: () => void
}) {
  const active = b.caps.installed[item.id]
  if (!active) return null
  return (
    <>
      <div hidden={full}>
        {item.id === 'terminal' ? (
          <TerminalSettings m={m} b={b} opts={active} />
        ) : item.id === 'browser' ? (
          <BrowserSettings b={b} opts={active} />
        ) : (
          <ComputerSettings b={b} opts={active} />
        )}
      </div>
      <Operations id={item.id} b={b} m={{ ...m, scope: b.slot }} full={full} open={open} />
    </>
  )
}
export function Plugins({ m, b }: { m: Model; b: Bridge }) {
  const network = m.pluginPage === 'network'
  const root = useRef<HTMLDivElement>(null)
  const selected = plugins.find((p) => p.id === m.pluginPage) ?? null
  const status = usePluginStatus(b, !selected && !network)
  const select = (item: Item | null) => m.setPluginPage(item?.id ?? null)
  const listScroll = useRef(0)
  const previous = useRef<Plugin | 'network' | null>(null)

  const [history, showHistory] = useState(false)
  const restoreScroll = useRef<number | null>(null)
  const openHistory = () => {
    restoreScroll.current = root.current?.closest('.settings')?.scrollTop || 0
    showHistory(true)
  }
  const back = () => {
    const cancel = root.current?.querySelector<HTMLButtonElement>('.plugin-confirm .secondary')
    if (cancel && !history) {
      cancel.click()
      return
    }
    if (network) {
      previous.current = 'network'
      select(null)
    } else if (history) showHistory(false)
    else if (selected) {
      previous.current = selected.id
      select(null)
    } else m.showView(null)
  }
  useLayoutEffect(() => {
    const scroller = root.current?.closest('.settings')
    if (!history && restoreScroll.current !== null) {
      scroller?.scrollTo(0, restoreScroll.current)
      root.current
        ?.querySelector<HTMLButtonElement>('.recent .all-operations')
        ?.focus({ preventScroll: true })
      restoreScroll.current = null
    } else scroller?.scrollTo(0, 0)
    if (!selected && !network && previous.current) {
      scroller?.scrollTo(0, listScroll.current)
      root.current
        ?.querySelector<HTMLButtonElement>('[data-plugin="' + previous.current + '"] .plugin-name')
        ?.focus({ preventScroll: true })
      previous.current = null
    }
  }, [selected, history, network])
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.isComposing ||
        e.defaultPrevented ||
        document.querySelector('.approval,.ssh-dialog,.menu[data-state=open]') ||
        (e.target instanceof HTMLInputElement &&
          ((e.target.matches('.activity-search input') && e.target.value) || network))
      )
        return
      if (selected || network) {
        e.preventDefault()
        e.stopPropagation()
        back()
      }
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  })
  const installed = (p: Plugin) => !!b.caps.installed[p] || b.caps.outdated.includes(p)
  const failure = (id: Plugin) =>
    b.installError?.plugin === id && (
      <div className="plugin-error">
        <Failure
          error={b.installError.reason}
          component={plugins.find((p) => p.id === id)?.name}
          stage={
            b.installError.type === 'uninstall'
              ? '移除插件'
              : b.installError.type === 'install'
                ? '安装插件'
                : '配置插件'
          }
        />
      </div>
    )
  const summary = (item: Item) => {
    if (b.caps.outdated.includes(item.id)) return '安装信息异常，请重新安装'
    return item.desc
  }
  return (
    <div className="pref plugin-page" ref={root}>
      <div className="settings-title" data-tauri-drag-region>
        <h1>插件管理</h1>
        <button className="icon back" aria-label="返回" onClick={back}>
          <ArrowLeft />
        </button>
      </div>

      {b.fault && (
        <InlineError className="plugin-error" message={b.fault}>
          <button onClick={() => void b.refresh()}>重试</button>
        </InlineError>
      )}
      {network ? (
        <NetworkPlugin m={m} detail />
      ) : selected ? (
        <div key={selected.id} className="plugin-detail">
          <div hidden={history}>
            <div className="plugin-summary">
              <Glyph item={selected} />
              <div>
                <h1>{selected.name}</h1>
                <p>{summary(selected)}</p>
              </div>
              <div className="spacer" />
              <Install b={b} item={selected} />
            </div>
            {b.installError?.type !== 'uninstall' && failure(selected.id)}
          </div>
          {b.caps.preparing?.[selected.id] ? (
            <PluginSetup b={b} id={selected.id} opts={b.caps.preparing[selected.id]!} />
          ) : b.caps.installed[selected.id] ? (
            <section className="grant-settings">
              <GrantedSettings m={m} b={b} item={selected} full={history} open={openHistory} />
            </section>
          ) : (
            <PluginPreview id={selected.id} />
          )}
          {!history && installed(selected.id) && (
            <>
              <RemovePlugin
                name={selected.name}
                busy={!!b.working}
                remove={async () => {
                  if (!(await b.manage(selected.id, { type: 'uninstall' }))) return false
                  previous.current = selected.id
                  select(null)
                  return true
                }}
              />
              {b.installError?.type === 'uninstall' && failure(selected.id)}
            </>
          )}
        </div>
      ) : (
        <>
          <div
            className="plugin-list"
            onClickCapture={() => {
              listScroll.current = root.current?.closest('.settings')?.scrollTop || 0
            }}
          >
            {plugins.map((item) => (
              <article className="plugin-entry" key={item.id}>
                <div className="plugin" data-plugin={item.id} data-installed={installed(item.id)}>
                  <button
                    type="button"
                    className="plugin-name"
                    onClick={() => {
                      select(item)
                    }}
                    aria-label={item.name + '详情'}
                  >
                    <Glyph item={item} />
                    <span className="plugin-copy">
                      <b>{item.name}</b>
                      <small title={summary(item)}>{summary(item)}</small>
                    </span>
                    {installed(item.id) && (b.caps.outdated.includes(item.id) || status[item.id]) && (
                      <span className="install-state">
                        {b.caps.outdated.includes(item.id) ? '需检查' : status[item.id]}
                      </span>
                    )}
                    {installed(item.id) && !b.caps.outdated.includes(item.id) && (
                      <ChevronRight className="plugin-go" aria-hidden />
                    )}
                  </button>
                  <Install b={b} item={item} />
                </div>
                {b.caps.preparing?.[item.id] && (
                  <PluginSetup b={b} id={item.id} opts={b.caps.preparing[item.id]!} />
                )}
                {failure(item.id)}
              </article>
            ))}
            <NetworkPlugin m={m} />
          </div>
        </>
      )}
    </div>
  )
}

function PluginPreview({ id }: { id: Plugin }) {
  const toggle = (name: string) => (
    <SettingLine name={name}>
      <button disabled role="switch" aria-label={name} aria-checked={false} className="switch">
        <i />
      </button>
    </SettingLine>
  )
  return (
    <section className="grant-settings plugin-preview" aria-disabled="true">
      {id === 'terminal' ? (
        <section>
          <h3>本机终端</h3>
          <SettingLine name="运行环境">未安装</SettingLine>
          <SettingLine name="命令执行权限">仅高风险时询问</SettingLine>
        </section>
      ) : id === 'browser' ? (
        <>
          <section>
            <h3>浏览器</h3>
            {toggle('Microsoft Edge')}
            {toggle('Google Chrome')}
            {toggle('允许网页截图')}
          </section>
          <section>
            <h3>网站权限</h3>
            <button className="remote-action" disabled>
              ＋ 添加网站
            </button>
          </section>
        </>
      ) : (
        <>
          <section>
            <h3>系统权限</h3>
            <SettingLine name="辅助功能">—</SettingLine>
            <SettingLine name="屏幕录制">—</SettingLine>
          </section>
          <section>
            <h3>应用权限</h3>
            <button className="remote-action" disabled>
              ＋ 添加应用
            </button>
          </section>
          <section>
            <h3>操作方式</h3>
            {toggle('允许窗口截图')}
            {toggle('允许前台操作')}
          </section>
        </>
      )}

      <section>
        <h3>最近操作</h3>
        <p className="quiet">还没有操作记录</p>
      </section>
    </section>
  )
}
