import { webUrl } from '../webLinks'
import type { Root, RootContent } from 'mdast'
import type { Chat, Connection } from '../types'

export function isLocalSource(
  station: Connection['station'],
  id: string | undefined,
  chat: Pick<Chat, 'workspace' | 'linkedWorkspace'>,
) {
  if (id && chat.workspace?.kind === 'device') return chat.workspace.id === id
  if (!id || !station || station.device !== id || !station.program || station.program.startsWith('ssh:'))
    return false
  const ws = chat.workspace
  return ws ? ws.kind === 'device' && ws.id === id : !chat.linkedWorkspace
}
const doi = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/g
function cleanDoi(s: string) {
  s = s.replace(/[.;:]+$/, '')
  while (s.endsWith(')') && s.split(')').length > s.split('(').length) s = s.slice(0, -1)
  return s
}
// Only transform plain markdown text, never code, math, images or an existing link.
export function doiLinks() {
  return (root: Root) => {
    function walk(children: RootContent[]) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i]
        if (child.type === 'link' || child.type === 'linkReference') continue
        if ('children' in child) walk(child.children)
        if (child.type !== 'text' || !child.value.includes('10.')) continue
        let last = 0
        const nodes: RootContent[] = []
        for (const m of child.value.matchAll(doi)) {
          const value = cleanDoi(m[0])
          if (value.endsWith('/')) continue
          if (m.index! > last) nodes.push({ type: 'text', value: child.value.slice(last, m.index) })
          nodes.push({
            type: 'link',
            url: 'https://doi.org/' + value,
            children: [{ type: 'text', value }],
          })
          last = m.index! + value.length
        }
        if (last) {
          if (last < child.value.length) nodes.push({ type: 'text', value: child.value.slice(last) })
          children.splice(i, 1, ...nodes)
        }
      }
    }
    walk(root.children)
  }
}
export function targetOf(raw?: string) {
  if (!raw || raw.length > 8192) return
  const url = webUrl(raw)
  if (url) return { kind: 'web' as const, value: url }
  if (/^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/.test(raw))
    return { kind: 'web' as const, value: 'https://doi.org/' + raw }
  const location = raw.match(/(?:#L|:)(\d+)(?:[C:](\d+))?(?:-L?\d+)?$/i)
  let path = raw
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
    .replace(/#L\d+(?:C\d+)?(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
  try {
    path = decodeURIComponent(path)
    if (/^file:\/\//i.test(raw)) path = path.replace(/^\/([a-z]:\/)/i, '$1')
  } catch {
    return
  }
  if (!path || path !== path.trim() || /[\x00-\x1f\x7f-\x9f]/.test(path) || /^(?:#|[\\/]{2})/.test(path))
    return
  const windows = /^[a-z]:[\\/]/i.test(path)
  if (!windows && (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.includes('\\'))) return
  if (!windows && !path.includes('/') && !/\.[\w-]+$/.test(path)) return
  return {
    kind: 'file' as const,
    value: path,
    windows,
    ...(location
      ? { line: Number(location[1]), column: location[2] ? Number(location[2]) : undefined }
      : {}),
  }
}
export const linkTransform = (s: string) => (targetOf(s) ? s : undefined)
export function fileKind(value: string) {
  if (/\.(?:png|jpe?g|gif|webp|heic|avif|tiff?|bmp)$/i.test(value)) return 'image'
  if (/\.pdf$/i.test(value)) return 'pdf'
  return /[\\/]$/.test(value) || !value.split(/[\\/]/).at(-1)?.includes('.') ? 'directory' : 'file'
}
