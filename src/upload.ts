import { onServer, slotOf, raw } from './routes'

export async function uploadFile(
  file: File,
  id: string,
  channelId: string,
  valid: () => boolean,
  progress?: (bytes: number) => void,
) {
  const name = btoa(String.fromCharCode(...new TextEncoder().encode(file.name)))
  // Send just one bounded slice at a time, including one empty
  // slice for a zero-byte file. Only the final reply is a path.
  const block = 512 * 1024
  const token = crypto.randomUUID()
  for (let offset = 0; offset === 0 || offset < file.size; offset += block) {
    const data = await file.slice(offset, offset + block).arrayBuffer()
    if (!valid()) throw Error('已暂停发送，附件仍在草稿里')
    const path = await onServer(slotOf(id))<string>('upload_attachment', data, {
      headers: {
        'x-chat': raw(id),
        'x-channel': channelId,
        'x-filename': name,
        'x-upload': token,
        'x-length': String(file.size),
        'x-offset': String(offset),
      },
    })
    progress?.(offset + data.byteLength)
    if (offset + data.byteLength === file.size) {
      if (!path) throw Error('附件传输未完成')
      return path
    }
  }
  throw Error('附件传输未完成')
}
