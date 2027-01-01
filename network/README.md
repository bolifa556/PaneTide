# PaneTide 网络增强

独立可选组件，许可证为 EUPL 1.2。主程序通过匿名管道启动它，两端都安装时才可互相使用。标准输入关闭后进程退出。组件只处理地址交换和网络传输，不能批准配对、执行命令或启动 Agent。

## 使用

在两台个人设备上分别打开「插件管理 → 网络增强 → 安装」。各平台的正式压缩包已随附对应的组件。macOS 校验同一签名身份，Windows 和 Ubuntu 校验发行清单签名及组件摘要。点击安装时才启用。重新在「设备管理」中关联设备。启用后，配对和断线重连会自动尝试 QUIC 和 WebRTC。WebRTC 使用 PeerJS 交换连接信息，并通过 Cloudflare 和 Google STUN 获取公网地址，不使用 TURN 中继。未安装时仍可手动尝试 WebRTC。普通局域网和已有 SSH 通路无需此组件。

中继服务默认关闭。双方启用免费公共中继后可使用 n0 服务，也可以填写自建 HTTPS iroh 中继地址。切换策略会断开原组件的连接。禁止公共发现服务时，选择「设备管理 → 网络使用范围 → 仅局域网和自有服务器」。局域网和 SSH 仍然可用。

关闭中继时，组件停用 iroh 中继传输并允许通过公共地址发现服务发布直接连接候选地址。配对时双方还可能交换本地网络地址。跨网效果取决于 NAT 类型和防火墙，不能保证直连成功。

## 依赖与信任

- [Magic Wormhole](https://github.com/magic-wormhole/magic-wormhole.rs) 通过 WSS 配对，公共邮箱接收公开的四位编号和加密数据。设备地址只能由掌握完整代码的对端获取。
- [iroh](https://github.com/n0-computer/iroh) 使用 QUIC，支持网络穿透和加密中继。双方端点可能交换公网和局域网地址。中继服务能够看到网络地址、时间和流量大小。n0 公共服务没有本项目承诺的可用性保障。
- 主程序另行验证设备身份，已关联的端点需要匹配原有设备公钥。中继不会放宽配对码、插件或 OpenSSH 的要求。卸载组件将断开其连接，保留主程序中的设备关联。
- 不要把用户的业务流量用于演示或公开测试。回归夹具仅监听本机环回地址，所有凭据均为临时生成。

## 从源码构建

需要 Rust 1.92 或更新版本。进入 `network` 目录后运行 `cargo test --locked` 和 `cargo build --release --locked`。在仓库根目录中，macOS 的独立打包使用 `bash scripts/build-network.sh`，要求已有对应的本机签名身份。在 Ubuntu x64 上可以运行 `bash scripts/build-portable.sh Linux-x64 output/linux --network-only`，交叉编译 Windows 时将目标和目录换成 `Windows-x64 output/windows`，并准备对应 Rust 目标和 MinGW。每个发行渠道应使用自己的签名身份。发行页的 `.source.zip` 包含对应源代码、锁文件、许可证与第三方声明。
