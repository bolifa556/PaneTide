// The selected folder can be on a different OS from this WebView.
export const windowsPath = (path: string) => /^[a-z]:[\\/]/i.test(path)
// Format only at the display boundary. Remote POSIX names may contain literal backslashes.
export const displayPath = (path: string) =>
  windowsPath(path) || path.startsWith('\\\\') ? path.replaceAll('/', '\\') : path
export const deviceSeparator = (path: string) => (windowsPath(path) && path[2] === '\\' ? '\\' : '/')
export const driveRoot = (path: string) => (windowsPath(path) ? path.slice(0, 3) : '/')
export const partsOf = (path: string) => path.split(windowsPath(path) ? /[\\/]/ : '/').filter(Boolean)
export function childPath(root: string, ...parts: string[]) {
  const sep = deviceSeparator(root)
  return (root.endsWith(sep) ? root : root + sep) + parts.join(sep)
}
export function parentPath(path: string) {
  const start = driveRoot(path)
  const pos = windowsPath(path)
    ? Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    : path.lastIndexOf('/')
  return pos < start.length ? start : path.slice(0, pos)
}
export function inside(root: string, path: string) {
  const normalize = (s: string) => (windowsPath(s) ? s.replaceAll('\\', '/').toLowerCase() : s)
  const base = normalize(root)
  const value = normalize(path)
  return !partsOf(path).includes('..') && (value === base || value.startsWith(childPath(base, '')))
}
export const localOS = () =>
  /Windows/i.test(navigator.userAgent)
    ? 'windows'
    : /Linux/i.test(navigator.userAgent)
      ? 'linux'
      : 'macos'
