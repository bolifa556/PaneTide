# PaneTide 0.36.0 验收清单

[界面与五套主题](../../SCREENS.md) · [构建与测试说明](DEVELOPMENT.md) · [连接指南](../../CONNECTION.md)

本版在一台 Apple Silicon Mac 上验证。服务器检查使用 SSH，个人设备间的测试使用隔离的回环节点。截图使用 WebKit 示例数据，避免公开设备、账户和实际对话。勾选表示已在注明的环境下验证。

## 会话与连接

- [x] 换聊天、进入设置、移出面板及关窗后保留进程。隐藏视图释放后仍能恢复草稿和位置。手动断连保留已关闭状态。[会话](../../tests/sessions.spec.ts) · [阅读与内存压力](../../tests/reading.spec.ts)
- [x] 退出时回收本次启动的 SSH 主连接和终端。实测按所有者与通道编号收回测试 tmux，保留两个替代会话。[退出处理](../../src-tauri/src/main.rs) · [终端释放](../../src-tauri/src/terminal/release.py)
- [x] 单条结构化 SSH 通道、多个会话、慢读者、游标恢复及重复提交保护。真实远程 Antigravity 在等待审批时断开测试连接，恢复后命令只执行一次。[通道测试](../../tests/chat_bus.py)
- [x] 回环 SSH 双重验证。一次登录供两个 Agent 实例、草稿菜单及另一个设备的会话使用。移除单个实例后其余实例仍可用。[SSH 夹具](../../tests/ssh_otp.py) · [设备间转接](../../src-tauri/src/network/tests.rs)
- [x] 远端真实 Codex、Antigravity、Qoder 完成任务，清理测试项目与对话。Antigravity 同环境双会话使用各自的 `pt` 工作区，Qoder 独立进程。验证原生删除和拒绝删除。[删除](../../tests/acp_delete.py)
- [x] DeepSeek Harness 和 OpenCode 用真实程序及本机模拟模型服务验证双会话、工具路由和退出回收。未验证两者的线上模型服务。[进程复用](../../tests/acp_pool.py)
- [x] 设备管理复用已取得的程序与登录信息，用户或安装变化后失效。离线预览排除图片、工具输出和审批。原生回放优先，无回合号的回复仍和问题归组，重复答案不匹配原问题。[程序信息](../../tests/program-cache.test.ts) · [预览](../../tests/recent.test.ts)

## 聊天与输入

- [x] 对照主聊天、侧聊、宽屏和窄分屏。正文与输入框对齐，左侧可用空间少于 48 像素时隐藏历史导航，保留跳到底部入口。[布局](review/layout.png) · [模型与思考强度](review/model.png)
- [x] 首次发送、思考与重连的状态区域位置一致。连续工作结束收起，手动展开和搜索定位可用。五种主题分别核对模型菜单、粒子、权限、工作状态及减少动态效果。[重连](review/recovery-detail.png) · [用例](../../tests/studio.spec.ts)
- [x] WebKit 缩窄面板时阅读段落偏移小于 2 像素，手动上滚 26 像素后追加输出不抢回底部。滚轮事件和高精度输入使用不同路径。[锚点测试](../../tests/reading.spec.ts)
- [x] WebKit 本轮基准中，250 个回合、流式代码、长回答、双分屏的采样帧间隔 P95 分别为 14、13、13、14 毫秒。该记录只描述本次测试环境。[测量方法](../../tests/thread-performance.spec.ts)
- [x] 三次文件编辑合并为两个文件，核对 +4 和 −2，差异按路径展开。[文件变更](review/changes.png)
- [x] 扩大输入框保留原编辑器、选区与撤销记录。两处截图标注在重载后仍可编辑，核对上传图片像素、说明及原图。排队消息可转入侧聊草稿且不会立即发送。[编辑](review/editor-expanded.png) · [图片标注](review/annotations.png)
- [x] 分类查找、命令面板、手动未读和侧聊提醒。⌘⌥1 和 ⌘⌥2 切换焦点，⌘⇧J 定位隐藏审批。复制对话与代码块按当前面板取值。[分类查找](review/find-scope.png) · [命令面板](review/command-palette.png)

### 发布副本的补充检查

- [x] 用异常格式的文件差异和工具提问分别触发局部错误。旧消息、未发送文字和连接都保留，修复差异后可原地重新显示。整轮文字回退排除工具参数和内部提示。
- [x] 长命令输出滚出可见范围时解除渲染、保留实测高度。回到原处时恢复内容和编辑区草稿。
- [x] 原生同步首次查询失败可立即重试，成功后再次折叠展开没有额外查询。

