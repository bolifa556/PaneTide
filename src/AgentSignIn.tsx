import { useEffect, useRef } from 'react'
import { Channel } from '@tauri-apps/api/core'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { onServer } from './routes'
import { colorTheme } from './Terminal'
import { fontStack } from './preferences'
import { openWebLink, wireLinks } from './webLinks'
import { agentNames } from './agents'
import type { Props, Plan } from './AgentCatalog'
export default function SignIn({
  m,
  slot,
  destination,
  plan,
  fail,
  ended,
}: Pick<Props, 'm' | 'slot' | 'destination'> & {
  plan: Pick<Plan, 'kind'> & ({ directory: string } | { registered: string })
  fail: (e: unknown) => void
  ended: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const look = m.saved.look
  const view = useRef<Terminal>(null)
  const callbacks = useRef({ fail, ended })
  callbacks.current = { fail, ended }
  useEffect(() => {
    const root = host.current!
    const t = (view.current = new Terminal({
      allowTransparency: true,
      theme: colorTheme(look),
      fontFamily: fontStack(look.font),
      fontSize: 12,
      cursorStyle: 'bar',
      scrollback: 150,
      convertEol: true,
    }))
    const fit = new FitAddon()
    t.loadAddon(fit)
    t.open(root)
    fit.fit()
    const id = crypto.randomUUID(),
      invoke = onServer(slot)
    let alive = true,
      ready = false
    const detach = () => void invoke('detach', { id }).catch(() => {})
    const onError = (e: unknown) => {
      if (alive) callbacks.current.fail(e)
    }
    const send = (method: string, fields: Record<string, unknown>) =>
      void invoke(method, { id, ...fields }).catch(onError)
    wireLinks(t, root, (value) => void openWebLink(value).catch(onError))
    t.onData((data) => {
      if (ready && alive) send('write_terminal', { data })
    })
    t.onResize((size) => {
      if (ready && alive) send('resize_terminal', size)
    })
    const obs = new ResizeObserver(() => {
      if (root.clientWidth && root.clientHeight) fit.fit()
    })
    obs.observe(root)
    void invoke('agent_authorize', {
      destination,
      kind: plan.kind,
      source: 'registered' in plan ? { registered: plan.registered } : { directory: plan.directory },
      id,
      data: new Channel<ArrayBuffer>((buf) => {
        if (alive)
          t.write(new Uint8Array(buf), () => {
            if (alive) send('ack_terminal', { bytes: buf.byteLength })
          })
      }),
      exit: new Channel<number>((code) => {
        if (alive) {
          ready = false
          if (code === 0) callbacks.current.ended()
          else callbacks.current.fail('登录已结束，未完成授权。')
        }
      }),
    })
      .then(() => {
        if (!alive) return detach()
        ready = true
        send('resize_terminal', { cols: t.cols, rows: t.rows })
        t.focus()
      })
      .catch(onError)
    return () => {
      alive = false
      obs.disconnect()
      t.dispose()
      detach()
    }
  }, [])
  useEffect(() => {
    if (view.current) view.current.options.theme = colorTheme(look)
  }, [look])
  return (
    <div className="catalog-signin">
      <small>
        按 {agentNames[plan.kind]} 的提示登录。按住 {m.keys.mac ? '⌘' : 'Ctrl'} 点击链接即可打开浏览器。
      </small>
      <div ref={host} className="catalog-auth" aria-label="官方登录终端" />
    </div>
  )
}
