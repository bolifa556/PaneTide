# PaneTide 0.38.0 验收记录

[首页](../../README.md) · [构建说明](DEVELOPMENT.md) · [界面图集](../../SCREENS.md) · [上版记录](../0.37/CHECKS.md)

本轮集中复查启动、退出、恢复、安装与错误提示。测试使用隔离账户、临时目录和模拟故障。旧版已通过的多设备和厂商功能没有逐项重跑。

## 窗口和草稿

- [x] 对照两张 macOS 参考图，Windows 和 Ubuntu 使用[左上角三色按钮](review/window-idle.png)，[悬停时整组显示符号](review/window-hover.png)。三圆直径 14 像素，圆心间距 23 像素，点击范围 22 × 22 像素。登录页、深色主题和[折叠侧栏](review/window-collapsed.png)均检查过定位。Mac 继续使用系统按钮。从本机正式包的辅助功能接口确认三个原生按钮存在，单个会话的「对话操作」保留，没有「移出面板」按钮。
- [x] [单面板和侧聊](review/header-single.png)隐藏右上角的移出按钮，[分屏](review/header-split.png)保留。新建、发送、移出至只剩一个面板、临时放大和还原均检查过。标题菜单仍可移出最后一个面板，撤销后草稿与运行中的对话保持原状。

- [x] Mac 登录页、工作台和[启动错误页](review/launch-error.png)各自就绪后显示，不等待 SSH、Agent 或 GitHub。数据目录不可用时可以重试。
- [x] 在 Mac 调整到 990 × 678 后，重新打开保持上次尺寸。断开原显示器时用工作区域重新定位。后台 SSH 请求或服务器列表锁被占用时，退出清理有时限。
- [x] Ubuntu 24.04 x64 在隔离图形桌面上打开[登录页](review/ubuntu-final.png)。关闭窗口后从托盘或再次启动均可唤回同一进程。绿色按钮[最大化至 1440 × 960](review/ubuntu-max.png)后恢复到 984 × 680。黄色按钮进入系统最小化状态。移除系统标题栏后，拖动和边缘缩放可用。[冷启动](review/ubuntu-restored.png)恢复原窗口和页面。[应用更新](review/ubuntu-settings.png)只显示一处结果。
- [x] 写入失败时保留编辑器。模拟磁盘写满，再次尝试退出时无需输入新文字也会重试。重启后草稿可见，尚未提交的消息和附件不自动发送。
- [x] [空对话](review/restore-empty.png)和[已有消息](review/history-loading.png)恢复时都显示历史时钟图标与「正在恢复对话…」。WebKit 和 Chromium 中恢复过程保留输入和焦点所在的编辑器。新对话发送后显示用户消息和启动状态。[通信中断](review/transport-details.png)保留已显示的记录和输入框。

## 服务器额度

- [x] [模拟慢速刷新](review/quota-login.png)时，登录后直接显示 35 分钟前的周额度。已经重置的 5 小时额度隐藏，查询完成后两个周期原位更新。服务端记录已有四分钟时，客户端只等剩余一分钟再查询。侧栏、设置和聊天中的实时回报共用当前登录账号的缓存。
- [x] [隔离脚本测试](../../tests/quota.py)中，六个并发请求只启动一次模拟查询。独占写锁期间仍能读取上一次完整结果。检查了旧版共享服务、查询不完整、切换账号、损坏缓存和符号链接。服务器连接摘要不在本机保存额度百分比。

## 显示组件

- [x] 检查自选位置、系统 WebView2、程序目录、旧版缓存及无可用组件的分支。普通启动不联网检查版本，安装器独立于 WebView2。
- [x] 微软 x64 固定版 159.0.4402.78 的 437,108,272 字节 CAB 通过 SHA-256 和解压后 258 个文件的清单核对。验证中断、续传范围、短响应、校验失败、取消、目录冲突、原文件保护和替换回退。
- [x] 使用实际 WinForms 控件在 Mono 测试环境检查 100% 和 150% 缩放。下表为控件截图，故障和进度由测试注入。

本轮 Windows 验证覆盖交叉构建、包内文件、签名、安装逻辑和界面组件。Windows 10 和 11 的原生启动、系统 WebView2 调用及窗口操作仍待实机确认。

| 界面 | 浅色 | 深色 | 晨雾 | 星云 | 潮汐 |
| --- | --- | --- | --- | --- | --- |
| 安装位置 | [浅色](review/setup-light.png) | [深色](review/setup-dark.png) | [晨雾](review/setup-mist.png) | [星云](review/setup-nebula.png) | [潮汐](review/setup-ocean.png) |
| 错误详情 | [浅色](review/details-light.png) | [深色](review/details-dark.png) | [晨雾](review/details-mist.png) | [星云](review/details-nebula.png) | [潮汐](review/details-ocean.png) |

[选择文件夹](review/setup-folder.png) · [下载进度](review/setup-progress.png) · [无写入权限](review/setup-access.png) · [网络中断](review/setup-failure.png) · [修复组件](review/setup-repair.png)

## 错误与插件

- [x] 对照[密码错误](review/password-error.png)、[无效 SSH 地址](review/address-invalid.png)、[设备连接失败](review/offline-server.png)、[通道用尽](review/ssh-limits.png)、[窄面板恢复失败](review/agent-error-narrow.png)和[删除失败](review/delete-retry.png)，错误留在对应操作旁。
- [x] [Agent 下载失败](review/download-failure.png)和[插件安装失败](review/plugin-install-error.png)保留重试入口。展开和复制使用相同的脱敏结果。测试覆盖常见密钥、密码、令牌、Cookie、认证头和链接参数。
- [x] Mac 原生 WebKit 验证[终端插件](review/mac-terminal.png)安装、授权、失败、停止及移除，卸载应用的确认页取消后恢复操作。
- [x] Edge 和 Chromium 在临时配置下完成扩展连接、共享、[暂停验证](review/browser-paused.png)、读写、文件传输、重连和撤销。额外测试旧服务回调晚于重启结束，确认不会删除新连接。

## 性能观测

在 Apple Silicon Mac 的独立测试副本里，从启动进程到原生窗口显示，已登录工作台约 300–315 毫秒。新编译的测试副本首次显示登录页有一次为 3.69 秒，随后使用三个空白目录测得 284–293 毫秒。唤回约 4–10 毫秒，空闲退出约 46–97 毫秒。时间包含本机调度波动，窗口显示时刻与屏幕完成绘制存在差别。正式程序不带测试计时器。

Ubuntu 使用 Apple Silicon 上的 x64 转译环境、X11 和软件渲染。无图形渲染节点时，启动采样直接出现登录内容。虚拟化条件与实体电脑不同，耗时不能直接横向比较。

## 更新和发布

- [x] 手动检查、取消下载、失败重试、任务确认、[已是最新版](review/current.png)及再次检查，使用 Chromium 与 WebKit 验证。
- [x] 使用签名的 macOS 0.37.0 和 0.38.0 包，在隔离目录验证版本不符、签名损坏、无法启动、无启动回执时保留或恢复旧程序。模拟正常回执后完成升级。
- [x] 便携更新测试覆盖升级、回退、异常路径与自有文件保留。程序目录中的独立 WebView2 安装在升级和回退后均保留。
- [x] 网络增强 1.1.0 复用上版原始组件，逐平台比对签名清单，避免已有用户因二进制摘要变化重新安装插件。
- [x] 最终 ZIP 的 SHA-256 与各自的校验文件一致。Windows x64 和 Linux x64 清单使用前一版的发行公钥复验，逐个核对内容摘要和 Ubuntu 执行权限。macOS 应用和解压副本均通过签名校验。
