# PaneTide 网络组件

网络组件 1.1.1 随桌面应用分发，许可证为 EUPL 1.2。PaneTide 按需校验并通过匿名管道启动它。标准输入关闭后进程退出。组件负责地址交换与网络传输，无法批准配对、执行命令或启动 Agent。

## 使用

在「设备管理 → 网络」调整跨网直连和中继。首次使用默认允许跨网直连。局域网与已有 SSH 通路优先。跨网时会自动尝试 QUIC 和 WebRTC。macOS 校验组件签名身份，Windows 和 Ubuntu 校验发行清单签名及文件摘要。

中继默认关闭，直连失败也不会自动启用中继。双方可选择 n0 免费公共中继或自建 HTTPS iroh 中继。WebRTC 使用 PeerJS 交换连接信息，并通过 Cloudflare 和 Google STUN 获取网络地址，不使用 TURN 中继。QUIC 关闭中继时仍可通过公共发现服务发布直连候选地址。配对双方还可能交换本地网络地址。实际连通性取决于 NAT 和防火墙。

关闭跨网直连后，PaneTide 停用上述跨网发现和中继通路，保留已有关联和中继配置。仍可通过局域网和自有 SSH 服务器连接。

## 依赖与信任

- [Magic Wormhole](https://github.com/magic-wormhole/magic-wormhole.rs) 通过 WSS 配对，公共邮箱接收公开的四位编号和加密数据。设备地址只能由掌握完整代码的对端获取。
- [iroh](https://github.com/n0-computer/iroh) 使用 QUIC，支持网络穿透和加密中继。双方端点可能交换公网和局域网地址。中继服务能够看到网络地址、时间和流量大小。n0 公共服务没有本项目承诺的可用性保障。
- 主程序另行验证设备身份，已关联的端点需要匹配原有设备公钥。中继不会放宽配对码、插件或 OpenSSH 的要求。
- 不要把用户的业务流量用于演示或公开测试。回归夹具仅监听本机环回地址，所有凭据均为临时生成。

## 从源码构建

需要 Rust 1.92 或更新版本。进入 `network` 目录后运行 `cargo test --locked` 和 `cargo build --release --locked`。在仓库根目录中，macOS 的独立打包使用 `bash scripts/build-network.sh`，要求已有对应的本机签名身份。在 Ubuntu x64 上可以运行 `bash scripts/build-portable.sh Linux-x64 output/linux --network-only`，交叉编译 Windows 时将目标和目录换成 `Windows-x64 output/windows`，并准备对应 Rust 目标和 MinGW。每个发行渠道应使用自己的签名身份。发行页的 `.source.zip` 包含对应源代码、锁文件、许可证与第三方声明。
