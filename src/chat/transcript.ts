import type { Room } from './room'
import type { TurnLog } from './turnLog'

// Export only dialogue, never tool output, approvals, attachment bytes,
// credentials supplied by plugins, or agent-side instructions.
export function transcriptText(log: TurnLog, agent: string) {
  const text: string[] = []
  for (const e of log.values()) {
    const fromUser = e.kind === 'userMessage'
    if (!fromUser && (e.kind !== 'agentMessage' || e.phase === 'commentary')) continue
    const body = e.text || ''
    const files =
      e.attachments?.filter((f) => !f.type.startsWith('image/')).map((f) => '[附件 ' + f.name + ']') ??
      []
    const refs = e.refs?.filter((r) => !('token' in r)).map((r) => r.label) ?? []
    if (body || e.images?.length || files.length || refs.length)
      text.push(
        '## ' +
          (fromUser ? '我' : e.agent || agent) +
          '\n\n' +
          [body, ...refs, ...files, e.images?.length ? '[图片 × ' + e.images.length + ']' : '']
            .filter(Boolean)
            .join('\n\n'),
      )
  }
  return text.join('\n\n')
}
export async function pages(room: Room, request: () => void) {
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
// WebKit requires clipboard.write during the click itself. Resolve the
// Markdown asynchronously so reading disk or older pages keeps that gesture.
export async function copyTranscript(
  load: () => Promise<{ text: string; complete: boolean }>,
  notify: (s: string) => void,
) {
  let issue = ''
  const data = load().catch((e) => {
    issue = e instanceof Error ? e.message : '无法读取对话'
    throw e
  })
  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      const content = data.then(({ text }) => new Blob([text], { type: 'text/plain' }))
      void content.catch(() => {})
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })])
    } else await navigator.clipboard.writeText((await data).text)
    notify((await data).complete ? '已复制对话' : '已复制本机可见记录')
  } catch {
    void data.catch(() => {})
    notify(issue || '无法复制，请重试')
  }
}
