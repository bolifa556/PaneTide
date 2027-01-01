//! DNS-SD carries a random identifier and the public rendezvous number only.
//! A pairing code, a name, and all Agent data stay off the multicast channel.
use super::*;
use mdns_sd::{DaemonEvent, ServiceDaemon, ServiceEvent, ServiceInfo};
use std::net::{Ipv4Addr, SocketAddr};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const SERVICE: &str = "_panetide._tcp.local.";
const PREFIX: &[u8; 5] = b"PTD01";
fn local_address(ip: Ipv4Addr) -> bool {
    ip.is_private() || ip.is_loopback() || ip.is_link_local()
}

async fn handle(
    n: Arc<Node>,
    mut tcp: TcpStream,
    remote: Option<(String, bool)>,
    kind: PathKind,
) -> Result<(), String> {
    let _ = tcp.set_nodelay(true);
    let (outgoing, expected, auth) = if let Some((id, pair)) = remote {
        let auth = if pair {
            n.pairing(true)?
        } else {
            secure::Auth::Known
        };
        tcp.write_all(PREFIX).await.map_err(|e| e.to_string())?;
        tcp.write_u8(u8::from(pair))
            .await
            .map_err(|e| e.to_string())?;
        (true, Some(id), auth)
    } else {
        let mut header = [0; 6];
        timeout(Duration::from_secs(3), tcp.read_exact(&mut header))
            .await
            .map_err(|_| "连接超时")?
            .map_err(|_| "设备断开")?;
        if &header[..5] != PREFIX || header[5] > 1 {
            return Err("未知协议".into());
        }
        let auth = if header[5] == 1 {
            n.pairing(false)?
        } else {
            secure::Auth::Known
        };
        (false, None, auth)
    };
    let (reader, writer) = tcp.into_split();
    n.link(reader, writer, outgoing, kind, auth, expected).await
}
struct Daemon(ServiceDaemon);
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.shutdown();
    }
}
struct Located {
    tag: String,
    addresses: Vec<SocketAddr>,
    last: Option<Instant>,
    attempts: usize,
}
pub async fn run(node: &Arc<Node>) -> Result<(), String> {
    node.prepare_key().await?;
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let daemon = Daemon(ServiceDaemon::new().map_err(|e| e.to_string())?);
    let interfaces = daemon.0.monitor().map_err(|e| e.to_string())?;
    let events = daemon.0.browse(SERVICE).map_err(|e| e.to_string())?;
    let id = &node.station.id;
    let hostname = format!("pt-{id}.local.");
    let mut advertising = None;
    let limit = Arc::new(Semaphore::new(12));
    let mut devices = HashMap::<String, Located>::new();

    while node.needed() {
        let (offer, join) = node
            .pair
            .lock()
            .unwrap()
            .as_ref()
            .filter(|p| p.valid() && p.active.is_none())
            .map(|p| {
                let tag = p.code[..4].to_owned();
                if p.offer {
                    (tag, None)
                } else {
                    (String::new(), Some(tag))
                }
            })
            .unwrap_or_default();
        if advertising.as_ref() != Some(&offer) {
            let txt = [("id", id.as_str()), ("offer", offer.as_str())];
            let record = ServiceInfo::new(SERVICE, id, &hostname, "", port, &txt[..])
                .map_err(|e| e.to_string())?
                .enable_addr_auto();
            daemon.0.register(record).map_err(|e| e.to_string())?;
            advertising = Some(offer)
        }
        for (peer, located) in devices.iter_mut() {
            if peer == id || node.connected(peer, PathKind::Lan) {
                located.attempts = 0;
                continue;
            }
            let pair = join.as_ref() == Some(&located.tag);
            // Known devices use a deterministic initiator to avoid simultaneous opens.
            if !pair && (id > peer || !node.book.lock().unwrap().peers.contains_key(peer)) {
                continue;
            }
            if located.last.is_some_and(|t| {
                t.elapsed()
                    < Duration::from_secs(if pair {
                        6
                    } else {
                        [0, 6, 12, 30, 60, 180, 300][located.attempts.min(6)]
                    })
            }) {
                continue;
            }
            let Ok(guard) = limit.clone().try_acquire_owned() else {
                break;
            };
            if pair {
                node.connecting();
            }
            located.last = Some(Instant::now());
            located.attempts = located.attempts.saturating_add(1);
            let (peer, addresses, n) = (peer.clone(), located.addresses.clone(), node.clone());
            tokio::spawn(async move {
                let _guard = guard;
                for a in addresses {
                    if let Ok(Ok(tcp)) =
                        timeout(Duration::from_secs(2), TcpStream::connect(a)).await
                    {
                        let _ = handle(n, tcp, Some((peer, pair)), PathKind::Lan).await;
                        return;
                    }
                }
            });
        }
        tokio::select! {
            _ = node.wake.notified() => {},
            _ = tokio::time::sleep(Duration::from_secs(if join.is_some() || devices.iter().any(|(id,d)|d.attempts<3 && !node.connected(id,PathKind::Lan)){6}else{30})) => {},
            result = listener.accept() => {
                let (tcp, remote) = result.map_err(|e|e.to_string())?;
                if !matches!(remote.ip(),std::net::IpAddr::V4(ip) if local_address(ip)){continue}
                let Ok(guard) = limit.clone().try_acquire_owned() else {continue};
                let n = node.clone();
                tokio::spawn(async move{
                    let _guard = guard;
                    let _ = handle(n, tcp, None, PathKind::Lan).await;
                });
            }
            event = interfaces.recv_async() => {
                if matches!(event.map_err(|_|"网络监听已关闭")?,DaemonEvent::IpAdd(_)|DaemonEvent::IpDel(_)){
                    for device in devices.values_mut(){device.last=None;device.attempts=0;}
                    node.internet.updated.notify_one();
                    if let Some(app)=node.app.lock().unwrap().as_ref(){let _=app.emit("station-network-change",());}
                }
            }
            event = events.recv_async() => {
                match event.map_err(|_|"局域网发现已关闭")? {
                    ServiceEvent::ServiceResolved(service) => {
                        let Some(peer) = service.get_property_val_str("id") else {continue};
                        if peer == id || Uuid::parse_str(peer).is_err() || service.get_port() < 1024 ||
                           devices.len() >= 128 && !devices.contains_key(peer) {continue}
                        let tag = service.get_property_val_str("offer").unwrap_or_default().to_owned();
                        let addresses = service.get_addresses_v4().into_iter()
                            .filter(|ip|local_address(*ip) && !ip.is_loopback()).take(6)
                            .map(|ip|SocketAddr::from((ip,service.get_port()))).collect();
                        let old=devices.get(peer).filter(|old|old.tag==tag && old.addresses==addresses);let last=old.and_then(|old|old.last);let attempts=old.map_or(0,|old|old.attempts);
                        devices.insert(peer.into(),Located{tag,addresses,last,attempts});
                    },
                    ServiceEvent::ServiceRemoved(_,name) => {
                        if let Some(id) = name.split('.').next() { devices.remove(id); }
                    },
                    _ => {}
                }
            }
        }
    }
    let _ = daemon.0.unregister(&format!("{id}.{SERVICE}"));
    Ok(())
}
