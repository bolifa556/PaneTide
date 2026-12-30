import type { Room } from './room'
import type { TurnLog } from './turnLog'

function visibleText(value: string) {
  return value.replace(/<panetide-context>[\s\S]*?(?:<\/panetide-context>|$)\s*/gi, '').trim()
}
// Export only dialogue, never tool output, approvals, attachment bytes,
// credentials supplied by plugins, or agent-side instructions.
export function transcriptText(log: TurnLog, agent: string) {
  const text: string[] = []
  for (const e of log.values()) {
    const fromUser = e.kind === 'userMessage'
    if (!fromUser && (e.kind !== 'agentMessage' || e.phase === 'commentary')) continue
    const body = visibleText(e.text || '')
    if (body || e.images?.length)
      text.push(
        '## ' +
          (fromUser ? '我' : agent) +
          '\n\n' +
          [body, e.images?.length ? '[图片 × ' + e.images.length + ']' : '']
            .filter(Boolean)
            .join('\n\n'),
      )
  }
  return text.join('\n\n')
}
export function lastCode(log: TurnLog) {
  let last = ''
  for (const e of log.values()) {
    if (e.kind !== 'agentMessage' || !e.text || e.phase === 'commentary') continue
    let fence = '',
      start = 0
    const text = visibleText(e.text)
    for (const m of text.matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
      if (!fence) {
        if (m[1][0] === '\x60' && m[2].includes('\x60')) continue
        fence = m[1]
        start = m.index! + m[0].length
      } else if (m[1].startsWith(fence) && !m[2].trim()) {
        const body = text.slice(start, m.index).replace(/\r?\n$/, '')
        if (body.trim()) last = body
        fence = ''
      }
    }
  }
  return last
}
async function pages(room: Room, request: () => void) {
  while (room.more && room.loaded) {
    if (room.fetching || room.transport) throw Error('请等历史消息加载完成后重试')
    const size = room.transcript.size
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => finish(false), 25000)
      const finish = (ok: boolean) => {
        clearTimeout(timeout)
        room.pageReady = undefined
        if (!ok) room.fetching = false
        if (ok) resolve()
        else reject(Error('未能读取更早的消息，请重试'))
      }
      room.pageReady = finish
      room.fetching = true
      request()
    })
    if (room.more && size === room.transcript.size) throw Error('未能完整读取历史消息')
  }
}
export async function copyTranscript(
  room: Room,
  agent: string,
  code: boolean,
  request: () => void,
  notify: (s: string) => void,
) {
  const loadedOnly = room.previewOnly || room.resumeOnly || (room.more && !room.loaded)
  let failure = ''
  function read() {
    const text = code ? lastCode(room.transcript) : transcriptText(room.transcript, agent)
    if (!text) throw Error(code ? '对话里还没有完整的代码块' : '没有可复制的消息')
    return text
  }
  try {
    if (room.more && room.loaded && (!code || !lastCode(room.transcript))) {
      notify('正在读取更早的消息…')
      const data = pages(room, request)
        .then(() => new Blob([read()], { type: 'text/plain' }))
        .catch((e) => {
          failure = String(e.message)
          throw e
        })
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })])
    } else {
      let text
      try {
        text = read()
      } catch (e) {
        return notify((e as Error).message)
      }
      await navigator.clipboard.writeText(text)
    }
    notify(code ? '已复制最后一个代码块' : loadedOnly ? '已复制本机可见记录' : '已复制对话 Markdown')
  } catch {
    notify(failure || '无法复制，请重试')
  }
}
