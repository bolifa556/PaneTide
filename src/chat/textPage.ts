// Byte offsets stay stable across BOMs and multibyte characters split by a read.
// A partial code point is read again on the next page.
export function textPage(data: Uint8Array, position: number, size: number) {
  if (!Number.isSafeInteger(size) || position < 0 || position + data.length > size)
    throw Error('文件大小已变化，请重新打开')
  if (data.includes(0)) return
  const partial = position + data.length < size
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data, { stream: partial })
  } catch {
    return
  }
  const count = partial ? new TextEncoder().encode(text).byteLength : data.byteLength
  if (partial && count === 0) throw Error('文件传输中断，请重新打开')
  return {
    text: position === 0 ? text.replace(/^\uFEFF/, '') : text,
    offset: position + count,
    partial,
    size,
  }
}
