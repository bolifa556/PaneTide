import { invoke as localInvoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useRef, useState } from 'react'
import { onServer, local } from './routes'
import { listen } from '@tauri-apps/api/event'

export type Plugin = 'terminal' | 'browser' | 'desktop'
export type Access = 'ask' | 'read' | 'control' | 'block'
export type Options = {
  terminalPolicy?: 'ask' | 'risk' | 'allow'
  browser: string
  browsers: string[]
  terminalEnabled: boolean
  foreground: boolean
  capture: boolean
  sites: Record<string, Access>
  apps: Record<string, Access>
}
export type Permissions = {
  link: boolean
  online: boolean
  preparing?: Partial<Record<Plugin, Options>>
  installed: Partial<Record<Plugin, Options>>
  outdated: Plugin[]
  syncPending: boolean
  browserFault?: string
  version: string
}
type Change = { type: 'install' | 'verify' | 'uninstall' } | { type: 'configure'; options: Options }
export type Transfer = { path: string; basename: string; recursive: boolean; write: boolean }
type Approval = {
  transfer?: Transfer
  route?: string
  origin?: { name: string }
  id: string
  call: { tool: string; chatId: string; args: Record<string, string> }
  target: string | null
  expires: number
}
export type Operation = {
  route?: string
  id: string
  tool: string
  title: string
  chatId: string
  project?: string
  from?: string
}
export type Receipt = Operation & {
  durationMs?: number
  status: 'success' | 'sent' | 'closed' | 'failed' | 'timeout' | 'stopped' | 'denied'
  time: number
  reason?: string
}
export const actions: Record<string, string> = {
  server_ssh: '在另一台服务器运行命令',
  host: '在服务器上运行命令',
  terminal_connect: '请求使用本机终端',
  browser_preview: '预览服务器网站',
  browser_open: '在后台打开网页',
  browser_attach: '使用已共享的标签页',
  browser_read: '读取网页',
  browser_find: '查找网页文字',
  browser_wait: '等待网页内容',
  browser_back: '后退',
  browser_forward: '前进',
  browser_reload: '重新载入网页',
  browser_close: '关闭任务标签页',
  browser_hover: '悬停网页控件',
  browser_key: '在网页中按键',
  browser_choose: '选择网页选项',
  browser_upload: '选择文件上传',
  browser_download: '下载网页文件',
  browser_tabs: '查看共享标签页',
  browser_select: '选择任务标签页',
  browser_click: '点击网页控件',
  browser_fill: '填写网页表单',
  browser_scroll: '滚动网页',
  browser_capture: '截取网页画面',
  browser_release: '停止共享标签页',
  desktop_apps: '查看授权应用',
  desktop_open: '打开本机应用',
  desktop_windows: '查看应用窗口',
  desktop_read: '读取窗口控件',
  desktop_find: '查找窗口控件',
  desktop_wait: '等待窗口内容',
  desktop_menu: '查看应用菜单',
  desktop_menu_press: '选择应用菜单项',
  desktop_minimize: '最小化应用窗口',
  desktop_restore: '恢复应用窗口',
  desktop_hover: '悬停窗口位置',
  desktop_right_click: '右键点击窗口位置',
  desktop_double_click: '双击窗口位置',
  desktop_press: '点击应用控件',
  desktop_fill: '填写应用文本',
  desktop_scroll: '滚动应用窗口',
  desktop_focus: '切换前台窗口',
  desktop_resize: '调整窗口大小',
  desktop_capture: '截取窗口画面',
  desktop_click: '点击窗口位置',
  desktop_drag: '在前台拖拽',
  desktop_key: '向前台窗口发送按键',
  desktop_release: '释放应用窗口',
}
const empty: Permissions = {
  link: false,
  online: false,
  installed: {},
  outdated: [],
  syncPending: false,
  version: '',
}
export function useBridge(
  notify: (s: string) => void,
  route: string,
  hidden: boolean,
  peersAvailable: boolean,
  slot: string,
) {
  const invoke = onServer(slot)
  const device = slot === '@device'
  const [caps, setCaps] = useState(empty)
  const [requests, setRequests] = useState<Approval[]>([])
  const [revision, changed] = useState<Partial<Record<Plugin, string>>>({})
  const [running, setRunning] = useState<Operation[]>([])
  const [working, setWorking] = useState<Plugin | null>(null)
  const [fault, setFault] = useState('')
  const [installError, setInstallError] = useState<{
    plugin: Plugin
    reason: string
    type: Change['type']
  }>()
  const activity = useRef(0)
  const sequence = useRef(0)
  const changing = useRef(false)
  const guide = useRef<Plugin | null>(null)
  const apply = useCallback((update: Permissions) => {
    setCaps((old) => (JSON.stringify(old) === JSON.stringify(update) ? old : update))
    setFault('')
  }, [])
  const refresh = useCallback(async () => {
    if (!route || changing.current) return
    const seq = sequence.current
    try {
      const next = device
        ? await localInvoke<Permissions>('plugin_inventory')
        : await invoke<Permissions>('plugin_state')
      if (seq === sequence.current) apply(next)
    } catch (e) {
      if (seq === sequence.current) setFault(String(e))
    }
  }, [route, apply])
  useEffect(() => {
    void refresh()
  }, [refresh, peersAvailable])
  useEffect(() => {
    const reload = () => void refresh()
    window.addEventListener('panetide-packages', reload)
    return () => window.removeEventListener('panetide-packages', reload)
  }, [refresh])
  useEffect(() => {
    if (!route) return
    const events = [
      listen<{ route: string; message: string }>('panetide-bridge-error', ({ payload }) => {
        if (payload.route === route) {
          setFault(payload.message)
          notify('暂时无法回连 · ' + payload.message)
        }
      }),
      listen<Approval>('panetide-approval', ({ payload: p }) => {
        if (p.route === route || (!p.route && !slot)) activity.current = Date.now()
        if (p.route === route || (!p.route && !slot))
          setRequests((q) => [...q, { ...p, call: { ...p.call, chatId: local(slot, p.call.chatId) } }])
      }),
      listen<string>('panetide-resolved', (e) =>
        setRequests((q) => q.filter((a) => a.id !== e.payload)),
      ),
      listen<string>('panetide-ended', ({ payload }) =>
        setRunning((q) => q.filter((x) => x.id !== payload)),
      ),
      listen<Operation>('panetide-running', ({ payload: p }) => {
        if (device || p.route === route || (!p.route && !slot))
          setRunning((q) => [
            ...q.filter((x) => x.id !== p.id),
            { ...p, chatId: device ? p.chatId : local(slot, p.chatId) },
          ])
      }),
      listen<{ route: string; tool: string; id: string; saved: boolean }>(
        'panetide-receipt',
        ({ payload }) => {
          if (!device && route !== payload.route) return
          activity.current = Date.now()
          setRunning((q) => q.filter((x) => x.id !== payload.id))
          if (device && !payload.saved) notify('本次操作记录未能保存在本机')
          changed((old) => ({ ...old, [payload.tool.split('_', 1)[0]]: payload.id }))
        },
      ),
      listen<string>('panetide-history-error', ({ payload }) => {
        if (payload === route) notify('插件已卸载，本机操作记录未能清理')
      }),
    ]
    return () => {
      for (const ev of events) void ev.then((stop) => stop())
    }
  }, [notify, route])
  // No timer for an empty account. Never race an explicit uninstall with a
  // reconnect, and keep retrying a failed index update after the last removal.
  useEffect(() => {
    if (device || !route || (!caps.link && !caps.syncPending) || hidden || working) return
    let live = true,
      timer = 0,
      failures = 0,
      stable = 0,
      running = false
    const attempt = async (event?: Event) => {
      if (document.hidden) return
      if (!event && caps.online && !caps.syncPending && activity.current > Date.now() - 30000) {
        timer = window.setTimeout(attempt, 30000)
        return
      }
      if (running || !live) return
      running = true
      clearTimeout(timer)
      const seq = sequence.current
      try {
        const next = await invoke<Permissions>(
          caps.link && !caps.online ? 'plugin_connect' : 'plugin_state',
          { route },
        )
        if (!live || seq !== sequence.current) return
        apply(next)
        failures = next.syncPending ? failures + 1 : 0
        stable = next.online && !failures ? Math.min(2, stable + 1) : 0
      } catch (e) {
        if (!live || seq !== sequence.current) return
        setFault(String(e))
        failures++
      } finally {
        running = false
        if (live)
          timer = window.setTimeout(
            attempt,
            failures ? Math.min(60000, 2000 * 2 ** (failures - 1)) : [18000, 40000, 90000][stable],
          )
      }
    }
    if (caps.online || !caps.link) timer = window.setTimeout(attempt, caps.syncPending ? 2000 : 18000)
    else void attempt()
    window.addEventListener('online', attempt)
    window.addEventListener('panetide:resume-connections', attempt)
    document.addEventListener('visibilitychange', attempt)
    return () => {
      live = false
      clearTimeout(timer)
      window.removeEventListener('online', attempt)
      window.removeEventListener('panetide:resume-connections', attempt)
      document.removeEventListener('visibilitychange', attempt)
    }
  }, [route, caps.link, caps.online, caps.syncPending, hidden, working, apply])
  const approval = requests[0] ?? null
  useEffect(() => {
    if (!approval) return
    const t = setTimeout(
      () => setRequests((q) => q.filter((x) => x.expires > Date.now())),
      Math.max(1, approval.expires - Date.now() + 1),
    )
    return () => clearTimeout(t)
  }, [approval])
  const manage = async (plugin: Plugin, action: Change) => {
    if (!device || changing.current) return false
    changing.current = true
    ++sequence.current
    setWorking(plugin)
    setInstallError((old) => (old?.plugin === plugin ? undefined : old))
    try {
      const next = await localInvoke<Permissions>('plugin_inventory', {
        plugin,
        action: action.type,
        options: action.type === 'configure' ? action.options : undefined,
      })
      if (action.type === 'install' && next.preparing?.[plugin]) guide.current = plugin
      if (!next.preparing?.[plugin] && guide.current === plugin) guide.current = null
      apply(next)
      if (!next.preparing?.[plugin]) window.dispatchEvent(new Event('panetide-packages'))
      if (action.type === 'uninstall')
        setRunning((q) => q.filter((x) => !x.tool.startsWith(plugin + '_')))
      return true
    } catch (e) {
      if (String(e) !== '已取消选择')
        setInstallError({
          plugin,
          type: action.type,
          reason: e instanceof Error ? e.message : String(e),
        })
      return false
    } finally {
      changing.current = false
      setWorking(null)
    }
  }
  const configure = (plugin: Plugin, fields: Partial<Options>) => {
    const opts = caps.installed[plugin] ?? caps.preparing?.[plugin]
    if (!opts) return Promise.resolve(false)
    return manage(plugin, { type: 'configure', options: { ...opts, ...fields } })
  }
  const decide = async (approve: boolean) => {
    if (!approval) return
    setRequests((q) => q.filter((x) => x.id !== approval.id))
    try {
      await invoke('decide', { id: approval.id, approve })
    } catch (e) {
      notify(String(e))
    }
  }
  const stop = async (id?: string) => {
    try {
      await invoke('plugin_stop', { id: id ?? null })
    } catch (e) {
      notify(String(e))
    }
  }
  return {
    slot,
    guide,
    caps,
    approval,
    requests,
    working,
    revision,
    running,

    decide,
    manage,
    configure,
    stop,
    refresh,
    fault,
    installError,
    route,
  }
}
export type Bridge = ReturnType<typeof useBridge>
