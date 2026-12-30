import { useEffect, useRef, useState } from 'react'
import { Channel } from '@tauri-apps/api/core'
import { Check, Copy, ExternalLink, LoaderCircle } from 'lucide-react'
import { openWebLink } from './webLinks'
import { onServer } from './routes'
import type { Plan, Props } from './AgentCatalog'

type Challenge = { code: string; url: string }
export function CodexSignIn({
  slot,
  destination,
  plan,
  fail,
  ended,
}: Pick<Props, 'slot' | 'destination'> & {
  plan: Pick<Plan, 'kind'> & ({ directory: string } | { registered: string })
  fail: (error: unknown) => void
  ended: () => void
}) {
  const [challenge, set] = useState<Challenge>()
  const [copied, mark] = useState(false)
  const [problem, note] = useState('')
  const callbacks = useRef({ fail, ended })
  callbacks.current = { fail, ended }
  useEffect(() => {
    const invoke = onServer(slot)
    const id = crypto.randomUUID()
    let active = true,
      buffer = ''
    const decoder = new TextDecoder()
    const detach = () => void invoke('detach', { id }).catch(() => {})
    const receive = new Channel<ArrayBuffer>((part) => {
      if (!active) return
      buffer += decoder.decode(part, { stream: true })
      void invoke('ack_terminal', { id, bytes: part.byteLength }).catch(() => {})
      if (buffer.length > 4096) {
        callbacks.current.fail('登录信息无效，请重新授权')
        return
      }
      const end = buffer.indexOf('\n')
      if (end < 0) return
      try {
        const next = JSON.parse(buffer.slice(0, end))
        const url = new URL(next.url)
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          !['chatgpt.com', 'www.chatgpt.com', 'auth.openai.com', 'openai.com'].includes(url.host) ||
          !/^[\da-z-]{4,24}$/i.test(next.code)
        )
          throw Error()
        set({ url: url.href, code: next.code })
      } catch {
        callbacks.current.fail('登录地址无效，请重新授权')
      }
    })
    const exit = new Channel<number>((code) => {
      if (!active) return
      if (code === 0) callbacks.current.ended()
      else
        callbacks.current.fail(
          code === 2
            ? '无法获取设备码，请检查目标设备与 OpenAI 的连接。'
            : code === 3
              ? '设备码已过期，请重新授权。'
              : '登录已结束，未完成授权。',
        )
    })
    void invoke('agent_authorize', {
      destination,
      kind: plan.kind,
      source: 'registered' in plan ? { registered: plan.registered } : { directory: plan.directory },
      id,
      data: receive,
      exit,
    }).then(
      () => {
        if (!active) detach()
      },
      (e) => {
        if (active) callbacks.current.fail(e)
      },
    )
    return () => {
      active = false
      buffer = ''
      detach()
    }
  }, [])
  return (
    <section aria-label="Codex 设备授权" className="catalog-code">
      {!challenge ? (
        <span className="catalog-status">
          <LoaderCircle size={14} className="spin" />
          正在获取设备码
        </span>
      ) : (
        <>
          <div>
            <small>在浏览器中登录 ChatGPT，输入此设备码</small>
            <div className="catalog-device-code">
              <code>{challenge.code}</code>
              <button
                type="button"
                aria-label={copied ? '已复制' : '复制设备码'}
                className="icon"
                onClick={() =>
                  void navigator.clipboard.writeText(challenge.code).then(
                    () => mark(true),
                    () => note('请选中设备码手动复制'),
                  )
                }
              >
                {copied ? <Check size={15} /> : <Copy size={15} />}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="primary"
            onClick={() =>
              void openWebLink(challenge.url).catch(() => note('无法打开浏览器，请检查默认浏览器设置'))
            }
          >
            打开浏览器 <ExternalLink size={14} />
          </button>
          {problem && (
            <p role="alert" className="catalog-error">
              {problem}
            </p>
          )}
        </>
      )}
    </section>
  )
}
