// One fixed SSH destination per authenticated login. No client-supplied address,
// agent forwarding, credential copying or nested transit.
use super::*;
use crate::{multiplex::Control, ssh::Target};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::Weak};
use stream::Message;

#[derive(Clone)]
pub(super) struct Destination {
    key: String,
    host: String,
    port: u16,
    control: Weak<Control>,
    #[cfg(test)]
    fixture: bool,
}
fn key(t: &Target) -> String {
    Sha256::digest(format!("ssh/{}/{}", t.host.to_lowercase(), t.port))
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
impl Destination {
    fn live(&self) -> bool {
        #[cfg(test)]
        if self.fixture {
            return true;
        }
        self.control
            .upgrade()
            .is_some_and(|m| m.via.is_none() && m.alive())
    }
}
impl Node {
    pub fn register_jump(&self, c: &profile::Connection) {
        let t = &c.target;
        let Some(master) = t.control.as_ref().filter(|m| m.via.is_none()) else {
            return;
        };
        if t.port == 0 || !crate::ssh::safe_host(&t.host) {
            return;
        }
        if !t.alias.is_empty() && !crate::ssh::alias_matches(t) {
            return;
        }
        self.jumps.lock().unwrap().insert(
            c.device.route,
            Destination {
                key: key(t),
                host: t.host.clone(),
                port: t.port,
                control: Arc::downgrade(master),
                #[cfg(test)]
                fixture: false,
            },
        );
        if self.station.config().transit {
            self.publish()
        }
    }
    pub fn remove_jump(&self, id: Uuid) {
        let changed = self.jumps.lock().unwrap().remove(&id).is_some();
        if changed && self.station.config().transit {
            self.publish()
        }
    }
    pub(super) fn jump_targets(&self) -> Vec<String> {
        let mut targets: Vec<_> = self
            .jumps
            .lock()
            .unwrap()
            .values()
            .filter(|v| v.live())
            .take(64)
            .map(|v| v.key.clone())
            .collect();
        targets.sort_unstable();
        targets.dedup();
        targets
    }
    pub fn jump_peer(&self, t: &Target) -> Option<String> {
        let target = key(t);
        let book = self.book.lock().unwrap();
        book.peers
            .iter()
            .filter(|(_, r)| r.info.targets.contains(&target))
            .filter_map(|(peer, _)| self.best(peer))
            .min_by_key(|l| l.latency().unwrap_or(u64::MAX))
            .map(|l| l.peer)
    }
    pub fn prepare_jump(
        self: &Arc<Self>,
        peer: &str,
        t: &Target,
        path: &Path,
    ) -> Result<(), String> {
        let link = self.best(peer).ok_or("中转设备离线")?;
        let listener = std::os::unix::net::UnixListener::bind(path).map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let node = self.clone();
        let target = key(t);
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = tokio::net::UnixListener::from_std(listener) else {
                return;
            };
            let Ok(Ok((sock, _))) =
                tokio::time::timeout(Duration::from_secs(12), listener.accept()).await
            else {
                return;
            };
            drop(listener);
            let id = Uuid::new_v4();
            let Ok(rx) = node.tunnels.channel(&link, id, None, None) else {
                return;
            };
            if link.send(&Message::Jump { id, target }).is_ok() {
                let _ = tunnel::carry(&link, id, sock, rx).await;
                let _ = link.send(&Message::CloseTerminal(id));
            }
            node.tunnels.close(&link, id);
        });
        Ok(())
    }
    pub(super) fn accept_jump(self: &Arc<Self>, link: &Link, id: Uuid, target: String) {
        let reject = || {
            let _ = link.send(&Message::CloseTerminal(id));
        };
        if !self.station.config().transit || !link.live() {
            return reject();
        }
        let entry = self
            .jumps
            .lock()
            .unwrap()
            .iter()
            .find(|(_, d)| d.key == target && d.live())
            .map(|(u, d)| (*u, d.clone()));
        let Some((owner, d)) = entry else {
            return reject();
        };
        let Ok(rx) = self.tunnels.channel(link, id, Some(owner), None) else {
            return reject();
        };
        self.mark_transit(id);
        let node = self.clone();
        let link = link.clone();
        tokio::spawn(async move {
            if node.station.config().transit
                && node.jumps.lock().unwrap().contains_key(&owner)
                && d.live()
            {
                if let Ok(Ok(sock)) = tokio::time::timeout(
                    Duration::from_secs(7),
                    tokio::net::TcpStream::connect((d.host.as_str(), d.port)),
                )
                .await
                {
                    let _ = sock.set_nodelay(true);
                    let _ = tunnel::carry(&link, id, sock, rx).await;
                }
            }
            node.tunnels.close(&link, id);
            let _ = link.send(&Message::CloseTerminal(id));
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::tests::{establish, Temp};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "two paired workstations and loopback SSH fixture"]
    async fn otp_reuse_through_peer() {
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        let target = Target {
            host: "127.0.0.1".into(),
            port: std::env::var("PANETIDE_OTP_PORT").unwrap().parse().unwrap(),
            user: "fixture".into(),
            ..Default::default()
        };
        a.jumps.lock().unwrap().insert(
            Uuid::new_v4(),
            Destination {
                key: key(&target),
                host: target.host.clone(),
                port: target.port,
                control: Weak::new(),
                fixture: true,
            },
        );
        a.station
            .update(|s| {
                s.transit = true;
                Ok(())
            })
            .unwrap();
        a.publish();
        tokio::time::timeout(Duration::from_secs(3), async {
            while b.jump_peer(&target).is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
        })
        .await
        .unwrap();
        let node = Arc::clone(&b);
        tokio::task::spawn_blocking(move || {
            let mut t = target;
            let peer = node.jump_peer(&t).unwrap();
            t.control = Some(Arc::new(
                Control::connect_path(&t, Some((&node, peer))).unwrap(),
            ));
            crate::multiplex::tests::exercise(&t);
        })
        .await
        .unwrap()
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn three_nodes_route_exact_registered_ssh_only() {
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        let c = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut target = Target {
            host: "127.0.0.1".into(),
            port: c.local_addr().unwrap().port(),
            ..Default::default()
        };
        a.jumps.lock().unwrap().insert(
            Uuid::new_v4(),
            Destination {
                key: key(&target),
                host: target.host.clone(),
                port: target.port,
                control: Weak::new(),
                fixture: true,
            },
        );
        assert!(b.jump_peer(&target).is_none());
        a.station
            .update(|s| {
                s.transit = true;
                Ok(())
            })
            .unwrap();
        a.publish();
        tokio::time::timeout(Duration::from_secs(4), async {
            while b.jump_peer(&target).is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
            target.port -= 1;
            assert!(b.jump_peer(&target).is_none());
            target.port += 1;
            let path = b.station.dir.join("jump");
            b.prepare_jump(&a.station.id, &target, &path).unwrap();
            let mut client = tokio::net::UnixStream::connect(path).await.unwrap();
            let mut server = c.accept().await.unwrap().0;
            server.write_all(b"SSH-2.0-test").await.unwrap();
            let mut msg = [0; 12];
            client.read_exact(&mut msg).await.unwrap();
            assert_eq!(&msg, b"SSH-2.0-test");
            client.write_all(&msg).await.unwrap();
            server.read_exact(&mut msg).await.unwrap();
            a.station
                .update(|s| {
                    s.transit = false;
                    Ok(())
                })
                .unwrap();
            a.stop_transit();
            assert_eq!(client.read(&mut msg).await.unwrap(), 0);
        })
        .await
        .unwrap();
    }
}
