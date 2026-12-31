# 0.37.0 验收记录

[首页](../../README.md) · [构建](DEVELOPMENT.md) · [界面图集](../../SCREENS.md)

本轮在 Apple Silicon Mac 上构建 macOS 应用，在 Ubuntu x64 构建便携目录，并使用隔离的 Windows 和 Ubuntu 图形桌面测试。下表记录开发过程中和发布候选包上实际完成的检查。三个平台共用前端，标题栏、字体、通知和桌面权限由宿主系统提供。

## 桌面与连接

| 环境 | 观察结果 |
| --- | --- |
| Windows 10 22H2 x64，19045 | [系统缺少 WebView2 时从本地包首次启动](review/windows-10-start.png)。关闭窗口再启动保留草稿、原进程、SSH 和远端 Agent。退出托盘后连接释放。换到新解压目录仍可恢复关机前的草稿。 |
| Windows 11 x64，26100 | 使用系统 WebView2。通过[切换工作模式](review/windows-11-mode.png)、模型面板、单次[终端授权](review/windows-11-approval.png)、系统通知和点击返回。拒绝入站防火墙授权后，本机 OpenCode 仍可收发。 |
| Ubuntu Desktop 24.04 x64，X11 | 系统文件管理器解压、双击、[设备管理](review/ubuntu-24-devices.png)、网络增强和电脑控制安装。验证同一实例唤醒，在含空格和中文的路径中启动。 |
| Ubuntu Desktop 26.04 x64，Wayland | [个人设置](review/ubuntu-26-personal.png)、系统钥匙环、新版 OpenSSH 指纹核对、真实 SSH 登录和 OpenCode 消息收发。关闭窗口后点击 GNOME 通知返回对应聊天。再次启动仍能看到[未发送草稿](review/ubuntu-26-reopen.png)。 |
| macOS arm64 | 校验应用与随包网络组件签名、应用标识、发行证书和启动版本。用旧版与新版更新助手分别模拟 0.36.0 升级，错误版本、签名错误、未启动和未回执四种情况均保留旧版。 |

## 关键链路

- [x] 用受控时钟跨过 3 小时和 72 小时边界。WebKit、Chromium 均通过。检查了可见页面、待审批、排队消息、子代理和普通空闲会话。单独验证冷正文恢复和 Unicode 文本。
- [x] Windows 和 Ubuntu 使用真正的系统 OpenSSH 客户端连接隔离服务器。首次确认与拒绝、密码验证、SSH 通道复用、会话占用提示和跨设备同名用户历史可见性均做过检查。旧版和新版 OpenSSH 的指纹提示分别解析。
- [x] 在临时工作区执行 `pt list`、`pt 'pwd'` 和获准的跨设备命令。双向复制带空格和中文路径的文件，校验 32,777 字节的内容一致。
- [x] Windows 下用校验过的上游程序包验证 Codex、Antigravity、Qoder、DeepSeek Harness、OpenCode 和 Claude Code 安装及版本读取。Codex App Server 完成模型列表握手。OpenCode 以官方程序接入隔离的测试模型端点，覆盖本地与 SSH 收发。未进行六个厂商账号的真实付费推理。
- [x] Windows 和 Ubuntu 上的浏览器控制使用 Chrome for Testing，验证扩展与原生主机的连接、读写、点击、上传下载、截图、暂停、撤销与重连。电脑控制在 Windows 记事本和 Ubuntu 文本编辑器上验证控件读取、输入和恢复，Wayland 通过系统选择器完成[单窗口截图](review/ubuntu-26-capture.png)。
- [x] 便携版在隔离目录中验证应用替换、启动回执、回退及额外文件保护。Windows 和 Ubuntu 实际卸载都遇到[目录中有用户文件](review/ubuntu-26-removal.png)时停止。移出测试文件后，应用进入回收站，默认保留账号数据。
- [x] 81 项前端单测通过。常规 Rust 测试在 macOS 通过 123 项，Ubuntu 通过 124 项。macOS 额外执行签名网络组件安装测试。WebKit 与 Chromium 的手动更新交互共 8 项通过，包含五种主题下的弹窗边界。

## 范围

系统测试覆盖所列的桌面版本及隔离网络。系统级安全提示、Wayland 窗口控制能力、上游 Agent 的选项与授权均可能因设备而异。时间边界使用模拟时钟。恢复能力不涉及让同一条命令自动重发。
