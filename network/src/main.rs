// SPDX-License-Identifier: EUPL-1.2
//! Optional internet transport. Not a daemon. The parent owns identity,
//! approval, protocols and PTYs. This process only forwards opaque bytes
//! between authenticated QUIC peers and one ephemeral loopback port.
use anyhow::{bail, ensure, Context, Result};
use iroh::{
    address_lookup::AddrFilter,
    endpoint::{presets, Connection},
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey,
};
use magic_wormhole::{AppConfig, AppID, MailboxConnection, Wormhole};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    sync::Semaphore,
    time::timeout,
};
use zeroize::Zeroizing;

const ALPN: &[u8] = b"panetide/1";
const MAILBOX: &str = "wss://relay.magic-wormhole.io/v1";
#[derive(Deserialize)]
struct Init {
    secret: [u8; 32],
    port: u16,
    token: String,
    relay: Option<String>,
    #[serde(default)]
    public: bool,
}
#[derive(Deserialize, Clone, PartialEq)]
struct Pair {
    code: String,
    offer: bool,
}
#[derive(Deserialize, Default)]
struct Routes {
    pair: Option<Pair>,
    allow: Vec<String>,
    dial: Vec<String>,
}
#[derive(Default)]
struct Allow {
    known: HashSet<EndpointId>,
    active: HashSet<EndpointId>,
    pending: HashSet<EndpointId>,
    pair: Option<Pair>,
    candidate: Option<EndpointId>,
}
struct Worker {
    endpoint: Endpoint,
    token: String,
    port: u16,
    state: Mutex<Allow>,
    slots: Arc<Semaphore>,
}
fn note(text: &str) {
    println!("{}", json!({"type":"notice","text":text}));
}
async fn rendezvous(endpoint: &Endpoint, pair: &Pair, url: &str) -> Result<EndpointAddr> {
    let app = AppConfig {
        id: AppID::new("dev.panetide.network/1"),
        rendezvous_url: url.to_owned().into(),
        app_version: 1u8,
    };
    let code = pair
        .code
        .parse()
        .map_err(|_| anyhow::anyhow!("invalid code"))?;
    let mailbox = MailboxConnection::connect(app, code, true).await?;
    let mut exchange = Wormhole::connect(mailbox).await?;
    let _ = timeout(Duration::from_secs(5), endpoint.online()).await;
    // The mailbox never receives device names, credentials or terminal bytes.
    exchange.send_json(&endpoint.addr()).await?;
    let data = exchange.receive().await?;
    ensure!(data.len() < 8192, "ticket too large");
    let address: EndpointAddr = serde_json::from_slice(&data)?;
    let _ = timeout(Duration::from_secs(1), exchange.close()).await;
    Ok(address)
}
impl Worker {
    fn update(self: &Arc<Self>, routes: Routes, job: &mut Option<tokio::task::JoinHandle<()>>) {
        let mut s = self.state.lock().unwrap();
        s.known = routes
            .allow
            .iter()
            .filter_map(|id| id.parse().ok())
            .collect();
        if s.pair != routes.pair {
            if let Some(task) = job.take() {
                task.abort();
            }
            s.candidate = None;
            s.pair = routes.pair.clone();
            if let Some(pair) = routes.pair {
                let this = self.clone();
                *job = Some(tokio::spawn(async move {
                    let remote = match timeout(
                        Duration::from_secs(600),
                        rendezvous(&this.endpoint, &pair, MAILBOX),
                    )
                    .await
                    {
                        Ok(Ok(addr)) => addr,
                        _ => {
                            note("公网配对未完成，请核对配对码和网络");
                            return;
                        }
                    };
                    {
                        let mut state = this.state.lock().unwrap();
                        if state.pair.as_ref() != Some(&pair) {
                            return;
                        }
                        state.candidate = Some(remote.id);
                    }
                    println!("{}", json!({"type":"connecting"}));
                    if !pair.offer {
                        // Finishing the invitation must not abort the live data stream.
                        tokio::spawn(async move {
                            for _ in 0..3 {
                                if this.state.lock().unwrap().pair.as_ref() != Some(&pair) {
                                    return;
                                }
                                if this.clone().dial(remote.clone(), true).await.is_ok() {
                                    return;
                                }
                                tokio::time::sleep(Duration::from_secs(1)).await;
                            }
                            note("公网连接暂不可用")
                        });
                    }
                }));
            }
        }
        for key in routes.dial {
            let Ok(id) = key.parse::<EndpointId>() else {
                continue;
            };
            if !s.known.contains(&id) || s.active.contains(&id) || !s.pending.insert(id) {
                continue;
            }
            let this = self.clone();
            tokio::spawn(async move {
                let _ = this.clone().dial(EndpointAddr::new(id), false).await;
                this.state.lock().unwrap().pending.remove(&id);
            });
        }
    }
    async fn dial(self: Arc<Self>, addr: EndpointAddr, pair: bool) -> Result<()> {
        let conn = timeout(Duration::from_secs(13), self.endpoint.connect(addr, ALPN))
            .await?
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        self.transport(conn, Some(pair)).await
    }
    async fn transport(self: Arc<Self>, conn: Connection, initiator: Option<bool>) -> Result<()> {
        let remote = conn.remote_id();
        let (send, recv, pair) = timeout(Duration::from_secs(8), async {
            if let Some(pair) = initiator {
                let (mut tx, rx) = conn.open_bi().await.map_err(|e| anyhow::anyhow!("{e}"))?;
                tx.write_all(&[u8::from(pair)])
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
                Ok::<_, anyhow::Error>((tx, rx, pair))
            } else {
                let (tx, mut rx) = conn.accept_bi().await.map_err(|e| anyhow::anyhow!("{e}"))?;
                let mut flag = [0];
                rx.read_exact(&mut flag)
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
                ensure!(flag[0] <= 1, "bad mode");
                Ok((tx, rx, flag[0] == 1))
            }
        })
        .await??;
        {
            let mut s = self.state.lock().unwrap();
            if pair {
                ensure!(s.candidate == Some(remote), "no matching invitation")
            } else {
                ensure!(s.known.contains(&remote), "not paired")
            }
            ensure!(s.active.insert(remote), "duplicate peer");
        }
        let result = self
            .pump(&conn, send, recv, pair, initiator.is_some())
            .await;
        self.state.lock().unwrap().active.remove(&remote);
        result
    }
    async fn pump(
        &self,
        conn: &Connection,
        mut send: iroh::endpoint::SendStream,
        mut recv: iroh::endpoint::RecvStream,
        pair: bool,
        outgoing: bool,
    ) -> Result<()> {
        let mut sock = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, self.port)).await?;
        sock.set_nodelay(true)?;
        let id = conn.remote_id().to_string();
        let header = serde_json::to_vec(
            &json!({"token":self.token,"id":id,"pair":pair,"outgoing":outgoing}),
        )?;
        sock.write_u16(header.len().try_into()?).await?;
        sock.write_all(&header).await?;
        let (mut read, mut write) = sock.into_split();
        let paths = async {
            let mut prior = None;
            loop {
                let relay = conn
                    .paths()
                    .iter()
                    .find(|p| p.is_selected())
                    .map(|p| p.is_relay());
                if relay != prior {
                    prior = relay;
                    println!("{}", json!({"type":"path","id":id,"relay":relay}));
                }
                tokio::time::sleep(Duration::from_secs(4)).await;
            }
        };
        tokio::select! {
        res=tokio::io::copy(&mut read,&mut send)=>{res?;let _=send.finish();},
        res=tokio::io::copy(&mut recv,&mut write)=>{res?;},
        _=paths=>{}
        }
        Ok(())
    }
}
async fn launch() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--policy-version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let init = Zeroizing::new(lines.next_line().await?.context("expected init")?);
    let init: Init = serde_json::from_str(&init)?;
    let raw = Zeroizing::new(init.secret);
    let key = SecretKey::from_bytes(&raw);
    if init.port == 0 {
        println!("{}", key.public());
        return Ok(());
    }
    ensure!(init.token.len() >= 32, "missing token");
    let mut builder = Endpoint::builder(presets::N0)
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        .addr_filter(AddrFilter::relay_only());
    if let Some(value) = init.relay.filter(|v| !v.is_empty()) {
        let url: RelayUrl = value.parse()?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            bail!("invalid relay")
        }
        ensure!(!init.public, "ambiguous relay policy");
        builder = builder.relay_mode(RelayMode::custom([url]));
    } else if !init.public {
        // Disable relay transports, not just relay advertisements. Only public IPs
        // may enter address discovery. Private candidates stay inside pairing.
        builder = builder
            .relay_mode(RelayMode::Disabled)
            .addr_filter(AddrFilter::new(|addresses| {
                std::borrow::Cow::Owned(
                    addresses
                        .iter()
                        .filter(|a| match a {
                            iroh::TransportAddr::Ip(addr) => match addr.ip() {
                                std::net::IpAddr::V4(ip) => {
                                    !(ip.is_private()
                                        || ip.is_loopback()
                                        || ip.is_link_local()
                                        || ip.is_unspecified()
                                        || (ip.octets()[0] == 100
                                            && (64..128).contains(&ip.octets()[1])))
                                }
                                std::net::IpAddr::V6(ip) => ip.segments()[0] & 0xe000 == 0x2000,
                            },
                            _ => false,
                        })
                        .cloned()
                        .collect(),
                )
            }));
    }
    let endpoint = builder.bind().await.map_err(|e| anyhow::anyhow!("{e}"))?;
    let worker = Arc::new(Worker {
        endpoint,
        token: init.token,
        port: init.port,
        state: Mutex::default(),
        slots: Arc::new(Semaphore::new(12)),
    });
    let mut job = None;
    loop {
        tokio::select! {
        line=lines.next_line()=>{
        let Some(line)=line?else{break};
        if line.len()>32768{break}
        worker.update(serde_json::from_str(&line)?,&mut job);
        }
        incoming=worker.endpoint.accept()=>{
        let Some(incoming)=incoming else{break};
        let Ok(guard)=worker.slots.clone().try_acquire_owned()else{incoming.refuse();continue};
        let handle=worker.clone();
        tokio::spawn(async move{
        let _guard=guard;
        if let Ok(Ok(connection))=timeout(Duration::from_secs(8),async{incoming.await}).await{
        let _=handle.transport(connection,None).await;
        }
        });
        }
        }
    }
    if let Some(job) = job {
        job.abort()
    }
    worker.endpoint.close().await;
    Ok(())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    if launch().await.is_err() {
        note("网络组件初始化失败");
        std::process::exit(1)
    }
}

