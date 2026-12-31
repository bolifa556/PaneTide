# 开发与构建

[首页](../../README.md) · [验收清单](CHECKS.md) · [网络组件](../../network/README.md)

## 在 Mac 上开发

本版发行目标为 macOS 13+、Apple Silicon。需要 Xcode Command Line Tools、Node.js 22.12+ 或 24、npm、Python 3.9+，以及可编译锁定依赖的 Rust stable。网络组件要求 Rust 1.92+。使用仓库内的两个 Cargo.lock 和 package-lock.json。

公开仓库使用 Git 的 SHA-256 对象格式。本版使用 Git 2.54 克隆并验证了发布标签。如果旧客户端无法识别对象格式，请升级 Git，或从 [Release](https://github.com/bolifa556/PaneTide/releases/tag/v0.36.0) 选择 GitHub 提供的 Source code 下载项目源码。

在 APFS 工作区中可以直接运行以下命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

用 `npm run desktop` 启动 Tauri 开发版。开发版可访问当前用户的数据目录，建议使用独立的测试账号。工作区所在卷如果不支持可执行位或符号链接，可以先运行 `python3 scripts/stage.py`，在输出的本机构建目录执行上述命令。编辑源文件后重新同步，正式打包始终在原仓库根目录执行。

## 看哪部分源码

| 任务 | 位置 |
| --- | --- |
| 聊天事件、工作状态、阅读位置及输入 | [Conversation.tsx](../../src/Conversation.tsx)、[chat](../../src/chat) |
| 布局、主题、快捷操作 | [Workspace.tsx](../../src/Workspace.tsx)、[外观偏好](../../src/preferences.ts) |
| Agent 能力、模型、账号展示 | [程序注册表](../../src-tauri/src/agent-registry.json)、[前端选项](../../src/chat/controls.ts)、[缓存](../../src/agentInfo.ts) |
| Codex、ACP 和原生终端 | [Codex 会话](../../src-tauri/src/conversation.cjs)、[ACP](../../src-tauri/src/acp.py)、[进程复用](../../src-tauri/src/acp_pool.py)、[终端](../../src-tauri/src/terminal) |
| SSH 复用和恢复 | [SSH](../../src-tauri/src/ssh.rs)、[通道](../../src-tauri/src/chat_bus.py)、[设备通信](../../src-tauri/src/network) |
| 插件和控制预览 | [命令入口](../../src-tauri/src/panetide_cli.py)、[授权与票据](../../src-tauri/src/bridge/visual.rs)、[浏览器扩展](../../src-tauri/browser) |
| 手动更新 | [个人设置与进度](../../src/AppUpdate.tsx)、[版本与下载](../../src-tauri/src/updater.rs)、[安装助手](../../scripts/install-macos.command) |

新增 Agent 时先声明运行协议和可确认的能力。模型、审批与模式使用原生返回的字段。需要共享进程时先验证每条会话都能可靠地选择自己的 `pt` 工作区。基础主题、组件样式与 Agent 协议分开维护。

## 针对性验证

WebKit 用本机回环页面和测试数据，不登录第三方账号。首次使用需要安装对应浏览器。先执行前面的构建命令。

```sh
npx playwright install webkit
npm run e2e -- tests/reading.spec.ts tests/sessions.spec.ts tests/application-update.spec.ts --project mac-webkit
node tests/studio_protocol.cjs
node tests/conversation_protocol.cjs
python3 tests/tools.py
```

- `tests/signing.py` 使用一次性钥匙串。只有明确传入 `--installed` 才会使用已配置的签名身份签署测试程序。
- `tests/desktop.py` 只控制它创建的临时测试窗口。需在已解锁的桌面会话中运行，并具备相应的 macOS 授权。
- SSH、具体 Agent 和真实服务器检查有各自的前置条件。使用可清理的独立账号和项目，逐项选择所需测试。不要对真实工作区批量运行忽略项。

## 构建发行版

如需自行分发，请使用自己的应用标识、签名和更新地址。仓库中的安装器固定校验 PaneTide 的发行证书，自行构建的应用不能覆盖官方安装。同一发行渠道需要保持证书、标识和 designated requirement 一致。请勿提交签名私钥、钥匙串或本机登录配置。

1. 首次建立独立的本机签名身份时，在自己的构建环境运行 `python3 scripts/sign-macos.py --setup`。安装器中的公有证书 SHA-256 必须与该发行渠道相符。后续打包不会替换已有身份。
2. 在根目录执行 `bash scripts/build-network.sh`。生成独立签名的网络模块、对应源码及依赖声明。模块以压缩资源随桌面版发布。
3. 执行 `bash scripts/build-macos.sh`。脚本同步工作副本、检查版本、构建前后端、测试、签名，并用临时主目录验证安装与重复升级。在 `output/` 生成 ZIP 及 SHA-256 文件。正式包不需要开发工具。
4. 执行 `python3 tests/application_install.py 旧版.zip 新版.zip`。此项使用真实签名和文件替换，模拟最后的系统启动与健康回执。发布前还应在 Mac 上检验一次实际启动。

## 发布与更新约定

- GitHub Release 使用 `v主版本.次版本.修订号` 标签，稳定渠道只读取 `releases/latest`。更新包和首次安装包共用 `PaneTide-版本-macOS-arm64.zip`，同时提供 `.sha256` 文件以及网络组件对应源码和校验文件。
- 只有用户手动检查才发起版本查询。客户端校验发布地址、语义版本、文件长度、GitHub 资产摘要、架构、标识与签名。更新只提取允许的应用资源，执行当前应用内置的安装助手。
- 安装助手先验证并暂存，再等旧进程退出。应用和已启用的网络组件一起更新。收到新版本前端的启动回执后清理临时目录，启动失败则回退。检测失败、下载取消和签名失败均保留原应用。
- 在发布说明里把可读的改动放在前几行，应用提取纯文本展示。版本对比和下载信息来自 GitHub，不需要额外的更新服务。

第三方说明由 [application-notices.py](../../scripts/application-notices.py) 从锁定依赖、[补充许可](../licenses)和网络组件源码包生成。网络组件使用 [EUPL 1.2](../../network/LICENSE)，原生 Agent 和服务另有各自的使用条款。
