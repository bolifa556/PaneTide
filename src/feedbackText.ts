// Run once for the preview and the copyable diagnostic. Raw provider output
// is never put into a title attribute or the clipboard.
export function cleanFailure(value: unknown) {
  return String(value ?? '')
    .replace(/^Error:\s*/i, '')
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, '•••')
    .replace(
      /((?:authorization|proxy-authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi,
      '$1•••',
    )
    .replace(
      /((?:bearer|basic)[ \t]+|(?:secret|api[_-]?key|token|password|passwd|passphrase|密码|令牌|密钥)["']?[ \t]*[:=：][ \t]*|--(?:password|token|api-key)\s+)(?:•••|"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;]+)/gi,
      '$1•••',
    )
    .replace(/\b(gh[pousr]_|github_pat_|sk-)[\w-]{12,}/g, '•••')
    .replace(/(\b[a-z][a-z\d+.-]{0,18}:\/\/)[^\s/]+@/gi, '$1•••@')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S+/gi, '$1')
    .trim()
    .slice(0, 3000)
}

export function failureSummary(value: string) {
  const first = value.split(/\r?\n/, 1)[0]
  if (/^(?:Traceback|thread '.+?' panicked|at [\w.$]+\s*\()/i.test(first))
    return '操作未完成，请查看详细信息'
  if (!/[\u3400-\u9fff]/.test(first)) {
    if (/ENOSPC|no space left/i.test(first)) return '磁盘空间不足，请释放空间后重试'
    if (/EACCES|permission denied|access denied/i.test(first)) return '没有访问权限，请检查权限后重试'
    if (/ECONNREFUSED|connection refused/i.test(first)) return '连接被拒绝，请检查地址和端口'
    if (/ETIMEDOUT|timed out/i.test(first)) return '连接超时，请重试'
  }
  return first.length > 150 ? first.slice(0, 147) + '…' : first
}