## 插件

- [x] Edge 与 Chromium 使用隔离资料验证扩展、真实 Native Messaging、网页控件坐标、预览、页面切换、敏感字段拒绝与撤销授权。[浏览器测试](../../tests/browser.mjs)
- [x] WebKit 模拟控制事件，验证错误频道丢弃、旧帧保留、放大、暂停、接管和收纳。应用切换后旧操作迟到不抢回卡片。新普通命令开始时旧卡片收起。[网页](review/browser-card.png) · [窗口](review/desktop-card.png) · [结束状态](review/browser-finished.png)
- [x] 预览票据与观看方、对话及操作绑定。单次使用、过期失效、跨设备回传元数据并在本机绑定原画面均通过。[授权测试](../../src-tauri/src/bridge/visual.rs)
- [x] macOS 窗口坐标转换和锁屏拒绝。锁屏下未读取窗口。[几何测试](../../tests/desktop_geometry.m)
- [x] 已解锁的 macOS 桌面，使用独立临时应用验证最小化与还原、控件读取、填写、点击、旧控件拒绝和受保护字段接管。整窗 460 × 280、局部 300 × 130 像素，缩放与操作定位均正确。[窗口测试](../../tests/desktop.py)

## 手动更新和发布

- [x] 检查更新、后台下载、取消、重试、签名拒绝和运行中任务提醒。切换设置页面保留进度。[用例](../../tests/application-update.spec.ts) · [进度](review/update-progress.png) · [确认](review/update-busy.png) · [失败](review/update-rejected.png)
- [x] 版本比较、平台匹配、安装包地址、SHA-256、长度及限定解压路径检查。[更新逻辑和单元测试](../../src-tauri/src/updater.rs)
- [x] 0.35.0 → 0.36.0 真实签名包隔离覆盖。错误版本、错误签名、启动失败、没有回执和成功共五种情形通过。此测试模拟最后的启动及回执。[安装器测试](../../tests/application_install.py)
- [x] 在一次性钥匙串中分别以测试证书及正式发行证书验证跨版本读取和不同签名拒绝。应用标识与签名要求和 0.35.0 一致。[签名测试](../../tests/signing.py)
- [x] 前端单元测试 78 项通过，Rust 默认测试 117 项通过、24 项按前置条件跳过。另行验证签名网络组件安装、SSH 双重验证。网络组件 3 项测试通过。公开快照独立安装锁定依赖，重新构建前端并执行上述默认单元测试。
- [x] ZIP 解包、应用深度签名验证、模块篡改拒绝及多账户升级。已安装组件的两个配置保留，未安装的配置不新增组件。核对公开快照、图片与安装包内容。[组件检查](../../tests/network_package.py)
- [x] [正式 Release](https://github.com/bolifa556/PaneTide/releases/tag/v0.36.0) 在 GitHub 标为 Latest。匿名请求 [releases/latest](https://api.github.com/repos/bolifa556/PaneTide/releases/latest) 后重新下载 4 个附件。文件长度、GitHub 摘要、本地校验文件一致。再次验证安装器、网络组件和应用签名，下载的主程序与本机已安装程序逐字节一致。
- [x] 本机 0.35.0 已退出。用本版的安装助手和正式 ZIP 原位替换至 0.36.0，确认系统启动、前端健康回执、程序字节和签名要求一致、暂存目录已清理。旧版没有应用内更新按钮，本次在安装助手外部发起。
- [x] 从 GitHub 重新克隆发布标签，核对 525 个公开文件与本地发布清单一致。旧工作区的 Git 历史未上传。
- [x] 在实际安装的 0.36.0 中进入「个人设置 → 应用 → 检查更新」，界面由「正在检查」切换到「当前已经是最新版本」。[示例界面](review/update-current.png)
- [x] 原有终端控制仍处于已就绪状态。该 Mac 的 PaneTide 此前未安装浏览器与电脑控制插件，本次保留原设置。扩展和系统窗口在隔离测试中验证，未验证其他机器已有的系统授权在升级后的保留情况。

### 安装包校验

| 文件 | SHA-256 |
| --- | --- |
| `PaneTide-0.36.0-macOS-arm64.zip` | `ee8bab98b2db86da7c7fee4d0f4a5f888903dbeb620a5309af859dfd7432cba5` |
| `PaneTide-Network-1.1.0-macOS-arm64.source.zip` | `bffe3db38016eafde7b5e41052cf4412444c4062ab25956f09ed547c2c3f1a47` |

同一签名有助于保留既有授权。当前签名未经过 Apple 公证，不能保证所有 macOS 版本都不会提示重新授权。
