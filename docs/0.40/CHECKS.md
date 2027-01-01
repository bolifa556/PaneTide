# PaneTide 0.40.0 验收记录

[使用说明](../../README.md) · [连接、存储与数据范围](../../CONNECTION.md#聊天记录与切换-agent)

勾选项只涵盖所列的测试范围。界面对照使用本机 Desktop 26.1218.102019。页面截图使用测试数据，真实厂商账号、对话内容和服务器地址未收录。

## 对话与交接

- [x] 从对话列表的省略号进入[切换 Agent](transfer.png)，可选[在新对话中继续](transfer-copy.png)。只列出在线且可用的安装，同一设备上的[两套 Codex](switch-instance.png)按安装位置区分。工作区离线或不可达时说明原因。
- [x] 原对话切换保留一条列表记录、原项目和草稿。首次发送才启动目标会话，先显示[问题和启动状态](transfer-pending.png)。回到原 Agent 复用原生编号，只传入[期间新增的问答](transfer-history.png)。
- [x] 校验原生会话编号、末轮和可得的问答摘要。原会话缺失、回放不一致、接续结果无法确认时，阻止自动替换。验证了[冲突时保留草稿](transfer-conflict.png)、取消及明确转为新对话。覆盖不同问题得到相同回复、首问缺失、两套同名程序、删除中途掉线后重试。
- [x] 对话菜单、回复和编辑入口可[选择分支目标](branch-target.png)。在回复处分支只带至所选轮次，编辑分支把原问题放入草稿。默认按原名加（2）、（3）编号，保留标题中的年份。仅「复制对话」导出主聊天的 Markdown，排除未发草稿、工具输出和审批。
- [x] 空闲的 PaneTide 会话可交接，前一台设备退回只读。运行中[禁用接管并解释原因](busy-claim.png)，点击前再次核对状态。保留原生客户端的占用保护。验证过期交接请求、重新连接和审批中禁止移交。
- [x] [侧聊标签与主标题同排](side-tabs.png)，主菜单贴主聊天右侧，核对[分屏](header-split.png)及[离线侧聊](side-offline.png)。Codex 使用原生分支继承创建时的历史，保留独立输入和回执，没有添加侧聊行为指令。
- [x] 对比[浅色](switch-light.png)、[深色](switch-dark.png)、[晨雾](switch-mist.png)、[星云](switch-nebula.png)、[潮汐](switch-ocean.png)与[紧凑窗口](switch-compact.png)，检查选中、键盘焦点、取消和主按钮可见性。

对应测试包括 [continuation.spec.ts](../../tests/continuation.spec.ts)、[branch-title.test.ts](../../tests/branch-title.test.ts)、[studio.spec.ts](../../tests/studio.spec.ts)、[delivery.spec.ts](../../tests/delivery.spec.ts)、[handoff.py](../../tests/handoff.py) 和 [station_session.py](../../tests/station_session.py)。

## 引用、历史与存储

- [x] [加号菜单](add-menu.png)的「引用文件」复用[多设备选择器](files.png)，文件和文件夹都可选。引用只发送设备和路径，拖放或粘贴才上传附件。检查主、侧聊投放位置和撤销恢复。
- [x] 输入 `@` 可选择在线设备或[其他对话](at-chat.png)。检查中文输入、邮箱、同名引用和删除引用。只读命令 `pt chat read`、`pt chat search` 校验来源对话及设备，只返回目标主聊天的问答，拒绝未授权关系、路径参数和写操作。
- [x] 本机按账号保存结构化正文、可见过程、已取得的附件和搜索索引。验证[离线重启](transfer-offline.png)、搜索定位、复制、54 轮跨页衔接（20 + 30 + 4）、旧版近期预览过渡、原生回放缺首问。后台保存末条内容后再收到完成通知，仍能提交完成状态。编辑回退成功、替代输入失败时仍同步回退结果。
- [x] [更改聊天记录位置](history-location.png)执行复制、校验后再切换。检查重名目录、原盘断开、保留原记录和迁移后的附件。分支只关联选定范围的附件，删除、回退、同名图片更新后按剩余引用回收。
- [x] 实际 SSH 通道使用两个隔离设备身份检查同账号同步、分块传输、版本冲突和删除。另用独立数据库测试首次同步、只传改动、分块损坏拒绝落库及两端并发修改。个人设备的交接逻辑通过本机隔离会话测试，没有使用第二台实体电脑。
- [x] WebKit 和 Chromium 各滚动 90 张图片，收起后活动图片临时地址归零，恢复只重新请求可见区域的 4 张图片。

对应测试包括 [composer-options.spec.ts](../../tests/composer-options.spec.ts)、[pt_chat.py](../../tests/pt_chat.py)、[sessions.spec.ts](../../tests/sessions.spec.ts)、[history-writer.test.ts](../../tests/history-writer.test.ts)、[库与附件](../../src-tauri/src/library.rs)、[同步](../../src-tauri/src/library/replica.rs)、[profile_io.py](../../tests/profile_io.py) 和 [图片内存](../../tests/image-pressure.spec.ts)。

## 六种 Agent 的实际覆盖

在 macOS 原生 WebView 中使用临时 PaneTide 账号和已授权的真实 SSH 连接。每轮要求根据上一轮回答返回随机标记，检查原生会话绑定数、前端问答数和已保存轮数。其余三种 CLI 使用隔离的本地模型端点，不计作厂商线上测试。

| Agent | 结果与依据 |
| --- | --- |
| Codex | 实际登录。两条独立对话通过 `@` 引用，批准一次 `pt chat read` 后得到准确标记。另用真实 0.180 系列 CLI 和测试端点验证 `thread/inject_items` 只注入一次、原生分支、图片、侧聊和接管。[App Server](https://developers.openai.com/codex/app-server/) · [验证脚本](../../tests/identity.py) |
| Qoder CN | 实际登录 1.2.7。Codex → Qoder CN → 原 Codex 三轮均通过，只保留一条列表记录、两个绑定。只提供国内版。1.2.9 在隔离目录安装自检。通过 SDK 的 `daemon.get_usage_info` 实读个人和组织套餐，附加包使用样例验证。现金余额不换算为额度。[国内版 CLI](https://www.npmjs.com/package/@qodercn-ai/qoderclicn) · [额度测试](../../tests/quota.py) |
| Antigravity | 实际登录 1.6.7。复现模型目录 TLS 超时导致只返回工作模式。修复后 Codex → Antigravity → 原 Codex → 原 Antigravity 四轮均通过，只保留一条列表记录、两个绑定。模拟连续两次目录缺失，三个进程仍只使用一个会话 ID、提交一次消息。厂商服务持续不可达时仍需重试。[ACP 接口](https://antigravity.google/docs/ide/extensions/acp/) |
| Claude Code | 2.1.358 与 [Claude ACP 适配器](https://github.com/agentclientprotocol/claude-agent-acp) 0.120.1。真实 CLI 和本地测试端点，验证独立及托管进程的导入、发送、恢复，未更换厂商登录。[Agent SDK 会话](https://code.claude.com/docs/en/agent-sdk/sessions) |
| DeepSeek Harness | 0.4.0-rc.1 真实 CLI 和本地测试端点。核对恢复会话、模型及思考强度。此版本仅恢复连接时，按工作区与原生 ID 只读匹配 v4 记录。未知格式不推测内容。[DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) · [验证脚本](../../tests/claude_session.py) |
| OpenCode | 2.6.7 真实 CLI 和本地测试端点，验证 ACP 会话、模式、图片和恢复。[CLI](https://opencode.ai/docs/cli/) · [验证脚本](../../tests/acp_session.py) |

[ACP 会话协议](https://agentclientprotocol.com/protocol/v1/session-setup)没有通用的跨厂商历史写入方法。PaneTide 将历史问答放入目标首次提问的独立上下文段，回放时去除该段。Codex 使用原生注入接口。接续只携带问答文本和必要的引用说明，不执行旧工具、不转交审批、登录凭据或附件字节。一次传输按 UTF-8 编码后的消息大小控制，超长历史优先携带近期问答，早期问答可按需只读查询。详见[接续实现](../../src/chat/continuation.ts)与[边界测试](../../tests/continuation.test.ts)。

## 构建与回归

- [x] TypeScript 和生产构建通过。Vitest 95 项通过。Rust 138 项常规测试通过，24 项按环境默认跳过，其中签名网络组件安装另行通过。改动的 Python 文件通过 Ruff 指定规则检查。
- [x] WebKit 和 Chromium 的初轮回归共 774 项，681 项通过，4 项条件跳过，89 项失败。修复代码和过时的预期后，按浏览器与用例逐项复测了全部 89 项。另行运行图片专项及新增的接续、分支、离线、编辑和同名实例用例。统计来自分批验证。
- [x] macOS arm64 版本从 0.39.2 升级至 0.40.0。核对应用标识、签名要求、已安装主程序与压缩包内容。隔离测试覆盖错版、签名损坏、启动失败、启动未确认和正常升级。使用既有本地签名，未做 Apple 公证。
- [x] 6 个临时测试账号及对应服务器工作区均已核对清理，真实测试对话和回连套接字已释放。
- [x] Windows x64 与 Linux x64 完成便携目录构建。核对目标、版本、全部文件摘要（47 项和 9 项）、网络组件、Node.js、npm 与第三方声明。两份均为本地验证产物，未发布。
- [x] Ubuntu 24.04 x64 在 Apple Silicon 转译环境使用 X11 和软件渲染。实际打开[登录界面](linux-login.png)、登录临时账号、进入设备详情，在选择器中更改聊天记录位置。SQLite 完整性检查通过，[最终程序重启后](linux-moved.png)仍读新目录，原位置未创建第二个数据库。
- [x] 仅保留正式 macOS 应用、压缩包、校验文件、许可与验收截图。移除本次下载的测试 CLI、测试资料、调试应用、跨平台验证目录与临时文件。原 Ubuntu 虚拟机已关机保留。

本次没有启动 Windows 实机或评估虚拟机。Ubuntu 隔离环境没有 AT-SPI 服务，此次没有验证 Linux 电脑控制。旧终端的 [shared_backend.py](../../tests/shared_backend.py) 需要指定 Linux tmux 会话 ID，未在本轮结构化对话环境运行通过。它的结果不计入结构化会话验收。
