# 三平台构建

[首页](../../README.md) · [本版验收](CHECKS.md) · [连接与保活](../../CONNECTION.md) · [上一版架构导航](../0.36/DEVELOPMENT.md)

前端共用一套 React、TypeScript 和 CSS。应用外壳使用 Tauri 2。系统密钥库、桌面控制、通知、应用更新及 Windows SSH 通道等适配放在 [platform](../../src-tauri/src/platform)。会话的显示资源和传输生命周期分别由 [retention.ts](../../src/chat/retention.ts) 与 [Conversation.tsx](../../src/Conversation.tsx) 协调。

本版发布使用 Node.js 24、Rust 1.101、Python 3 和仓库内的依赖锁。首次构建需要联网下载依赖。请使用自己的签名身份、应用标识、更新来源和测试配置。仓库只包含发行公钥及证书摘要。

## 前端与测试

在支持执行权限和符号链接的文件系统上运行。Mac 项目在外置磁盘上时，可以先执行 `python3 scripts/stage.py`，再进入输出的工作目录。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
python3 tests/portable_update.py
```

需要界面回归时，可用 Playwright 安装 WebKit 与 Chromium 后运行 `npm run e2e -- tests/sessions.spec.ts tests/application-update.spec.ts`。涉及实际设备或厂商授权的测试需要自己的隔离环境。仓库不提供任何登录凭据。

## Windows x64 和 Ubuntu Desktop x64

两者均在 Ubuntu 24.04 x64 构建。准备 Rust 及对应目标、Node.js、Python 3、C/C++ 工具链、pkg-config、curl、unzip 和 Tauri 2 的 Linux 桌面开发依赖，包括 WebKitGTK 4.1、GTK 3、libsecret、Ayatana AppIndicator、librsvg 和 OpenSSL。编译 Windows 版本还需要 MinGW-w64 x64、Mono 的 `mcs` 和 Rust 工具链自带的 `rust-lld`。

```sh
rustup target add x86_64-pc-windows-gnu
bash scripts/build-portable.sh Linux-x64 output/linux
bash scripts/build-portable.sh Windows-x64 output/windows
```

脚本将依赖下载到用户缓存，也可用 `PANETIDE_TOOLS` 指定位置。每个目标使用独立的空输出目录，按顺序构建。SHA-256 固定值在 [package-portable.py](../../scripts/package-portable.py)。Windows 依赖包括官方 WebView2 Fixed Version、WebView2 SDK、Python 嵌入式发行版及 .NET 参考程序集。参考程序集只在编译时使用。Ubuntu 使用构建机的发行版 curl 二进制和许可文件，在系统没有 curl 时提供备用程序。

产物先以未签名的 `PaneTide/` 目录生成。正式发行时，在签名机复核目录、网络组件与第三方许可。用 [签名工具](../../scripts/sign-portable.swift) 和对应钥匙串身份对文件清单签名。独立发行渠道需先生成自己的公钥并在编译前固定，勿替换已有渠道的密钥。以下以已配置签名机的 Linux 目录为例。

```sh
python3 scripts/package-portable.py package Linux-x64 output/linux --signer /path/to/signer --output output
```

Windows 的目标参数为 `Windows-x64`。更新器校验 GitHub 资产的版本、名称和摘要，再验证目标平台、清单签名与各文件摘要。应用会保留安装目录内的其他文件，发现冲突时停止更新。新程序启动失败时回退到原版本。

## macOS Apple Silicon

需要 macOS、Xcode 命令行工具和固定签名身份。执行以下命令前请先配置本发行渠道的证书并核对安装脚本里的公开摘要。首次配置和证书要求见 [macOS 构建说明](../0.36/DEVELOPMENT.md)。

```sh
bash scripts/build-network.sh
bash scripts/build-macos.sh --release
```

正式 ZIP 仅含 `PaneTide.app`。安装助手随程序编译，供应用内更新使用。第三方声明以单独的文本附件提供。可用 `python3 tests/application_install.py 旧版.zip 新版.zip` 在临时目录验证升级和失败回退。

## 网络组件源码

[网络增强](../../network/README.md) 使用 EUPL 1.2。若同时发布三个平台，在已为各目标准备好锁定依赖的环境中运行以下命令，生成包含三个目标的依赖声明和对应源码的压缩包。

```sh
mkdir -p output
(cd network && python3 ../scripts/network-distribution.py ../output/PaneTide-Network-1.1.0.source.zip aarch64-apple-darwin x86_64-pc-windows-gnu x86_64-unknown-linux-gnu)
```

只构建网络组件时可向便携版构建脚本传入第三个参数 `--network-only`。主程序和组件保持独立进程。
