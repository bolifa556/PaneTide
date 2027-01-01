# PaneTide 工作台

[首页](README.md) · [设备与连接](CONNECTION.md) · [0.38 验收记录](docs/0.38/CHECKS.md)

## 0.41.4 外观与分屏

外观页取自 macOS 原生 WebKit 测试窗口，使用临时账户和固定示例。悬停时只有顶部预览变化，点击后应用。用户选定的背景会随主题切换保留。

| 浅色 | 深色 |
| --- | --- |
| ![浅色外观设置](docs/0.41.4/review/appearance-gpt-light.png) | ![深色外观设置](docs/0.41.4/review/appearance-gpt-dark.png) |

[晨雾](docs/0.41.4/review/appearance-dawn.png) · [星云](docs/0.41.4/review/appearance-nebula.png) · [潮汐](docs/0.41.4/review/appearance-ocean.png)

下图使用 Windows 键位和示例数据，在 780 像素宽的 WebKit 窗口中演示分屏菜单。macOS 按住 ⌘ 显示快捷键。

| 默认状态 | 按住 Ctrl |
| --- | --- |
| ![隐藏快捷键时菜单收窄](docs/0.41.4/review/split-windows.png) | ![按住 Ctrl 后显示快捷键](docs/0.41.4/review/split-windows-held.png) |

[设备管理中的同步服务器](docs/0.41.4/review/peer-sync-server.png) 使用示例主机。SSH 用户名和工作目录来自服务器登记。

## 0.38.0 启动与提示

| Windows 和 Ubuntu · 默认 | 鼠标悬停 |
| --- | --- |
| ![窗口按钮](docs/0.38/review/window-idle.png) | ![悬停在窗口按钮上](docs/0.38/review/window-hover.png) |

Mac 沿用系统窗口按钮。三个平台都在[分屏](docs/0.38/review/header-split.png)时显示移出面板的叉号，[只有一个面板](docs/0.38/review/header-single.png)时隐藏。

[恢复对话](docs/0.38/review/restore-empty.png) · [网络中断时保留输入](docs/0.38/review/transport-details.png) · [安装插件失败](docs/0.38/review/plugin-install-error.png) · [Ubuntu 重新打开工作台](docs/0.38/review/ubuntu-restored.png)

以下是同一组 WinForms 控件的界面测试截图。在已有可用 WebView2 的 Windows 设备上，通常不会看到安装窗口。

| 缺少显示组件 | 安装过程 |
| --- | --- |
| [![选择 WebView2 安装位置](docs/0.38/review/setup-light.png)](docs/0.38/review/setup-light.png) | [![查看下载进度](docs/0.38/review/setup-progress.png)](docs/0.38/review/setup-progress.png) |

| 浅色 · 展开错误详情 | 深色 · 展开错误详情 |
| --- | --- |
| ![浅色](docs/0.38/review/details-light.png) | ![深色](docs/0.38/review/details-dark.png) |

[晨雾](docs/0.38/review/details-mist.png) · [星云](docs/0.38/review/details-nebula.png) · [潮汐](docs/0.38/review/details-ocean.png)

## 0.37.0 桌面实测

以下图片来自隔离的 Windows 和 Ubuntu 桌面。测试用户、工作区和模型端点均为临时创建。

| Windows 11 · OpenCode 工作模式 | Ubuntu 26.04 · 个人设置 |
| --- | --- |
| [![选择工作模式](docs/0.37/review/windows-11-mode.png)](docs/0.37/review/windows-11-mode.png) | [![个人设置](docs/0.37/review/ubuntu-26-personal.png)](docs/0.37/review/ubuntu-26-personal.png) |

[Windows 10 首次启动](docs/0.37/review/windows-10-start.png) · [Windows 11 单次终端授权](docs/0.37/review/windows-11-approval.png) · [Ubuntu 24.04 设备管理](docs/0.37/review/ubuntu-24-devices.png) · [Ubuntu 26.04 重开草稿](docs/0.37/review/ubuntu-26-reopen.png) · [Wayland 单窗口截图](docs/0.37/review/ubuntu-26-capture.png)

## 工作台与交互示例

下面的图片来自 0.36.0 的 WebKit 界面，使用示例项目、模拟 Agent 事件和示例版本数据。图中的账号、额度、网页画面与可用更新仅用于演示。

## 在一条对话内分工

主聊天保留发布检查结果，右边的侧聊单独处理验证命令。每边都有自己的输入框和草稿。侧聊只属于它所在的对话。

![主聊天与侧边聊天并列，右边等待确认](docs/0.36/review/workspace-light.png)

## 布局与外观

| 主题 | 主聊与侧聊 | 个人设置 | 更新确认 |
| --- | --- | --- | --- |
| 浅色 | [工作台](docs/0.36/review/workspace-light.png) | [检查更新](docs/0.36/review/update-row-light.png) | [确认窗口](docs/0.36/review/update-light.png) |
| 深色 | [工作台](docs/0.36/review/workspace-dark.png) | [检查更新](docs/0.36/review/update-row-dark.png) | [确认窗口](docs/0.36/review/update-dark.png) |
| 晨雾 | [工作台](docs/0.36/review/workspace-mist.png) | [检查更新](docs/0.36/review/update-row-mist.png) | [确认窗口](docs/0.36/review/update-mist.png) |
| 星云 | [工作台](docs/0.36/review/workspace-nebula.png) | [检查更新](docs/0.36/review/update-row-nebula.png) | [确认窗口](docs/0.36/review/update-nebula.png) |
| 潮汐 | [工作台](docs/0.36/review/workspace-ocean.png) | [检查更新](docs/0.36/review/update-row-ocean.png) | [确认窗口](docs/0.36/review/update-ocean.png) |

[从侧栏改变布局](docs/0.36/review/layout.png) · [查看窄面板里的模型与思考强度](docs/0.36/review/model.png)

![星云主题的工作台和待确认命令](docs/0.36/review/workspace-nebula.png)

## 输入与阅读

| 操作 | 界面示例 |
| --- | --- |
| 写长消息 | [展开输入框，保留已选文字](docs/0.36/review/editor-expanded.png) |
| 指出截图中的位置 | [画框、编号和添加说明](docs/0.36/review/annotations.png) |
| 查找命令或代码 | [在聊天内按类型筛选](docs/0.36/review/find-scope.png) |
| 快速切换或复制 | [打开命令面板，输入 `>`](docs/0.36/review/command-palette.png) |
| 核对工具结果 | [按文件汇总本轮差异](docs/0.36/review/changes.png) |
| 处理连接问题 | [在回复位置查看阶段、原因及重试入口](docs/0.36/review/recovery-detail.png) |

## 观察插件操作

预览显示最近一次获准的操作。画面可放大，也可以暂停预览或停止任务。只有能确认操作位置时才会显示光标。

| 浏览器控制 | 电脑控制 |
| --- | --- |
| ![浏览器预览](docs/0.36/review/browser-card.png) | ![授权窗口预览](docs/0.36/review/desktop-card.png) |

[操作结束后的收纳效果](docs/0.36/review/browser-finished.png)

## 检查更新

在个人设置中手动检查。前台确认更新后会校验签名，存在未完成任务时再次提示。切到后台下载后需要手动重启。

[下载进度](docs/0.36/review/update-progress.png) · [仍有任务](docs/0.36/review/update-busy.png) · [已经是最新版](docs/0.36/review/update-current.png) · [网络不可用](docs/0.36/review/update-offline.png) · [更新被拒绝](docs/0.36/review/update-rejected.png)
