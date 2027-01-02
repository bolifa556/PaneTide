// The compact first line and expanded details refer to the same error.
export function cleanFailure(value: unknown) {
  return String(value ?? '')
    .replace(/^Error:\s*/i, '')
    .trim()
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
