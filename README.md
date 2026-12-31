# PaneTide

把本机、其他个人设备和 SSH 服务器上的编程 Agent 放进同一个工作台。你可以在左边检查本机改动，右边让服务器跑测试，再开一条侧聊核对结果。每个面板独立保留草稿、进度和阅读位置。

## 下载 0.37.0

| 系统 | 下载 ZIP | 解压后打开 |
| --- | --- | --- |
| macOS 13 及以上，Apple Silicon | [macOS arm64](https://github.com/bolifa556/PaneTide/releases/download/v0.37.0/PaneTide-0.37.0-macOS-arm64.zip) | `PaneTide.app` |
| Windows 10 22H2、Windows 11，x64 | [Windows x64](https://github.com/bolifa556/PaneTide/releases/download/v0.37.0/PaneTide-0.37.0-Windows-x64.zip) | `PaneTide/PaneTide.exe` |
| Ubuntu Desktop 24.04、26.04，x64 | [Linux x64](https://github.com/bolifa556/PaneTide/releases/download/v0.37.0/PaneTide-0.37.0-Linux-x64.zip) | `PaneTide/PaneTide` |

[发布说明与 SHA-256 校验文件](https://github.com/bolifa556/PaneTide/releases/tag/v0.37.0) · [界面图集](SCREENS.md) · [连接指南](CONNECTION.md)

将整个压缩包解压到有写入权限的本地目录。移动时保留完整文件夹，应用数据随系统账号保存。请从本仓库的 Release 下载，核对校验值并保留系统安全保护。

- **macOS** 可将应用拖到 `~/Applications`。应用使用固定的本机签名身份，尚未通过 Apple Developer ID 签名和公证。首次打开时系统可能提示来源或阻止运行。
- **Windows** 优先使用系统 WebView2。缺少它的电脑首次启动时会自动解压随包组件，需额外的磁盘空间。系统可能显示 SmartScreen 提示。连接服务器需要系统的 OpenSSH 客户端。
- **Ubuntu** 适用于标准 GNOME 桌面。建议使用系统文件管理器解压，若执行权限丢失，请在应用目录执行 `chmod +x PaneTide runtime/node/node runtime/bin/curl`。精简安装可能缺少 WebKitGTK 4.1 等桌面组件。

![浅色工作台，主聊天整理发布清单，侧边聊天等待确认一条命令](docs/0.36/review/workspace-light.png)

## 从第一条对话开始

1. **登录本机。** 首次输入用户名和密码会创建本机账户。打开「设备管理」，选择本机或添加 SSH 服务器。
2. **添加 Agent。** 进入「添加 Agent」，点相应行的「添加」。已登录过的程序可选「使用已安装的应用」，选择应用或所在目录。也可以选「下载并授权」，按厂商提示完成登录。
3. **发送问题。** 在「新建对话」右侧选择程序，可用星标设为默认。新页面先保存草稿，首次发送时才启动会话。新建项目时可以单独选择工作区。

## 工作台能做什么

| 场景 | 用法 |
| --- | --- |
| 同时处理多个任务 | 拖动聊天到面板边缘分屏。打开工作布局可以调整排列、临时放大、恢复布局或移出面板。 |
| 读长回复 | 向上滚动就暂停跟随。拖动分割线时尽量保持正在阅读的段落。点击底部提示回到最新消息。 |
| 追踪进度 | 启动、思考、工具、审批和重连显示在对应回复处。完成后展开摘要查看命令输出及文件差异。 |
| 继续提问 | 支持引导时直接追加，其他程序将消息放进输入框上方的队列。支持侧聊时可以把队列条目移到侧聊草稿。 |
| 说明截图 | 点开输入框里的图片，画框、编号并写说明。发送时才生成标注副本，原图不变。 |
| 跨设备工作 | Agent 可以和项目目录位于不同设备。用 `pt` 访问绑定工作区、指定设备或复制文件。[查看示例](CONNECTION.md#在不同设备上工作) |

[深色](docs/0.36/review/workspace-dark.png) · [晨雾](docs/0.36/review/workspace-mist.png) · [星云](docs/0.36/review/workspace-nebula.png) · [潮汐](docs/0.36/review/workspace-ocean.png)

## 支持的 Agent

| Agent | 接入方式 | 使用说明 |
| --- | --- | --- |
| Codex | 官方 App Server | 可以关联 Desktop 随附的可执行程序或独立 CLI。支持侧聊、子代理和个人设备原生历史同步。 |
| Antigravity | ACP | 同一登录和运行环境下可以复用进程，保留独立对话。 |
| Qoder | ACP | 每条对话独立运行，使用同一 SSH 连接。 |
| DeepSeek Harness | ACP | 使用所选设备上的登录环境和会话标识。 |
| OpenCode | ACP | 能确认会话和工作区映射时复用进程，其他情况独立运行。 |
| Claude Code | 原生终端 | 直接使用 CLI 提供的交互。 |

模型、思考强度、工作模式、审批、图片、额度和历史能力取决于具体程序、版本及厂商账号。各 Agent 需要自己的授权。安装 PaneTide 不包含模型订阅。更换程序时可移除登记后重新添加，原程序及登录保留。

## 快捷操作

| 操作 | macOS | Windows 和 Ubuntu |
| --- | --- | --- |
| 新建对话 | ⌘N | Ctrl+Shift+N |
| 搜索聊天、项目或设备，输入 `>` 查找操作 | ⌘K | Ctrl+Shift+K |
| 在当前聊天中查找 | ⌘F | Ctrl+F |
| 跳到下一条需要处理的对话 | ⌘⇧J | Ctrl+Shift+J |
| 在主聊天和侧聊间切换输入焦点 | ⌘⌥1 / 2 | Ctrl+Alt+1 / 2 |
| 紧急停止电脑控制 | ⌘⇧Esc | 控制提示或托盘菜单 |

## 连接、权限与数据

- **插件按需安装。** 终端、浏览器和电脑控制在被操作的设备上授权。控制卡片按操作刷新，隐藏后暂停预览。截图、前台键鼠和具体应用的权限分开管理。
- **远程工作。** 关闭窗口后任务可继续运行。隐藏聊天的界面通常保留 3 小时，可恢复的会话在后台连续空闲 72 小时后释放。工作中或等待审批的会话会继续保留。[查看保活规则](CONNECTION.md#连接和进程的生命周期)。网络增强、公共中继均可选。[了解传输方式](network/README.md)
- **数据位置。** 本机应用资料在 `~/.panetide/desktop`。服务器的用户资料在当前 SSH 账号的 `~/.panetide/users/` 下。原生记录和工作文件保留在各自设备上。本机保留草稿和近期对话文本预览，发送内容仍由所选 Agent 处理。
- **权限继承。** 同一 Agent 的新聊天会沿用最近新建聊天的配置，跨工作区也可能继承完全访问权限。发送前请核对执行设备、目录和权限。已有聊天保留自己的配置。

## 常见问题

**切到另一台电脑后，怎样继续工作？**

使用相同的 PaneTide 用户名，连接相同的服务器账户或已关联的个人设备。可见的历史取决于原生 Agent 的恢复能力。用户名用于归类，共用同一系统账户不提供严格的文件隔离。

**删除聊天会删除原生记录吗？**

默认移除 PaneTide 记录。程序支持删除原生历史时，可以另行勾选。原生删除失败会保留记录并提示原因。项目文件由用户管理。

**怎样检查更新或卸载？**

在「个人设置 → 应用」手动检查 GitHub 正式版。确认后下载和验证安装包，重启前会提醒仍在运行的任务。手动升级时先从应用菜单或托盘退出旧版，再替换完整应用。卸载入口也在这里，设备端清理见「设备管理 → 数据与存储」。

## 开发资料

[三平台构建](docs/0.37/DEVELOPMENT.md) · [本版验收](docs/0.37/CHECKS.md) · [网络组件及许可](network/README.md) · [界面组件许可](docs/shadcn-LICENSE.md) · [WebSocket 客户端许可](docs/ws-LICENSE.md) · [图标许可](public/agents/LICENSE.txt)

PaneTide 是独立项目。文中产品名称、图标和商标归各自权利人所有。