#[cfg(test)]
mod tests {
    include!("mailbox_test.rs");
    use super::*;
    use iroh_relay::server::{RelayConfig, Server, ServerConfig};
    use tokio::{io::AsyncReadExt, net::TcpListener};
    async fn host(relay: Option<RelayUrl>) -> (Arc<Worker>, TcpListener) {
        let incoming = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let builder = Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .clear_address_lookup()
            .clear_ip_transports();
        let endpoint = match relay {
            Some(url) => builder.relay_mode(RelayMode::custom([url])),
            None => builder
                .relay_mode(RelayMode::Disabled)
                .bind_addr("127.0.0.1:0")
                .unwrap(),
        }
        .bind()
        .await
        .unwrap();
        (
            Arc::new(Worker {
                endpoint,
                port: incoming.local_addr().unwrap().port(),
                token: "fixture".into(),
                state: Mutex::default(),
                slots: Arc::new(Semaphore::new(2)),
            }),
            incoming,
        )
    }
    async fn parent(listener: TcpListener) -> TcpStream {
        let (mut s, _) = listener.accept().await.unwrap();
        let size = s.read_u16().await.unwrap();
        let mut hdr = vec![0; size as usize];
        s.read_exact(&mut hdr).await.unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&hdr).unwrap();
        assert_eq!(parsed["token"], "fixture");
        s
    }
    async fn exercise(relay: Option<RelayUrl>) {
        let (left, l) = host(relay.clone()).await;
        let (right, r) = host(relay.clone()).await;
        if relay.is_some() {
            tokio::join!(left.endpoint.online(), right.endpoint.online());
        }
        let a = left.endpoint.id();
        let b = right.endpoint.id();
        left.state.lock().unwrap().known.insert(b);
        right.state.lock().unwrap().known.insert(a);
        let dial = left.clone();
        let address = right.endpoint.addr();
        tokio::spawn(async move { dial.dial(address, false).await.unwrap() });
        let receive = right.clone();
        tokio::spawn(async move {
            let conn = receive.endpoint.accept().await.unwrap().await.unwrap();
            receive.transport(conn, None).await.unwrap();
        });
        let (mut client, mut server) = tokio::join!(parent(l), parent(r));
        client.write_all(b"terminal").await.unwrap();
        let mut result = [0; 8];
        server.read_exact(&mut result).await.unwrap();
        assert_eq!(&result, b"terminal");
        server.write_all(&[0u8, 255, 27, 91, 109]).await.unwrap();
        let mut output = [0; 5];
        client.read_exact(&mut output).await.unwrap();
        assert_eq!(output, [0, 255, 27, 91, 109]);
        drop(client);
        drop(server);
        tokio::join!(left.endpoint.close(), right.endpoint.close());
    }
    #[tokio::test]
    async fn encrypted_direct_bytes() {
        timeout(Duration::from_secs(15), exercise(None))
            .await
            .unwrap()
    }
    #[tokio::test]
    async fn encrypted_relay_when_udp_is_disabled() {
        let mut config = ServerConfig::default();
        config.relay = Some(RelayConfig::new(([127, 0, 0, 1], 0)));
        let relay = Server::spawn(config).await.unwrap();
        let url: RelayUrl = format!("http://{}", relay.http_addr().unwrap())
            .parse()
            .unwrap();
        timeout(Duration::from_secs(24), exercise(Some(url)))
            .await
            .unwrap();
        relay.shutdown().await.unwrap()
    }
}
