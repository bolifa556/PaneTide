const actions: Record<string, string> = {
  '/side': '新建侧边聊天',
  '/compact': '压缩当前对话的上下文',
  '/goal': '查看或设置对话目标',
  '/stop': '停止当前任务',
}

export function commandList(
  value: string,
  local: string[],
  names?: string[],
  descriptions?: Record<string, string>,
) {
  if (!/^\/\S*$/.test(value)) return []
  const query = value.slice(1).toLowerCase()
  const result: { key: string; hint: string; rank: number }[] = []
  const seen = new Set<string>()
  for (const key of [...local, ...(names || []).map((n) => '/' + n.replace(/^\/+/, ''))]) {
    if (seen.has(key) || key.length <= 1) continue
    seen.add(key)
    const label = key.slice(1),
      name = label.toLowerCase()
    const hint = (local.includes(key) ? actions[key] : descriptions?.[label]) || ''
    const start = name.indexOf(query)
    let rank = start === 0 ? 0 : start > 0 ? 1 : 2
    if (start < 0) {
      let at = 0
      for (const char of query) {
        const index = name.indexOf(char, at)
        if (index < 0) {
          rank = 3
          break
        }
        at = index + 1
      }
      if (rank === 3 && !hint.toLowerCase().includes(query)) continue
    }
    result.push({ key, hint, rank })
  }
  return result.sort((a, b) => a.rank - b.rank)
}
