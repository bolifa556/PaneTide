export type SessionIssue = { stage: string; code?: number; rpcCode?: number; detail?: string }
const stages: Record<string, string> = {
  initialize: '初始化 Agent',
  'session/new': '创建对话',
  'session/load': '读取原对话',
  'session/resume': '恢复原对话',
  refresh_models: '获取模型列表',
  process: '运行 Agent',
}
export function sessionExit(
  code: number,
  agent: string,
  op?: string,
  rpcCode?: number,
  detail?: string,
) {
  const hints: Record<number, string> = {
    72: '对话正在其他窗口中使用',
    74: agent + ' 响应超时，请稍后重试',
    75: '无法打开 ' + agent + ' 会话，请检查程序和运行环境',
    76: agent + ' 需要登录，请重新授权',
    77: '未找到原始对话，未新建替代记录',
    78: agent + ' 启动失败，请检查程序和运行环境',
    79: agent + ' 尚未返回可用模型',
    80: '原工作目录不可用，请检查工作区后重连',
    81: agent + ' 无法恢复原对话',
    82: agent + ' 初始化失败，请检查程序版本和运行环境',
    83: agent + ' 当前版本不支持恢复对话',
    84: agent + ' 服务暂时不可用，请稍后重试',
    85: agent + ' 已停止运行',
    86: '没有运行 ' + agent + ' 或访问工作目录的权限',
    87: '远程会话进程已退出，请重新连接',
    255: '设备连接已断开，任务可能仍在运行',
  }
  const stage =
    op && Object.hasOwn(stages, op)
      ? stages[op]
      : code === 255
        ? '连接设备'
        : code === 79
          ? '获取模型列表'
          : code === 80
            ? '打开工作区'
            : [77, 81, 83].includes(code)
              ? '恢复原对话'
              : code === 85
                ? '运行 Agent'
                : '启动 Agent'
  return {
    message: hints[code] ?? '会话连接已断开',
    setup: [75, 76, 78, 82, 83, 86].includes(code),
    locked: code === 72,
    issue: {
      stage,
      code,
      detail: typeof detail === 'string' ? detail : undefined,
      rpcCode: Number.isSafeInteger(rpcCode) ? rpcCode : undefined,
    },
  }
}
