# PaneTide 0.41.0 验收记录

[使用说明](../../README.md) · [聊天记录与切换 Agent](../../CONNECTION.md#聊天记录与切换-agent) · [上一版验收范围](../0.40/CHECKS.md)

本轮仅安装到本机 Mac。界面截图使用测试数据。以下分别注明了真实程序、隔离样本和未覆盖的条件。

## 聊天界面

- [x] 对照本机 Desktop 26.1218.102019 与同尺寸参考图，使用 1,239 × 769 逻辑像素的 WebKit 窗口、2 倍像素密度和同一段文字测量。[改前](typography-before.png) · [改后](typography.png)
- [x] 检查主聊天、侧聊、编辑器、标题、段落、代码块、表格和侧栏。对照[浅色](appearance-light.png)、[深色](appearance-dark.png)、[晨雾](appearance-mist.png)、[星云](appearance-nebula.png)、[潮汐](appearance-ocean.png)及关闭动效后的表现。
- [x] 在行首、空白或左括号后输入 `@`，可选择[设备](at-menu.png)或[对话](at-chat.png)。检查多词名称、中文输入法、邮箱、命令、选区、粘贴、Esc、撤销与重做。选中引用才带上目标标识。
- [x] [回复下方](quote.png)直接显示复制和分支。选中文字可引用，引用栏支持展开和取消。[列表菜单](chat-menu.png)移除重复分支入口。验证[从指定轮次创建分支](branch-target.png)及「在新分支中编辑」，原对话保留，后续内容不进入分支，标题依次加（2）、（3）。
- [x] [查阅对话和传输文件](guided-tools.png)按操作合并连续步骤。正常状态不显示底层命令，展开命令详情仍可核查。没有传输百分比时只显示状态。检查[浏览器操作预览](browser-card.png)、切换到电脑控制、暂停、接管及结束后的收起。
- [x] 修复渐变移出标题时部分文字消失的问题。对照[改前 1,700 ms](shimmer-before.png)与改后的 WebKit [0 ms](shimmer-0.png)、[650 ms](shimmer-650.png)、[1,700 ms](shimmer-1700.png)和 [Chromium 1,700 ms](shimmer-chromium.png)。
- [x] 切换弹窗明确显示接收上下文和支持附件的 Agent。检查[浅色](switch-light.png)、[深色](switch-dark.png)、[晨雾](switch-mist.png)、[星云](switch-nebula.png)、[潮汐](switch-ocean.png)和[紧凑窗口](switch-compact.png)。

| 同一窗口的测量项 | 改前 | 改后 |
| --- | ---: | ---: |
| 正文字号 / 行高 | 15 / 24 px | 14 / 23 px |
| 示例首行文字宽度，Desktop 参考约 396 px | 420.5 px | 395.5 px |
| 正文 / 输入框宽度 | 740 / 768 px | 736 / 736 px |
| 两者左边缘的偏差 | 14 px | 0 px |
| 单行 / 四行代码块高度 | 82 / 142 px | 82 / 142 px |

对应测试见[输入框](../../tests/composer-options.spec.ts)、[消息操作](../../tests/delivery.spec.ts)、[工具状态](../../tests/tool-activity.test.ts)和[聊天界面](../../tests/studio.spec.ts)。

## 对话查阅与切换

- [x] `pt chat ID [关键词]` 支持 `--last`、`--before`、`--turn` 与 `--cursor`。兼容旧命令。搜索返回所在轮的问答并标出命中项，长消息可跨页续读。验证中文、表情、补入早期历史、独立压缩及工具记录不占用问答编号。[命令行](../../tests/pt_chat.py) · [查询实现与测试](../../src-tauri/src/library/dialogue.rs)
- [x] 逐页验证来源、目标和设备。未授权、错误设备及失效的游标不能读取。只读查阅不返回侧聊、工具输出或隐藏推理。分支和转换的历史引用限定截止轮次，目标继续产生新记录不影响该范围内的续读。
- [x] 区分展示历史和传给模型的上下文。优先采用可确认的原生压缩结果及原生保留消息，按历史顺序保留后续公开内容。不会另行生成摘要、读取项目规则或扫描账号记忆。上下文超长时保留只读查阅入口。目标支持时，通过既有上传通道传递接续范围内已保存的用户附件。旧审批、原始浏览器画面、隐藏推理及其他对话的查阅结果不作为工具结果转发。[投影测试](../../tests/native-context.test.ts)
- [x] [切回原 Agent](transfer-history.png)按原生绑定核对可用历史，只补上离开期间的变化。验证同名安装、缺首问、相同回复对应不同提问、中间轮次被修改、注入后掉线和回执丢失。无法确认时[保留草稿并提示转换为新对话](transfer-conflict.png)。[接续状态](../../tests/continuation-state.test.ts) · [切换、分支与附件](../../tests/continuation.spec.ts)

## 六种 Agent 的验证范围

| Agent | 本轮核对的内容 |
| --- | --- |
| Codex | 真实 CLI 0.180.0-alpha.5.1 配合本机测试模型，触发原生压缩并匹配摘要，检查手动压缩独立成轮和注入一次。只读抽查指定长对话，65 条压缩记录均匹配，按原生分段与截止位置读取。只保留统计。[原生压缩](../../tests/codex_compaction.py) · [分段与截止](../../tests/codex_history.cjs) · [注入](../../tests/identity.py) |
| Qoder CN | 官方 SDK 1.0.63 读取隔离样本，比较 historical 与 runtime。验证有效父链、废弃分支、摘要和工作区限制。独立中断信号显示「回复已中断」，普通正文引用该句仍保留原文。 |
| Claude Code | 真实 CLI 和 ACP 适配器配合本机模型端点，验证发送、导入和恢复。用隔离 JSONL 样本检查活动父链及压缩边界。[会话测试](../../tests/claude_session.py) |
| OpenCode | 真实 2.6.7 CLI 和本机模型端点，验证 ACP 图片回放。对真实测试库逐字比对公开问答，错误工作区和会话编号均拒绝。以样本验证 keepID 及应保留的工具结果。[会话测试](../../tests/acp_session.py) |
| DeepSeek Harness | 真实 0.4.0-rc.1 CLI 和本机模型端点，验证文字、图片与审批。v4 样本验证压缩覆盖区间、嵌套替换、失败和中断。[会话测试](../../tests/dsh_session.py) |
| Antigravity | 1.6.2 CLI 在隔离环境完成 ACP 初始化和能力读取。公开 transcript 样本验证角色过滤和路径限制。该环境未登录，未取得真实登录态下的压缩会话。 |

原生补充读取与协议测试见 [acp_history.py](../../src-tauri/src/acp_history.py) 和 [native_history.py](../../tests/native_history.py)。厂商只提供部分历史、未公开压缩边界或附件不可用时，无法保证跨 Agent 完整重建原生状态。

## 构建、运行与清理

- [x] 生产构建通过。Vitest 28 个文件共 106 项通过。Rust 常规测试 142 项通过，24 项按环境默认跳过，其中签名网络组件安装单独通过。
- [x] WebKit 和 Chromium 首批定向测试 71 项通过，1 个 WebKit 专属视觉用例在 Chromium 条件跳过。随后切换弹窗 6 项、分支与引用 10 项、输入建议 8 项、控制卡与主题 14 项通过。各批包含复测与临时逐帧检查，未相加作为独立用例数。
- [x] 250 轮对话采样 90 帧。WebKit 帧间隔 P95 为 14 ms，Chromium 为 16.7 ms。两者均无超过 33 ms 的帧，滚动位置保持稳定。[性能场景](../../tests/thread-performance.spec.ts)
- [x] Ubuntu ARM64 隔离环境复现 139,245 字节启动参数触发 E2BIG。改为分块传递后，启动、只读查阅、文件传输、进程复用和两个测试身份的共享通道均通过。该环境已关机保留。
- [x] 本机 macOS arm64 从 0.40.0 正常退出后更新至 0.41.0。校验签名、归档摘要、启动成功回执与实际安装的主程序。保留旧安装包。使用原有本地签名，未做 Apple 公证，未向 GitHub 发布。
- [ ] 未执行六个厂商真实登录账号之间的长对话互转。Antigravity 真实登录态压缩仍待核实。
- [ ] 本轮未在 Windows 实机或 Ubuntu x64 桌面做界面验收。
